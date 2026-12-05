import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  CheckCircle2,
  Cpu,
  Layers,
  Shield,
  ShieldCheck,
  Sliders,
  Sparkles,
  Zap,
} from 'lucide-react';
import {
  ESTIMATED_CU_SWAP_BUY,
  ESTIMATED_CU_SWAP_SELL,
  FP_SCALE_NUM,
  MIN_ACTIVE_L_E6,
  MarketStatus,
  PerpDirection,
  USDC_UNIT,
  classifyPerpSkewTransition,
  computeDualFillProb,
  computeDynamicLiquidity,
  computeDynamicSwapFeeBps,
  computeHourlyFundingBps,
  computePendingShelteredUsdc,
  computePerpMetrics,
  quoteSwap,
  validatePerpOpenRiskCaps,
} from '@pulsepm/sdk';

function ceilDivBigInt(num: bigint, den: bigint): bigint {
  if (den <= 0n || num <= 0n) return 0n;
  return (num - 1n) / den + 1n;
}

/**
 * Floors a fractional slice of a 6-decimal on-chain micro-share balance using exact BigInt
 * arithmetic so clicking 25% / 50% / 75% / 100% can NEVER round up past the on-chain balance.
 */
function floorMicroShareString(microUnits: bigint, pctNum: number, pctDen = 100): string {
  if (microUnits <= 0n || !Number.isFinite(pctNum) || pctNum <= 0 || pctDen <= 0) {
    return '0';
  }
  const safeNum = Math.min(pctDen, Math.max(0, Math.floor(pctNum)));
  const flooredE6 = (microUnits * BigInt(safeNum)) / BigInt(pctDen);
  if (flooredE6 <= 0n) return '0';
  const whole = flooredE6 / 1_000_000n;
  const frac = flooredE6 % 1_000_000n;
  if (frac === 0n) return whole.toString();
  const fracStr = frac.toString().padStart(6, '0').replace(/0+$/, '');
  return `${whole.toString()}.${fracStr}`;
}
import type {
  OrderPrefillIntent,
  OrderTicketTab,
  ProtocolSolvencySummary,
  TerminalDataMode,
  TerminalMarket,
  UserMarketHoldings,
} from '../types';
import { fmtBps, fmtCents, fmtCompactUsd, fmtProb, fmtUsd } from '../utils/format';

interface OrderTicketProps {
  mode: TerminalDataMode;
  market: TerminalMarket | null;
  holdings: UserMarketHoldings;
  solvency: ProtocolSolvencySummary;
  usdcBalance: number;
  swapFeeBps: number;
  perpFeeBps: number;
  maintBps: number;
  bountyBps: number;
  targetPartialMarginBps: number;
  needsAtomicOnboarding: boolean;
  prefill: OrderPrefillIntent | null;
  busyAction: string | null;
  onReferenceNotionalChange: (usd: number) => void;
  onSwap: (args: { isBuy: boolean; outcome: 0 | 1; amountIn: number; slippageBps: number }) => void;
  onOpenPerp: (args: { direction: 0 | 1; collateralUsd: number; leverageX: number }) => void;
  onClosePerp: () => void;
  onLiquidity: (action: 'add' | 'remove', amount: number) => void;
  onHarvestSheltered: () => void;
  onMintMerge: (isMint: boolean, amountUsd: number) => void;
  onClaimSettled: () => void;
}

export function OrderTicket({
  mode,
  market,
  holdings,
  solvency,
  usdcBalance,
  swapFeeBps,
  perpFeeBps,
  maintBps,
  bountyBps,
  targetPartialMarginBps,
  needsAtomicOnboarding,
  prefill,
  busyAction,
  onReferenceNotionalChange,
  onSwap,
  onOpenPerp,
  onClosePerp,
  onLiquidity,
  onHarvestSheltered,
  onMintMerge,
  onClaimSettled,
}: OrderTicketProps) {
  const [tab, setTab] = useState<OrderTicketTab>('spot');
  const [prefillBanner, setPrefillBanner] = useState<string | null>(null);

  // Spot State
  const [isBuy, setIsBuy] = useState(true);
  const [outcome, setOutcome] = useState<0 | 1>(0);
  const [spotAmountStr, setSpotAmountStr] = useState('250');
  const [slippageBps, setSlippageBps] = useState(100);

  // 5x Perp State
  const [perpDir, setPerpDir] = useState<0 | 1>(PerpDirection.LongYes);
  const [perpCollateralStr, setPerpCollateralStr] = useState('200');
  const [leverageX, setLeverageX] = useState(5.0);

  // Dynamic LP State
  const [lpAction, setLpAction] = useState<'add' | 'remove'>('add');
  const [lpAmountStr, setLpAmountStr] = useState('1000');

  // Mint / Merge Complete-Set State
  const [mintMergeMode, setMintMergeMode] = useState<'mint' | 'merge'>('mint');
  const [mintMergeAmountStr, setMintMergeAmountStr] = useState('250');

  // Apply external prefill intents (from URL ?action=..., DislocationBanner, DemoStrip, BlinkModal)
  useEffect(() => {
    if (!prefill) return;
    setTab(prefill.tab);
    if (prefill.isBuy !== undefined) setIsBuy(prefill.isBuy);
    if (prefill.outcome !== undefined) setOutcome(prefill.outcome);
    if (prefill.perpDir !== undefined) setPerpDir(prefill.perpDir);
    if (prefill.leverageX !== undefined) setLeverageX(prefill.leverageX);
    if (prefill.amountUsd !== undefined) {
      const s = String(prefill.amountUsd);
      if (prefill.tab === 'spot') setSpotAmountStr(s);
      else if (prefill.tab === 'perp') setPerpCollateralStr(s);
      else if (prefill.tab === 'lp') setLpAmountStr(s);
      else if (prefill.tab === 'mintmerge') setMintMergeAmountStr(s);
    }
    if (prefill.sourceLabel) {
      setPrefillBanner(`Pre-filled from ${prefill.sourceLabel}`);
    }
  }, [prefill]);

  const spotAmount = Math.max(0, Number(spotAmountStr) || 0);
  const perpCollateral = Math.max(0, Number(perpCollateralStr) || 0);
  const lpAmount = Math.max(0, Number(lpAmountStr) || 0);
  const mintMergeAmount = Math.max(0, Number(mintMergeAmountStr) || 0);

  // Dynamic post-trade toxicity/gamma fee quote for Spot pm-AMM (computed BEFORE effects to prevent TDZ)
  const spotQuotePack = useMemo(() => {
    if (!market) return null;
    const m = market.account;
    const xYes = Number(m.xYesE6) / USDC_UNIT;
    const yNo = Number(m.yNoE6) / USDC_UNIT;
    const L = Number(m.lActiveE6) / USDC_UNIT;
    const probe = quoteSwap(xYes, yNo, L, isBuy, outcome, spotAmount, swapFeeBps);
    const pPostE9 = BigInt(Math.round(probe.postProbYes * FP_SCALE_NUM));
    const dynFeeBps = computeDynamicSwapFeeBps(
      swapFeeBps,
      pPostE9,
      m.ewmaMarkProbE9,
      m.lActiveE6,
      m.l0E6,
    );
    const quote = quoteSwap(xYes, yNo, L, isBuy, outcome, spotAmount, dynFeeBps);

    // Decompose surcharge cleanly for UI display
    const divE9 =
      pPostE9 >= m.ewmaMarkProbE9 ? pPostE9 - m.ewmaMarkProbE9 : m.ewmaMarkProbE9 - pPostE9;
    const toxBps =
      divE9 > 10_000_000n ? Math.min(100, Number(((divE9 - 10_000_000n) * 400n) / 1_000_000_000n)) : 0;
    const gammaBps =
      m.l0E6 > 0n && m.lActiveE6 < m.l0E6
        ? Math.floor((Number(((m.l0E6 - m.lActiveE6) * 10_000n) / m.l0E6) * 30) / 10_000)
        : 0;

    return { quote, dynFeeBps, toxBps, gammaBps };
  }, [market, isBuy, outcome, spotAmount, swapFeeBps]);

  // Sync active notional into DislocationBanner Δ-hedge sizing (strictly BELOW spotQuotePack!)
  useEffect(() => {
    if (tab === 'spot') {
      const spotUsd = isBuy ? spotAmount : (spotQuotePack?.quote.amountOut ?? 0);
      if (spotUsd > 0) {
        onReferenceNotionalChange(spotUsd);
      }
    } else if (tab === 'perp' && perpCollateral > 0) {
      onReferenceNotionalChange(perpCollateral * leverageX);
    } else if (tab === 'mintmerge' && mintMergeAmount > 0) {
      onReferenceNotionalChange(mintMergeAmount);
    }
  }, [
    tab,
    isBuy,
    spotAmount,
    spotQuotePack,
    perpCollateral,
    leverageX,
    mintMergeAmount,
    onReferenceNotionalChange,
  ]);

  if (!market) return null;

  const m = market.account;
  const spotProb = Number(m.lastProbE9) / FP_SCALE_NUM;
  const ewmaProb = Number(m.ewmaMarkProbE9) / FP_SCALE_NUM;
  const userYesE6 = holdings.spot?.yesSharesE6 ?? 0n;
  const userNoE6 = holdings.spot?.noSharesE6 ?? 0n;
  const userLpE6 = holdings.spot?.lpShares ?? 0n;
  const maxMergeSetsE6 = userYesE6 < userNoE6 ? userYesE6 : userNoE6;
  const userYes = Number(userYesE6) / USDC_UNIT;
  const userNo = Number(userNoE6) / USDC_UNIT;
  const userLp = Number(userLpE6) / USDC_UNIT;
  const maxMergeSets = Number(maxMergeSetsE6) / USDC_UNIT;

  // Pending Q40 MasterChef Harvestable Sheltered USDC
  const pendingShelteredE6 = holdings.spot ? computePendingShelteredUsdc(holdings.spot, m) : 0n;
  const pendingShelteredUsd = Number(pendingShelteredE6) / USDC_UNIT;

  // Exact v2 Perp Preview with non-polarity-flipping skew classification, Dual-Price Fill,
  // unconditional Pause/ADL/OI cap validation (matches patched Rust risk_engine.rs bit-for-bit)
  const perpSizeUsd = perpCollateral * leverageX;
  const perpSizeE6 = BigInt(Math.round(perpSizeUsd * USDC_UNIT));
  const isLong = perpDir === PerpDirection.LongYes;
  const skewTransition = classifyPerpSkewTransition(m.longOiE6, m.shortOiE6, perpDir, perpSizeE6);
  const perpRiskCheck = validatePerpOpenRiskCaps(solvency, m, perpDir, perpSizeE6);
  const increasesSkew = skewTransition.increasesSkew;
  const isRiskReducing = skewTransition.reducesSkew && perpSizeE6 > 0n;

  const dualFillProbE9 = computeDualFillProb(
    m.lastProbE9,
    m.ewmaMarkProbE9,
    m.lActiveE6,
    isLong,
    increasesSkew,
    skewTransition.newSkewE6,
  );
  const dualFillProb = Number(dualFillProbE9) / FP_SCALE_NUM;
  const fillSpreadBps = Math.round(Math.abs(dualFillProb - ewmaProb) * 10_000);
  const effectivePerpFeeBps = isRiskReducing ? Math.floor(perpFeeBps / 2) : perpFeeBps;
  const perpOpenFeeUsd = (perpSizeUsd * effectivePerpFeeBps) / 10_000;
  const maintMarginUsd = (perpSizeUsd * maintBps) / 10_000;
  const liqBuffer = perpSizeUsd > 0 ? (perpCollateral - maintMarginUsd) / perpSizeUsd : 0;
  const rawLiqProb = isLong ? dualFillProb - liqBuffer : dualFillProb + liqBuffer;
  const liqProb = Math.min(1, Math.max(0, rawLiqProb));

  // Post-open EWMA margin check (P1-06: fresh opens require >= 12% target_partial_margin_bps at EWMA)
  const postOpenEwmaPnlUsd = isLong
    ? perpSizeUsd * (ewmaProb - dualFillProb)
    : perpSizeUsd * (dualFillProb - ewmaProb);
  const postOpenEwmaEquityUsd = perpCollateral + postOpenEwmaPnlUsd;
  const postOpenMarginBps =
    perpSizeUsd > 0 ? Math.floor((postOpenEwmaEquityUsd / perpSizeUsd) * 10_000) : 10_000;
  const postOpenBelowTarget =
    !holdings.perp?.isOpen && perpSizeUsd > 0 && postOpenMarginBps < targetPartialMarginBps;

  const l0Usd = Number(m.l0E6) / USDC_UNIT;
  const lActiveUsd = Number(m.lActiveE6) / USDC_UNIT;
  const totalOiUsd = (Number(m.longOiE6) + Number(m.shortOiE6)) / USDC_UNIT;
  const oiCapUsd = Math.max(1, 4 * lActiveUsd);
  const oiUtilPct = Math.min(100, (totalOiUsd / oiCapUsd) * 100);
  const netSkewUsd = Number(skewTransition.oldSkewE6) / USDC_UNIT;
  const skewCapUsd = Math.max(1, Math.min(2 * lActiveUsd, solvency.maxGlobalSkewUsd));
  const skewUtilPct = Math.min(100, (netSkewUsd / skewCapUsd) * 100);

  const hourlyFundingBps = computeHourlyFundingBps(
    Number(m.longOiE6) / USDC_UNIT,
    Number(m.shortOiE6) / USDC_UNIT,
    lActiveUsd,
  );

  const activePerpMetrics = holdings.perp
    ? computePerpMetrics(holdings.perp, m, maintBps, bountyBps)
    : null;

  const nowSec = Math.floor(Date.now() / 1_000);
  const shelteredUsd = Number(m.shelteredUsdcE6) / USDC_UNIT;
  const totalLp = Number(m.totalLpShares) / USDC_UNIT;
  const dyn = computeDynamicLiquidity(
    l0Usd,
    Number(m.openTs),
    Number(m.expiryTs),
    nowSec,
    Number(m.minTauSecs),
  );

  // Exact on-chain AddLiquidity & RemoveLiquidity pro-rata + OI-backing guard parity (P0-03 & P0-05)
  const poolYesE6 = m.xYesE6 + m.shelteredYesE6;
  const poolNoE6 = m.yNoE6 + m.shelteredNoE6;
  const maxSideE6 = poolYesE6 > poolNoE6 ? poolYesE6 : poolNoE6;
  const lpAmountE6 = BigInt(Math.floor(lpAmount * USDC_UNIT));
  const estLpMinted =
    maxSideE6 > 0n && m.totalLpShares > 0n
      ? Number((m.totalLpShares * lpAmountE6) / maxSideE6) / USDC_UNIT
      : lpAmount;

  const minRequiredLE6 = (() => {
    const reqOi = ceilDivBigInt(m.longOiE6 + m.shortOiE6, 4n);
    const reqSkew = ceilDivBigInt(skewTransition.oldSkewE6, 2n);
    let floor = MIN_ACTIVE_L_E6;
    if (reqOi > floor) floor = reqOi;
    if (reqSkew > floor) floor = reqSkew;
    return floor;
  })();
  const minRequiredLUsd = Number(minRequiredLE6) / USDC_UNIT;
  const removeSubLActiveE6 =
    m.totalLpShares > 0n ? ceilDivBigInt(m.lActiveE6 * lpAmountE6, m.totalLpShares) : 0n;
  const removeLAfterE6 = m.lActiveE6 > removeSubLActiveE6 ? m.lActiveE6 - removeSubLActiveE6 : 0n;
  const removeViolatesOiFloor =
    lpAction === 'remove' &&
    lpAmountE6 > 0n &&
    (lpAmountE6 >= m.totalLpShares || removeLAfterE6 < minRequiredLE6);

  const estLpMergedOutE6 =
    m.totalLpShares > 0n && lpAmountE6 > 0n
      ? (() => {
          const totYes = (m.xYesE6 * lpAmountE6) / m.totalLpShares + (m.shelteredYesE6 * lpAmountE6) / m.totalLpShares;
          const totNo = (m.yNoE6 * lpAmountE6) / m.totalLpShares + (m.shelteredNoE6 * lpAmountE6) / m.totalLpShares;
          return totYes < totNo ? totYes : totNo;
        })()
      : 0n;
  const estLpUsdcOut = Number(estLpMergedOutE6 + pendingShelteredE6) / USDC_UNIT;

  const tradingFrozen = market.isExpired || market.isResolved || solvency.paused;
  const removeLpBlocked = market.isExpired || market.isResolved || removeViolatesOiFloor;
  const perpOpenBlocked =
    busyAction === 'perp-open' ||
    perpCollateral <= 0 ||
    tradingFrozen ||
    !perpRiskCheck.ok ||
    postOpenBelowTarget;

  return (
    <div className="terminal-panel flex flex-col rounded-lg">
      {/* 4 Crisp Mode Tabs */}
      <div className="grid grid-cols-4 gap-1 border-b border-slate-800/80 p-1.5">
        {(
          [
            { id: 'spot', label: 'Spot pm-AMM', short: 'Spot', icon: Zap },
            { id: 'perp', label: '5x Perp', short: '5x Perp', icon: Sliders },
            { id: 'lp', label: 'Dynamic LP', short: 'LP', icon: Layers },
            { id: 'mintmerge', label: 'Mint / Merge', short: 'Mint', icon: ArrowLeftRight },
          ] as const
        ).map(({ id, label, short, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`flex items-center justify-center gap-1 rounded-md px-1 py-2 text-[11px] font-semibold transition ${
              tab === id
                ? 'bg-violet-600/25 text-violet-100 ring-1 ring-inset ring-violet-500/50'
                : 'text-slate-400 hover:bg-slate-800/50 hover:text-slate-200'
            }`}
          >
            <Icon className="h-3 w-3 shrink-0" />
            <span className="hidden sm:inline">{label}</span>
            <span className="sm:hidden">{short}</span>
          </button>
        ))}
      </div>

      {/* Sub-header: Active Market + 1-Sig Atomic Onboarding / Mode Indicator */}
      <div className="flex flex-wrap items-center justify-between gap-1.5 border-b border-slate-800/60 bg-[#090e16] px-3.5 py-1.5 font-mono text-[10px]">
        <span className="font-semibold text-slate-300">{m.symbol}</span>
        {needsAtomicOnboarding ? (
          <span className="inline-flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 font-semibold text-sky-200">
            <Sparkles className="h-2.5 w-2.5" />
            <span>1-Sig Atomic: InitAndFaucet + Trade</span>
          </span>
        ) : mode === 'LIVE_DEVNET' ? (
          <span className="text-emerald-400">● Signed Devnet Execution</span>
        ) : (
          <span className="text-amber-300/90">◐ Interactive Preview (1-Sig Ready on Devnet)</span>
        )}
      </div>

      {/* Prefill Notification Pill */}
      {prefillBanner && (
        <div className="flex items-center justify-between border-b border-violet-500/25 bg-violet-500/10 px-3.5 py-1.5 font-mono text-[10px] text-violet-200">
          <span>⚡ {prefillBanner}</span>
          <button
            type="button"
            onClick={() => setPrefillBanner(null)}
            className="text-violet-300 hover:text-white"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Resolved Market Banner w/ Claim Settled CTA */}
      {market.isResolved && (
        <div className="border-b border-emerald-500/30 bg-emerald-500/10 px-3.5 py-2.5 text-xs">
          <div className="flex items-center justify-between gap-2">
            <div>
              <div className="flex items-center gap-1.5 font-bold text-emerald-200">
                <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                <span>
                  Settled {m.status === MarketStatus.ResolvedYes ? 'YES ($1.00)' : 'NO ($1.00)'} via Pyth
                </span>
              </div>
              <div className="mt-0.5 font-mono text-[10px] text-emerald-200/80">
                Slot #{m.settledPythSlot.toString()} · Conf ±
                {fmtUsd(Number(m.settledPythConfE6) / USDC_UNIT, 3)}
              </div>
            </div>
            <button
              type="button"
              disabled={busyAction === 'claim'}
              onClick={onClaimSettled}
              className="rounded border border-emerald-400/50 bg-emerald-600 px-2.5 py-1.5 font-mono text-[11px] font-bold text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              {busyAction === 'claim' ? 'Claiming…' : 'Claim Settled'}
            </button>
          </div>
        </div>
      )}

      {/* Post-Expiry Freeze Notice (RT-A) */}
      {market.isExpired && !market.isResolved && (
        <div className="border-b border-amber-500/35 bg-amber-500/10 px-3.5 py-2 font-mono text-[10px] text-amber-200">
          RT-A Expiry Freeze Active: Swaps, Perp Opens &amp; Mint are frozen. Use{' '}
          <strong>Merge</strong> (Mint/Merge tab) or click <strong>Settle via Pyth</strong> in Keeper Radar.
        </div>
      )}

      <div className="flex-1 p-3.5 sm:p-4">
        {/* ================= TAB 1: SPOT pm-AMM ================= */}
        {tab === 'spot' && (
          <div className="space-y-3">
            {/* Buy / Sell Segmented Switch */}
            <div className="grid grid-cols-2 gap-1 rounded-md border border-slate-800 bg-[#080d14] p-1">
              <button
                type="button"
                onClick={() => setIsBuy(true)}
                className={`rounded py-1.5 text-xs font-semibold transition ${
                  isBuy ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Buy Shares
              </button>
              <button
                type="button"
                onClick={() => setIsBuy(false)}
                className={`rounded py-1.5 text-xs font-semibold transition ${
                  !isBuy ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Sell (O(1) Closed-Form)
              </button>
            </div>

            {/* YES / NO Outcome Selector */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setOutcome(0)}
                className={`rounded-md border px-3 py-2 text-left transition ${
                  outcome === 0
                    ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                    : 'border-slate-800 bg-[#080d14] text-slate-400 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between text-[11px] font-semibold">
                  <span>YES</span>
                  <span className="font-mono text-emerald-300">{fmtCents(spotProb)}</span>
                </div>
                <div className="mt-0.5 font-mono text-[10px] opacity-75 tabular-nums">
                  Bal: {userYes.toFixed(2)} sh
                </div>
              </button>
              <button
                type="button"
                onClick={() => setOutcome(1)}
                className={`rounded-md border px-3 py-2 text-left transition ${
                  outcome === 1
                    ? 'border-rose-500/60 bg-rose-500/15 text-rose-200'
                    : 'border-slate-800 bg-[#080d14] text-slate-400 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between text-[11px] font-semibold">
                  <span>NO</span>
                  <span className="font-mono text-rose-300">{fmtCents(1 - spotProb)}</span>
                </div>
                <div className="mt-0.5 font-mono text-[10px] opacity-75 tabular-nums">
                  Bal: {userNo.toFixed(2)} sh
                </div>
              </button>
            </div>

            {/* Amount Input */}
            <div>
              <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  {isBuy ? 'Pay Amount (Test-USDC)' : `Sell ${outcome === 0 ? 'YES' : 'NO'} Shares`}
                </span>
                <span className="font-mono tabular-nums">
                  Avail:{' '}
                  {isBuy
                    ? fmtUsd(usdcBalance, 2)
                    : `${(outcome === 0 ? userYes : userNo).toFixed(2)} sh`}
                </span>
              </div>
              <div className="relative">
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={spotAmountStr}
                  onChange={(e) => setSpotAmountStr(e.target.value)}
                  className="w-full rounded-md border border-slate-700/90 bg-[#080d14] px-3 py-2 pr-16 font-mono text-sm font-semibold text-white outline-none focus:border-violet-500"
                />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-xs text-slate-500">
                  {isBuy ? 'USDC' : outcome === 0 ? 'YES' : 'NO'}
                </span>
              </div>
              <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                {isBuy
                  ? [100, 250, 1000, Math.floor(usdcBalance)].map((amt, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => setSpotAmountStr(String(Math.max(0, amt)))}
                        className="rounded border border-slate-800 bg-[#090e16] py-1 font-mono text-[11px] text-slate-300 hover:border-slate-700 hover:text-white"
                      >
                        {idx === 3 ? 'MAX' : `$${amt}`}
                      </button>
                    ))
                  : [25, 50, 75, 100].map((pct) => {
                      const availE6 = outcome === 0 ? userYesE6 : userNoE6;
                      return (
                        <button
                          key={pct}
                          type="button"
                          onClick={() => setSpotAmountStr(floorMicroShareString(availE6, pct, 100))}
                          className="rounded border border-slate-800 bg-[#090e16] py-1 font-mono text-[11px] text-slate-300 hover:border-slate-700 hover:text-white"
                        >
                          {pct}%
                        </button>
                      );
                    })}
              </div>
            </div>

            {/* Slippage Guard */}
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-400">Slippage Tolerance</span>
              <div className="flex items-center gap-1">
                {[50, 100, 200].map((bps) => (
                  <button
                    key={bps}
                    type="button"
                    onClick={() => setSlippageBps(bps)}
                    className={`rounded px-2 py-0.5 font-mono text-[10px] ${
                      slippageBps === bps
                        ? 'border border-violet-500/50 bg-violet-500/25 text-violet-200'
                        : 'border border-slate-800 bg-[#080d14] text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {(bps / 100).toFixed(1)}%
                  </button>
                ))}
              </div>
            </div>

            {/* Live Quote & Post-Trade Dynamic Toxicity / Gamma Fee Breakdown */}
            {spotQuotePack && (
              <div className="terminal-inset space-y-1.5 rounded-md p-3 font-mono text-xs tabular-nums">
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">
                    {isBuy ? `Est. ${outcome === 0 ? 'YES' : 'NO'} Out` : 'Est. USDC Out'}
                  </span>
                  <span className="text-sm font-bold text-white">
                    {isBuy
                      ? `${spotQuotePack.quote.amountOut.toFixed(2)} ${outcome === 0 ? 'YES' : 'NO'}`
                      : fmtUsd(spotQuotePack.quote.amountOut, 2)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-500">Avg Execution Price</span>
                  <span className="text-slate-200">
                    {fmtCents(spotQuotePack.quote.effectivePrice)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-500">Post-Trade Prob</span>
                  <span className="text-violet-300">
                    {fmtProb(spotQuotePack.quote.preProbYes, 2)} →{' '}
                    {fmtProb(spotQuotePack.quote.postProbYes, 2)} ({fmtBps(spotQuotePack.quote.priceImpactBps)} imp)
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-500">Dynamic Fee (Base + Tox + Γ)</span>
                  <span
                    className={
                      spotQuotePack.dynFeeBps > swapFeeBps ? 'text-amber-300' : 'text-emerald-300'
                    }
                  >
                    {spotQuotePack.dynFeeBps} bps ({fmtUsd(spotQuotePack.quote.feeUsdc, 2)})
                  </span>
                </div>
                <div className="flex items-center justify-between text-[10px] text-slate-500">
                  <span>
                    Base {swapFeeBps} + Tox {spotQuotePack.toxBps} + Gamma {spotQuotePack.gammaBps} bps
                  </span>
                  <span>80% LP / 20% Ins</span>
                </div>
                <div className="flex items-center justify-between border-t border-slate-800/80 pt-1.5 text-[11px]">
                  <span className="inline-flex items-center gap-1 text-slate-500">
                    <Cpu className="h-3 w-3 text-violet-400" />
                    <span>Agave SBF CU</span>
                  </span>
                  <span className="text-sky-300">
                    ~{((spotQuotePack.quote.estimatedCu || (isBuy ? ESTIMATED_CU_SWAP_BUY : ESTIMATED_CU_SWAP_SELL)) / 1000).toFixed(1)}k CU{' '}
                    {!isBuy && '· O(1) Closed-Form'}
                  </span>
                </div>
              </div>
            )}

            <button
              type="button"
              disabled={busyAction === 'swap' || spotAmount <= 0 || tradingFrozen}
              onClick={() => onSwap({ isBuy, outcome, amountIn: spotAmount, slippageBps })}
              className={`w-full rounded-md py-2.5 text-xs font-bold tracking-wide text-white transition disabled:opacity-50 ${
                outcome === 0
                  ? 'bg-emerald-600 shadow-[0_0_20px_rgba(16,185,129,0.22)] hover:bg-emerald-500'
                  : 'bg-rose-600 shadow-[0_0_20px_rgba(244,63,94,0.22)] hover:bg-rose-500'
              }`}
            >
              {busyAction === 'swap'
                ? 'Executing…'
                : needsAtomicOnboarding
                  ? `1-Sig Faucet + ${isBuy ? 'Buy' : 'Sell'} ${outcome === 0 ? 'YES' : 'NO'}`
                  : mode === 'LIVE_DEVNET'
                    ? `${isBuy ? 'Buy' : 'Sell'} ${outcome === 0 ? 'YES' : 'NO'} on Devnet`
                    : `${isBuy ? 'Buy' : 'Sell'} ${outcome === 0 ? 'YES' : 'NO'} (Preview)`}
            </button>
          </div>
        )}

        {/* ================= TAB 2: 5x BINARY PERP ================= */}
        {tab === 'perp' && (
          <div className="space-y-3">
            {/* Long / Short Probability Direction */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setPerpDir(PerpDirection.LongYes)}
                className={`rounded-md border py-2 text-xs font-bold transition ${
                  perpDir === PerpDirection.LongYes
                    ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-300'
                    : 'border-slate-800 bg-[#080d14] text-slate-400 hover:text-slate-200'
                }`}
              >
                LONG YES Prob
              </button>
              <button
                type="button"
                onClick={() => setPerpDir(PerpDirection.ShortYes)}
                className={`rounded-md border py-2 text-xs font-bold transition ${
                  perpDir === PerpDirection.ShortYes
                    ? 'border-rose-500/60 bg-rose-500/15 text-rose-300'
                    : 'border-slate-800 bg-[#080d14] text-slate-400 hover:text-slate-200'
                }`}
              >
                SHORT YES Prob
              </button>
            </div>

            {/* Collateral Input */}
            <div>
              <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                <span>Isolated Margin (Test-USDC)</span>
                <span className="font-mono tabular-nums">Avail: {fmtUsd(usdcBalance, 2)}</span>
              </div>
              <div className="relative">
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={perpCollateralStr}
                  onChange={(e) => setPerpCollateralStr(e.target.value)}
                  className="w-full rounded-md border border-slate-700/90 bg-[#080d14] px-3 py-2 pr-16 font-mono text-sm font-semibold text-white outline-none focus:border-violet-500"
                />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-xs text-slate-500">
                  USDC
                </span>
              </div>
            </div>

            {/* Leverage Slider (1.0x - 5.0x) */}
            <div className="terminal-inset rounded-md p-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-400">Leverage (Isolated)</span>
                <span className="font-mono text-sm font-bold text-violet-300 tabular-nums">
                  {leverageX.toFixed(1)}x · {fmtUsd(perpSizeUsd, 0)} size
                </span>
              </div>
              <input
                type="range"
                min={1}
                max={5}
                step={0.1}
                value={leverageX}
                onChange={(e) => setLeverageX(Number(e.target.value))}
                className="quant-slider mt-2 w-full"
              />
              <div className="mt-1.5 flex items-center justify-between">
                {[1, 2, 3, 4, 5].map((x) => (
                  <button
                    key={x}
                    type="button"
                    onClick={() => setLeverageX(x)}
                    className={`rounded px-2 py-0.5 font-mono text-[10px] ${
                      Math.abs(leverageX - x) < 0.05
                        ? 'border border-violet-500/50 bg-violet-500/30 text-violet-200'
                        : 'text-slate-500 hover:text-slate-300'
                    }`}
                  >
                    {x}x
                  </button>
                ))}
              </div>
            </div>

            {/* EWMA Mark vs Dual-Price Fill + Risk-Reducing Discount + Partial-Liq Band */}
            <div className="terminal-inset space-y-1.5 rounded-md p-3 font-mono text-xs tabular-nums">
              <div className="flex items-center justify-between text-[11px]">
                <span className="inline-flex items-center gap-1 text-violet-300">
                  <ShieldCheck className="h-3 w-3" />
                  <span>EWMA Mark vs Dual Fill</span>
                </span>
                <span className="text-white">
                  {fmtProb(ewmaProb, 2)} →{' '}
                  <strong className="text-sky-300">{fmtProb(dualFillProb, 2)}</strong>
                </span>
              </div>
              <div className="flex items-center justify-between text-[10px] text-slate-500">
                <span>Adverse-Selection &amp; Skew Spread</span>
                <span>+{fillSpreadBps} bps · flash-proof</span>
              </div>

              <div className="flex items-center justify-between text-[11px]">
                <span className="inline-flex items-center gap-1 text-rose-300">
                  <AlertTriangle className="h-3 w-3" />
                  <span>Partial-Liq Trigger ({(maintBps / 100).toFixed(0)}%)</span>
                </span>
                <span className="font-bold text-rose-400">{fmtProb(liqProb, 2)}</span>
              </div>

              {/* Partial Liquidation Safety Band Visual */}
              <div className="rounded border border-slate-800/90 bg-[#060a10] p-2 text-[10px]">
                <div className="flex items-center justify-between text-slate-400">
                  <span>Partial-Liq Band</span>
                  <span className="text-emerald-300">
                    {(maintBps / 100).toFixed(0)}% maint → {(targetPartialMarginBps / 100).toFixed(0)}% restore
                  </span>
                </div>
                <div className="mt-1.5 flex h-1.5 overflow-hidden rounded-full bg-slate-800">
                  <div className="w-[15%] bg-rose-500" title="0-3% Full Liq Critical Floor" />
                  <div className="w-[25%] bg-amber-400" title="3-8% Closed-Form Partial Liq Zone" />
                  <div className="w-[20%] bg-sky-400" title="8-12% Target Restoration Buffer" />
                  <div className="flex-1 bg-emerald-500/80" title=">=12% Healthy Margin" />
                </div>
                <div className="mt-1 flex justify-between text-[9px] text-slate-500">
                  <span>0% Full</span>
                  <span>3% Crit</span>
                  <span>8% Maint</span>
                  <span>12% Target</span>
                  <span>20%+ Init</span>
                </div>
              </div>

              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Open Fee</span>
                <div className="flex items-center gap-1.5">
                  {isRiskReducing ? (
                    <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[9px] font-bold text-emerald-300">
                      -50% RISK-REDUCING
                    </span>
                  ) : skewTransition.flipsPolarity ? (
                    <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 text-[9px] font-bold text-amber-200">
                      POLARITY FLIP · FULL FEE
                    </span>
                  ) : null}
                  <span className="text-slate-200">
                    {(effectivePerpFeeBps / 100).toFixed(2)}% ({fmtUsd(perpOpenFeeUsd, 2)})
                  </span>
                </div>
              </div>

              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Funding Rate</span>
                <span className={hourlyFundingBps >= 0 ? 'text-amber-300' : 'text-emerald-300'}>
                  {hourlyFundingBps >= 0 ? '+' : ''}
                  {hourlyFundingBps.toFixed(2)} bps/hr
                </span>
              </div>

              {/* OI Cap & Net Skew Utilization Meter */}
              <div className="border-t border-slate-800/80 pt-1.5 text-[10px]">
                <div className="flex items-center justify-between text-slate-400">
                  <span>Market OI Cap (4×L)</span>
                  <span>
                    {fmtCompactUsd(totalOiUsd)} / {fmtCompactUsd(oiCapUsd)} ({oiUtilPct.toFixed(0)}%)
                  </span>
                </div>
                <div className="mt-1 h-1 overflow-hidden rounded-full bg-slate-800">
                  <div
                    className={`h-full rounded-full ${
                      oiUtilPct > 80 ? 'bg-amber-400' : 'bg-violet-400'
                    }`}
                    style={{ width: `${Math.max(4, oiUtilPct)}%` }}
                  />
                </div>
                <div className="mt-1 flex items-center justify-between text-slate-500">
                  <span>Net Skew / Cap</span>
                  <span>
                    {fmtCompactUsd(netSkewUsd)} / {fmtCompactUsd(skewCapUsd)} ({skewUtilPct.toFixed(0)}%)
                  </span>
                </div>
              </div>
            </div>

            {(!perpRiskCheck.ok || postOpenBelowTarget) && perpCollateral > 0 && (
              <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 font-mono text-[10px] text-rose-200">
                {!perpRiskCheck.ok
                  ? perpRiskCheck.reason === 'ProtocolPaused'
                    ? 'ProtocolPaused: new perp opens are halted unconditionally while paused.'
                    : perpRiskCheck.reason === 'AdlModeActive'
                      ? 'AdlModeActive: skew-increasing or polarity-flipping opens are blocked during ADL.'
                      : 'OiCapExceeded: order breaches 4×L gross OI, 2×L market skew, or global insurance skew cap.'
                  : `Post-open EWMA margin (${(postOpenMarginBps / 100).toFixed(1)}%) below ${(targetPartialMarginBps / 100).toFixed(0)}% safety floor — lower leverage.`}
              </div>
            )}

            <button
              type="button"
              disabled={perpOpenBlocked}
              onClick={() =>
                onOpenPerp({ direction: perpDir, collateralUsd: perpCollateral, leverageX })
              }
              className={`w-full rounded-md py-2.5 text-xs font-bold tracking-wide text-white transition disabled:opacity-50 ${
                perpDir === PerpDirection.LongYes
                  ? 'bg-emerald-600 hover:bg-emerald-500'
                  : 'bg-rose-600 hover:bg-rose-500'
              }`}
            >
              {busyAction === 'perp-open'
                ? 'Opening…'
                : needsAtomicOnboarding
                  ? `1-Sig Faucet + ${leverageX.toFixed(1)}x ${isLong ? 'LONG' : 'SHORT'}`
                  : mode === 'LIVE_DEVNET'
                    ? `Open ${leverageX.toFixed(1)}x ${isLong ? 'LONG' : 'SHORT'} on Devnet`
                    : `Open ${leverageX.toFixed(1)}x ${isLong ? 'LONG' : 'SHORT'} (Preview)`}
            </button>

            {/* User's Active Open Perp Position */}
            {activePerpMetrics && activePerpMetrics.isOpen && holdings.perp && (
              <div className="rounded-md border border-violet-500/35 bg-violet-500/10 p-2.5 font-mono text-xs tabular-nums">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-violet-200">
                    Active {activePerpMetrics.direction === 0 ? 'LONG YES' : 'SHORT YES'} (
                    {activePerpMetrics.leverage.toFixed(1)}x)
                  </span>
                  <span
                    className={`font-bold ${
                      activePerpMetrics.netPnlUsdc >= 0 ? 'text-emerald-300' : 'text-rose-300'
                    }`}
                  >
                    {activePerpMetrics.netPnlUsdc >= 0 ? '+' : ''}
                    {fmtUsd(activePerpMetrics.netPnlUsdc, 2)}
                  </span>
                </div>
                <div className="mt-1 grid grid-cols-2 gap-1 text-[10px] text-slate-300">
                  <span>Size: {fmtUsd(activePerpMetrics.sizeUsdc, 0)}</span>
                  <span>Margin: {(activePerpMetrics.marginRatioBps / 100).toFixed(1)}%</span>
                  <span>Fill: {fmtProb(activePerpMetrics.entryProb, 2)}</span>
                  <span className="text-rose-300">
                    Liq: {fmtProb(activePerpMetrics.liquidationProb, 2)}
                  </span>
                </div>
                {(holdings.perp.partialLiqCount > 0 || holdings.perp.adlCount > 0) && (
                  <div className="mt-1 text-[10px] text-amber-300">
                    Partial Liqs: {holdings.perp.partialLiqCount} · ADL Events: {holdings.perp.adlCount}
                  </div>
                )}
                <button
                  type="button"
                  disabled={busyAction === 'perp-close'}
                  onClick={onClosePerp}
                  className="mt-2 w-full rounded border border-slate-600 bg-slate-900 py-1.5 text-[11px] font-semibold text-white hover:border-rose-400 hover:text-rose-200 disabled:opacity-50"
                >
                  {busyAction === 'perp-close' ? 'Closing…' : 'Close Perp & Settle Equity'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* ================= TAB 3: DYNAMIC LP + MASTERCHEF HARVEST ================= */}
        {tab === 'lp' && (
          <div className="space-y-3">
            {/* Prominent 1-Click MasterChef Harvest Sheltered USDC Card */}
            <div className="rounded-md border border-emerald-500/40 bg-gradient-to-br from-emerald-500/15 to-sky-500/10 p-3">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="flex items-center gap-1.5 text-xs font-bold text-emerald-200">
                    <Sparkles className="h-3.5 w-3.5 text-emerald-300" />
                    <span>Harvestable Sheltered USDC</span>
                  </div>
                  <div className="mt-0.5 font-mono text-lg font-bold text-white tabular-nums">
                    {fmtUsd(pendingShelteredUsd, 2)}
                  </div>
                </div>
                <button
                  type="button"
                  disabled={busyAction === 'harvest' || pendingShelteredE6 <= 0n}
                  onClick={onHarvestSheltered}
                  className="rounded-md border border-emerald-400/60 bg-emerald-600 px-3 py-2 text-xs font-bold text-white shadow-[0_0_16px_rgba(16,185,129,0.28)] transition hover:bg-emerald-500 disabled:opacity-45"
                >
                  {busyAction === 'harvest' ? 'Harvesting…' : 'Harvest Sheltered USDC'}
                </button>
              </div>
              <p className="mt-1.5 text-[10px] leading-relaxed text-emerald-100/80">
                Q40 MasterChef accumulator withdraws earned swap fees + LVR-sheltered USDC live without burning LP shares or moving curve price.
              </p>
            </div>

            {/* Dynamic L(t) Auto-Shelter & Zero Dead-Cash Dilution */}
            <div className="terminal-inset rounded-md p-2.5">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-violet-300">
                  <Shield className="h-3.5 w-3.5" />
                  <span>Dynamic L(t) · 0 Dead-Cash Dilution</span>
                </span>
                <span className="font-mono text-xs font-bold text-white tabular-nums">
                  {(dyn.decayRatio * 100).toFixed(1)}% L₀
                </span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-violet-500 to-emerald-400"
                  style={{ width: `${Math.min(100, Math.max(4, dyn.decayRatio * 100))}%` }}
                />
              </div>
              <div className="mt-1.5 flex items-center justify-between font-mono text-[10px] text-slate-400 tabular-nums">
                <span>Active L(t): {fmtCompactUsd(lActiveUsd)}</span>
                <span className="text-emerald-300">Pool Sheltered: {fmtCompactUsd(shelteredUsd)}</span>
              </div>
              <p className="mt-1 text-[10px] text-slate-400">
                New LP deposits price purely against active curve reserves &amp; reset{' '}
                <span className="font-mono text-slate-200">sheltered_debt_e6</span> — zero dilution of prior LPs&apos; sheltered USDC.
              </p>
            </div>

            {/* Add / Remove Switch */}
            <div className="grid grid-cols-2 gap-1 rounded-md border border-slate-800 bg-[#080d14] p-1">
              <button
                type="button"
                onClick={() => setLpAction('add')}
                className={`rounded py-1.5 text-xs font-semibold ${
                  lpAction === 'add' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Add Liquidity
              </button>
              <button
                type="button"
                onClick={() => setLpAction('remove')}
                className={`rounded py-1.5 text-xs font-semibold ${
                  lpAction === 'remove'
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Remove Liquidity
              </button>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                <span>{lpAction === 'add' ? 'Deposit Test-USDC' : 'Burn LP Shares'}</span>
                <span className="font-mono tabular-nums">
                  {lpAction === 'add'
                    ? `Avail: ${fmtUsd(usdcBalance, 2)}`
                    : `Owned: ${userLp.toFixed(2)} LP`}
                </span>
              </div>
              <input
                type="number"
                min="0"
                step="any"
                value={lpAmountStr}
                onChange={(e) => setLpAmountStr(e.target.value)}
                className="w-full rounded-md border border-slate-700/90 bg-[#080d14] px-3 py-2 font-mono text-sm font-semibold text-white outline-none focus:border-violet-500"
              />
              {lpAction === 'remove' && userLpE6 > 0n && (
                <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                  {[25, 50, 75, 100].map((pct) => (
                    <button
                      key={pct}
                      type="button"
                      onClick={() => setLpAmountStr(floorMicroShareString(userLpE6, pct, 100))}
                      className="rounded border border-slate-800 bg-[#090e16] py-1 font-mono text-[11px] text-slate-300 hover:border-slate-700 hover:text-white"
                    >
                      {pct}%
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="terminal-inset space-y-1 rounded-md p-2.5 font-mono text-[11px] tabular-nums">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">
                  {lpAction === 'add' ? 'Est. LP Shares Minted' : 'Est. Merged + Harvest USDC'}
                </span>
                <span className="font-bold text-white">
                  {lpAction === 'add' ? `${estLpMinted.toFixed(2)} LP` : fmtUsd(estLpUsdcOut, 2)}
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-400">
                <span>OI-Backed L(t) Floor</span>
                <span className={removeViolatesOiFloor ? 'font-bold text-rose-300' : 'text-slate-200'}>
                  ≥ {fmtCompactUsd(minRequiredLUsd)} (L={fmtCompactUsd(lActiveUsd)})
                </span>
              </div>
              <div className="flex items-center justify-between text-slate-400">
                <span>Your LP Share</span>
                <span className="text-slate-200">
                  {userLp.toFixed(2)} LP ({totalLp > 0 ? ((userLp / totalLp) * 100).toFixed(2) : '0.00'}%)
                </span>
              </div>
            </div>

            {removeViolatesOiFloor && (
              <div className="rounded border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 font-mono text-[10px] text-rose-200">
                OI Liquidity Guard: open perp OI requires L_active ≥ {fmtCompactUsd(minRequiredLUsd)} (max(0.10, OI/4, |skew|/2)). Reduce burn size.
              </div>
            )}

            <button
              type="button"
              disabled={
                busyAction === 'lp' ||
                lpAmount <= 0 ||
                (lpAction === 'add' ? tradingFrozen : removeLpBlocked)
              }
              onClick={() => onLiquidity(lpAction, lpAmount)}
              className="w-full rounded-md bg-violet-600 py-2.5 text-xs font-bold tracking-wide text-white shadow-[0_0_20px_rgba(139,92,246,0.28)] transition hover:bg-violet-500 disabled:opacity-50"
            >
              {busyAction === 'lp'
                ? 'Submitting…'
                : `${lpAction === 'add' ? 'Add' : 'Remove'} Liquidity${mode === 'LIVE_DEVNET' ? ' on Devnet' : ' (Preview)'}`}
            </button>
          </div>
        )}

        {/* ================= TAB 4: 0-BPS MINT / MERGE COMPLETE SETS ================= */}
        {tab === 'mintmerge' && (
          <div className="space-y-3">
            <div className="rounded-md border border-sky-500/30 bg-sky-500/[0.07] p-3 text-[11px] leading-relaxed text-sky-100">
              <div className="flex items-center justify-between font-mono text-xs font-bold text-sky-200">
                <span>0-bps Complete-Set Arb Engine</span>
                <span className="rounded bg-sky-500/20 px-1.5 py-0.5 text-[10px]">0.00% FEE</span>
              </div>
              <p className="mt-1 text-[11px] text-slate-300">
                Convert <strong className="text-white">1 USDC ⇔ 1 YES + 1 NO</strong> with zero curve slippage for frictionless LP/arb rebalancing.
              </p>
              <p className="mt-1 font-mono text-[10px] text-emerald-300">
                ✓ RT-A Guarantee: Merge (YES+NO → USDC) stays OPEN pre-resolution even after expiry!
              </p>
            </div>

            <div className="grid grid-cols-2 gap-1 rounded-md border border-slate-800 bg-[#080d14] p-1">
              <button
                type="button"
                onClick={() => setMintMergeMode('mint')}
                className={`rounded py-1.5 text-xs font-semibold ${
                  mintMergeMode === 'mint'
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Mint (USDC → YES+NO)
              </button>
              <button
                type="button"
                onClick={() => setMintMergeMode('merge')}
                className={`rounded py-1.5 text-xs font-semibold ${
                  mintMergeMode === 'merge'
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Merge (YES+NO → USDC)
              </button>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                <span>
                  {mintMergeMode === 'mint' ? 'Complete Sets to Mint' : 'Complete Sets to Merge'}
                </span>
                <span className="font-mono tabular-nums">
                  {mintMergeMode === 'mint'
                    ? `Avail: ${fmtUsd(usdcBalance, 2)}`
                    : `Mergeable: ${maxMergeSets.toFixed(2)} sets`}
                </span>
              </div>
              <div className="relative">
                <input
                  type="number"
                  min="0"
                  step="any"
                  value={mintMergeAmountStr}
                  onChange={(e) => setMintMergeAmountStr(e.target.value)}
                  className="w-full rounded-md border border-slate-700/90 bg-[#080d14] px-3 py-2 pr-16 font-mono text-sm font-semibold text-white outline-none focus:border-violet-500"
                />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 font-mono text-xs text-slate-500">
                  SETS
                </span>
              </div>
              <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                {mintMergeMode === 'mint'
                  ? [100, 250, 500, 1000].map((v) => (
                      <button
                        key={v}
                        type="button"
                        onClick={() => setMintMergeAmountStr(String(v))}
                        className="rounded border border-slate-800 bg-[#090e16] py-1 font-mono text-[11px] text-slate-300 hover:text-white"
                      >
                        ${v}
                      </button>
                    ))
                  : [25, 50, 75, 100].map((pct) => (
                      <button
                        key={pct}
                        type="button"
                        onClick={() => setMintMergeAmountStr(floorMicroShareString(maxMergeSetsE6, pct, 100))}
                        className="rounded border border-slate-800 bg-[#090e16] py-1 font-mono text-[11px] text-slate-300 hover:text-white"
                      >
                        {pct}%
                      </button>
                    ))}
              </div>
            </div>

            <div className="terminal-inset space-y-1.5 rounded-md p-3 font-mono text-xs tabular-nums">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">You Receive</span>
                <span className="font-bold text-white">
                  {mintMergeMode === 'mint'
                    ? `${mintMergeAmount.toFixed(2)} YES + ${mintMergeAmount.toFixed(2)} NO`
                    : fmtUsd(mintMergeAmount, 2)}
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Protocol Fee</span>
                <span className="font-semibold text-emerald-300">0 bps ($0.00)</span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Current Inventory</span>
                <span className="text-slate-300">
                  {userYes.toFixed(2)} YES · {userNo.toFixed(2)} NO
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">SBF Compute</span>
                <span className="text-sky-300">~9.6k CU (Tag 12)</span>
              </div>
            </div>

            <button
              type="button"
              disabled={
                busyAction === 'mintmerge' ||
                mintMergeAmount <= 0 ||
                market.isResolved ||
                (mintMergeMode === 'mint' && (market.isExpired || solvency.paused))
              }
              onClick={() => onMintMerge(mintMergeMode === 'mint', mintMergeAmount)}
              className="w-full rounded-md bg-sky-600 py-2.5 text-xs font-bold tracking-wide text-white shadow-[0_0_18px_rgba(14,165,233,0.28)] transition hover:bg-sky-500 disabled:opacity-50"
            >
              {busyAction === 'mintmerge'
                ? 'Executing…'
                : mintMergeMode === 'mint'
                  ? `Mint ${mintMergeAmount.toFixed(0)} Complete Sets (0 bps)`
                  : `Merge ${mintMergeAmount.toFixed(0)} Sets → USDC (0 bps)`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
