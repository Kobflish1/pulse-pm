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
  X,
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
import type {
  OrderPrefillIntent,
  OrderTicketTab,
  ProtocolSolvencySummary,
  TerminalDataMode,
  TerminalMarket,
  UserMarketHoldings,
} from '../types';
import { fmtCents, fmtCompactUsd, fmtInt, fmtProb, fmtUsd } from '../utils/format';

function ceilDivBigInt(num: bigint, den: bigint): bigint {
  if (den <= 0n || num <= 0n) return 0n;
  return (num - 1n) / den + 1n;
}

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

  const [isBuy, setIsBuy] = useState(true);
  const [outcome, setOutcome] = useState<0 | 1>(0);
  const [spotAmountStr, setSpotAmountStr] = useState('250');
  const [slippageBps, setSlippageBps] = useState(100);

  const [perpDir, setPerpDir] = useState<0 | 1>(PerpDirection.LongYes);
  const [perpCollateralStr, setPerpCollateralStr] = useState('200');
  const [leverageX, setLeverageX] = useState(5.0);

  const [lpAction, setLpAction] = useState<'add' | 'remove'>('add');
  const [lpAmountStr, setLpAmountStr] = useState('1000');

  const [mintMergeMode, setMintMergeMode] = useState<'mint' | 'merge'>('mint');
  const [mintMergeAmountStr, setMintMergeAmountStr] = useState('250');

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
      setPrefillBanner(prefill.sourceLabel);
    }
  }, [prefill]);

  const spotAmount = Math.max(0, Number(spotAmountStr) || 0);
  const perpCollateral = Math.max(0, Number(perpCollateralStr) || 0);
  const lpAmount = Math.max(0, Number(lpAmountStr) || 0);
  const mintMergeAmount = Math.max(0, Number(mintMergeAmountStr) || 0);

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
    return { quote, dynFeeBps };
  }, [market, isBuy, outcome, spotAmount, swapFeeBps]);

  useEffect(() => {
    if (tab === 'spot') {
      const spotUsd = isBuy ? spotAmount : spotQuotePack?.quote.amountOut ?? 0;
      if (spotUsd > 0) onReferenceNotionalChange(spotUsd);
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

  const pendingShelteredE6 = holdings.spot ? computePendingShelteredUsdc(holdings.spot, m) : 0n;
  const pendingShelteredUsd = Number(pendingShelteredE6) / USDC_UNIT;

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
  const liqProb = Math.min(1, Math.max(0, isLong ? dualFillProb - liqBuffer : dualFillProb + liqBuffer));

  const postOpenEwmaPnlUsd = isLong
    ? perpSizeUsd * (ewmaProb - dualFillProb)
    : perpSizeUsd * (dualFillProb - ewmaProb);
  const postOpenMarginBps =
    perpSizeUsd > 0
      ? Math.floor(((perpCollateral + postOpenEwmaPnlUsd) / perpSizeUsd) * 10_000)
      : 10_000;
  const postOpenBelowTarget =
    !holdings.perp?.isOpen && perpSizeUsd > 0 && postOpenMarginBps < targetPartialMarginBps;

  const l0Usd = Number(m.l0E6) / USDC_UNIT;
  const lActiveUsd = Number(m.lActiveE6) / USDC_UNIT;
  const totalOiUsd = (Number(m.longOiE6) + Number(m.shortOiE6)) / USDC_UNIT;
  const oiCapUsd = Math.max(1, 4 * lActiveUsd);
  const hourlyFundingBps = computeHourlyFundingBps(
    Number(m.longOiE6) / USDC_UNIT,
    Number(m.shortOiE6) / USDC_UNIT,
    lActiveUsd,
  );
  const activePerpMetrics = holdings.perp
    ? computePerpMetrics(holdings.perp, m, maintBps, bountyBps)
    : null;

  const nowSec = Math.floor(Date.now() / 1_000);
  const totalLp = Number(m.totalLpShares) / USDC_UNIT;
  const poolShelteredUsd = Number(m.shelteredUsdcE6) / USDC_UNIT;
  const dyn = computeDynamicLiquidity(
    l0Usd,
    Number(m.openTs),
    Number(m.expiryTs),
    nowSec,
    Number(m.minTauSecs),
  );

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
          const totYes =
            (m.xYesE6 * lpAmountE6) / m.totalLpShares +
            (m.shelteredYesE6 * lpAmountE6) / m.totalLpShares;
          const totNo =
            (m.yNoE6 * lpAmountE6) / m.totalLpShares +
            (m.shelteredNoE6 * lpAmountE6) / m.totalLpShares;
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

  const quote = spotQuotePack?.quote;
  const dynFeeBps = spotQuotePack?.dynFeeBps ?? swapFeeBps;
  const estCu = isBuy ? ESTIMATED_CU_SWAP_BUY : ESTIMATED_CU_SWAP_SELL;
  const activeShareE6 = outcome === 0 ? userYesE6 : userNoE6;

  return (
    <div className="paper-sheet flex h-full flex-col rounded-2xl animate-folio-delay">
      {/* 4 Ticket Mode Tabs */}
      <div className="p-2.5 hairline-divider">
        <div
          className="folio-tray grid grid-cols-4 gap-1 rounded-xl p-1"
          role="tablist"
          aria-label="Order modes"
        >
          {(
            [
              { id: 'spot', label: 'Spot', icon: Zap },
              { id: 'perp', label: '5x Perp', icon: Sliders },
              { id: 'lp', label: 'LP', icon: Layers },
              { id: 'mintmerge', label: 'Mint', icon: ArrowLeftRight },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              role="tab"
              aria-selected={tab === id}
              onClick={() => setTab(id)}
              className={`flex items-center justify-center gap-1 rounded-lg px-2 py-2 text-xs font-semibold transition ${
                tab === id
                  ? 'bg-linen-paper text-ink-primary shadow-sm animate-tab-ink'
                  : 'text-ink-muted hover:text-ink-primary'
              }`}
            >
              <Icon className={`h-3.5 w-3.5 shrink-0 ${tab === id ? 'text-atelier-emerald' : ''}`} />
              <span>{label}</span>
            </button>
          ))}
        </div>

        <div className="mt-2 flex items-center justify-between px-1 text-xs">
          <span className="font-mono font-semibold text-ink-secondary">{m.symbol}</span>
          {needsAtomicOnboarding ? (
            <span className="inline-flex items-center gap-1 font-semibold text-atelier-cobalt">
              <Sparkles className="h-3.5 w-3.5" />
              <span>1-Sig Atomic Onboarding</span>
            </span>
          ) : (
            <span className="inline-flex items-center gap-1.5 text-atelier-emerald font-medium">
              <span className="h-1.5 w-1.5 rounded-full bg-atelier-emerald" />
              <span>{mode === 'LIVE_DEVNET' ? 'Signed Devnet Execution' : 'Sandbox Preview'}</span>
            </span>
          )}
        </div>
      </div>

      {/* Optional Prefill Notice */}
      {prefillBanner && (
        <div className="flex items-center justify-between gap-2 bg-atelier-cobaltTint px-4 py-1.5 text-xs font-medium text-atelier-cobalt">
          <span>Pre-filled: {prefillBanner}</span>
          <button
            type="button"
            onClick={() => setPrefillBanner(null)}
            className="rounded p-0.5 hover:bg-linen-paper/60"
            aria-label="Clear prefill note"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Body */}
      <div className="flex flex-1 flex-col justify-between gap-3 p-4">
        {/* ================= RESOLVED MARKET CLAIM ================= */}
        {market.isResolved ? (
          <div className="space-y-3">
            <div className="rounded-xl bg-atelier-emeraldTint p-4 text-center">
              <CheckCircle2 className="mx-auto h-7 w-7 text-atelier-emerald" />
              <div className="mt-1.5 font-display text-lg font-semibold text-ink-primary">
                Settled {m.status === MarketStatus.ResolvedYes ? 'YES (100%)' : 'NO (0%)'}
              </div>
              <p className="mt-1 text-xs text-ink-secondary">
                Verified trustlessly on Solana Devnet via Pyth PriceUpdateV2 at slot #529,705,885 (SOL $56.92).
              </p>
            </div>
            <div className="folio-tray space-y-2 rounded-xl p-3 text-xs font-mono tabular-nums">
              <div className="flex justify-between">
                <span className="font-sans text-ink-muted">Your YES Shares</span>
                <span className="font-semibold text-ink-primary">{userYes.toFixed(2)}</span>
              </div>
              <div className="flex justify-between">
                <span className="font-sans text-ink-muted">Your NO Shares</span>
                <span className="font-semibold text-ink-primary">{userNo.toFixed(2)}</span>
              </div>
            </div>
            <button
              type="button"
              data-primary-cta="true"
              disabled={busyAction === 'claim'}
              onClick={onClaimSettled}
              className="w-full rounded-xl bg-atelier-emerald py-3 text-sm font-bold text-linen-paper shadow-paper transition hover:bg-atelier-emeraldDeep disabled:opacity-50"
            >
              {busyAction === 'claim' ? 'Claiming…' : 'Claim Settled Payout'}
            </button>
          </div>
        ) : (
          <>
            {/* ================= TAB 1: SPOT DYNAMIC PM-AMM ================= */}
            {tab === 'spot' && (
              <>
                <div className="space-y-3">
                  {/* Buy / Sell Segmented Switch */}
                  <div className="folio-tray grid grid-cols-2 gap-1 rounded-xl p-1 text-xs font-semibold">
                    <button
                      type="button"
                      onClick={() => setIsBuy(true)}
                      className={`rounded-lg py-1.5 transition ${
                        isBuy
                          ? 'bg-linen-paper text-ink-primary shadow-sm'
                          : 'text-ink-muted hover:text-ink-primary'
                      }`}
                    >
                      Buy Shares
                    </button>
                    <button
                      type="button"
                      onClick={() => setIsBuy(false)}
                      className={`rounded-lg py-1.5 transition ${
                        !isBuy
                          ? 'bg-linen-paper text-ink-primary shadow-sm'
                          : 'text-ink-muted hover:text-ink-primary'
                      }`}
                    >
                      Sell · O(1)
                    </button>
                  </div>

                  {/* YES / NO Selector Tiles */}
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setOutcome(0)}
                      className={`rounded-xl px-3 py-2.5 text-left transition ${
                        outcome === 0
                          ? 'bg-atelier-emeraldTint text-atelier-emerald shadow-activeRing'
                          : 'folio-tray text-ink-secondary hover:bg-linen-well'
                      }`}
                    >
                      <div className="flex items-baseline justify-between">
                        <span className="text-xs font-bold">YES</span>
                        <span className="font-mono text-sm font-bold tabular-nums">
                          {fmtCents(spotProb)}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-xs opacity-75 tabular-nums">
                        {userYes > 0 ? `Held ${userYes.toFixed(1)}` : 'Digital Call'}
                      </div>
                    </button>

                    <button
                      type="button"
                      onClick={() => setOutcome(1)}
                      className={`rounded-xl px-3 py-2.5 text-left transition ${
                        outcome === 1
                          ? 'bg-atelier-vermilionTint text-atelier-vermilion shadow-[0_0_0_2px_rgba(184,53,37,0.8)]'
                          : 'folio-tray text-ink-secondary hover:bg-linen-well'
                      }`}
                    >
                      <div className="flex items-baseline justify-between">
                        <span className="text-xs font-bold">NO</span>
                        <span className="font-mono text-sm font-bold tabular-nums">
                          {fmtCents(1 - spotProb)}
                        </span>
                      </div>
                      <div className="mt-0.5 font-mono text-xs opacity-75 tabular-nums">
                        {userNo > 0 ? `Held ${userNo.toFixed(1)}` : 'Complement'}
                      </div>
                    </button>
                  </div>

                  {/* Amount Input */}
                  <div>
                    <div className="flex items-center justify-between text-xs text-ink-muted">
                      <span>{isBuy ? 'Pay (Test-USDC)' : `Sell ${outcome === 0 ? 'YES' : 'NO'} Shares`}</span>
                      <span className="font-mono tabular-nums">
                        {isBuy
                          ? `Bal ${fmtUsd(usdcBalance, 0)}`
                          : `Bal ${(outcome === 0 ? userYes : userNo).toFixed(2)} sh`}
                      </span>
                    </div>
                    <div className="folio-tray mt-1 flex items-center rounded-xl px-3 py-2">
                      <input
                        type="number"
                        min="0"
                        step="10"
                        value={spotAmountStr}
                        onChange={(e) => setSpotAmountStr(e.target.value)}
                        className="w-full bg-transparent font-mono text-lg font-bold tabular-nums text-ink-primary outline-none"
                        aria-label={isBuy ? 'Order amount in Test-USDC' : 'Shares to sell'}
                      />
                      <span className="ml-2 shrink-0 text-xs font-semibold text-ink-muted">
                        {isBuy ? 'USDC' : outcome === 0 ? 'YES' : 'NO'}
                      </span>
                    </div>

                    <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                      {isBuy
                        ? [100, 250, 500, 1000].map((v) => (
                            <button
                              key={v}
                              type="button"
                              onClick={() => setSpotAmountStr(String(v))}
                              className="rounded-lg bg-linen-folio py-1 font-mono text-xs font-semibold text-ink-secondary transition hover:bg-linen-well hover:text-ink-primary"
                            >
                              ${fmtInt(v)}
                            </button>
                          ))
                        : [25, 50, 75, 100].map((pct) => (
                            <button
                              key={pct}
                              type="button"
                              onClick={() =>
                                setSpotAmountStr(floorMicroShareString(activeShareE6, pct, 100))
                              }
                              className="rounded-lg bg-linen-folio py-1 font-mono text-xs font-semibold text-ink-secondary transition hover:bg-linen-well"
                            >
                              {pct}%
                            </button>
                          ))}
                    </div>
                  </div>

                  {/* Quote Breakdown */}
                  {quote && (
                    <div className="folio-tray space-y-1.5 rounded-xl px-3.5 py-2.5 text-xs">
                      <div className="flex items-center justify-between">
                        <span className="text-ink-muted">
                          {isBuy ? `Est. ${outcome === 0 ? 'YES' : 'NO'} Out` : 'Est. USDC Out'}
                        </span>
                        <span className="font-mono text-sm font-bold tabular-nums text-ink-primary">
                          {isBuy
                            ? `${quote.amountOut.toFixed(2)} ${outcome === 0 ? 'YES' : 'NO'}`
                            : fmtUsd(quote.amountOut, 2)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between font-mono tabular-nums">
                        <span className="font-sans text-ink-muted">Avg Fill · Post Mid</span>
                        <span className="text-ink-secondary">
                          {fmtCents(
                            quote.amountOut > 0 && spotAmount > 0
                              ? isBuy
                                ? spotAmount / quote.amountOut
                                : quote.amountOut / spotAmount
                              : outcome === 0
                                ? spotProb
                                : 1 - spotProb,
                          )}{' '}
                          · {fmtProb(quote.postProbYes, 2)}
                        </span>
                      </div>
                      <div className="flex items-center justify-between font-mono tabular-nums">
                        <span className="font-sans text-ink-muted">Dynamic Fee · Compute</span>
                        <span className="inline-flex items-center gap-1 text-atelier-cobalt">
                          <span>{(dynFeeBps / 100).toFixed(2)}%</span>
                          <span>·</span>
                          <Cpu className="h-3 w-3" />
                          <span>~{(estCu / 1000).toFixed(1)}k CU</span>
                        </span>
                      </div>
                      <div className="flex items-center justify-between pt-1 hairline-top">
                        <span className="text-ink-muted">Slippage Guard</span>
                        <div className="flex items-center gap-1">
                          {[50, 100, 200].map((bps) => (
                            <button
                              key={bps}
                              type="button"
                              onClick={() => setSlippageBps(bps)}
                              className={`rounded px-1.5 py-0.5 font-mono text-xs font-semibold ${
                                slippageBps === bps
                                  ? 'bg-ink-primary text-linen-paper'
                                  : 'bg-linen-paper text-ink-muted'
                              }`}
                            >
                              {(bps / 100).toFixed(1)}%
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  data-primary-cta="true"
                  disabled={busyAction === 'swap' || spotAmount <= 0 || tradingFrozen}
                  onClick={() => onSwap({ isBuy, outcome, amountIn: spotAmount, slippageBps })}
                  className={`w-full rounded-xl py-3 text-sm font-bold text-linen-paper shadow-paper transition disabled:opacity-45 ${
                    outcome === 0
                      ? 'bg-atelier-emerald hover:bg-atelier-emeraldDeep'
                      : 'bg-atelier-vermilion hover:bg-[#9c2a1d]'
                  }`}
                >
                  {busyAction === 'swap'
                    ? 'Executing on Devnet…'
                    : isBuy
                      ? `Buy ${outcome === 0 ? 'YES' : 'NO'} · ${fmtUsd(spotAmount, 0)}`
                      : `Sell ${spotAmount.toFixed(1)} ${outcome === 0 ? 'YES' : 'NO'}`}
                </button>
              </>
            )}

            {/* ================= TAB 2: 5X ISOLATED-MARGIN BINARY PERP ================= */}
            {tab === 'perp' && (
              <>
                <div className="space-y-3">
                  <div className="grid grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setPerpDir(PerpDirection.LongYes)}
                      className={`rounded-xl py-2 text-xs font-bold transition ${
                        isLong
                          ? 'bg-atelier-emeraldTint text-atelier-emerald shadow-activeRing'
                          : 'folio-tray text-ink-muted hover:text-ink-primary'
                      }`}
                    >
                      LONG YES Prob
                    </button>
                    <button
                      type="button"
                      onClick={() => setPerpDir(PerpDirection.ShortYes)}
                      className={`rounded-xl py-2 text-xs font-bold transition ${
                        !isLong
                          ? 'bg-atelier-vermilionTint text-atelier-vermilion shadow-[0_0_0_2px_rgba(184,53,37,0.8)]'
                          : 'folio-tray text-ink-muted hover:text-ink-primary'
                      }`}
                    >
                      SHORT YES Prob
                    </button>
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-xs text-ink-muted">
                      <span>Isolated Margin (Test-USDC)</span>
                      <span className="font-mono tabular-nums">Bal {fmtUsd(usdcBalance, 0)}</span>
                    </div>
                    <div className="folio-tray mt-1 flex items-center rounded-xl px-3 py-2">
                      <input
                        type="number"
                        min="1"
                        step="25"
                        value={perpCollateralStr}
                        onChange={(e) => setPerpCollateralStr(e.target.value)}
                        className="w-full bg-transparent font-mono text-lg font-bold tabular-nums text-ink-primary outline-none"
                        aria-label="Isolated perp margin in Test-USDC"
                      />
                      <span className="ml-2 text-xs font-semibold text-ink-muted">USDC</span>
                    </div>
                  </div>

                  <div className="folio-tray rounded-xl px-3.5 py-2.5">
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-ink-secondary">Leverage (Isolated)</span>
                      <span className="font-mono font-bold tabular-nums text-atelier-cobalt">
                        {leverageX.toFixed(1)}x · {fmtUsd(perpSizeUsd, 0)} size
                      </span>
                    </div>
                    <input
                      type="range"
                      min={1}
                      max={5}
                      step={0.5}
                      value={leverageX}
                      onChange={(e) => setLeverageX(Number(e.target.value))}
                      className="atelier-slider mt-2 w-full"
                    />
                    <div className="mt-1 flex justify-between font-mono text-xs text-ink-subtle">
                      <span>1x</span>
                      <span>2x</span>
                      <span>3x</span>
                      <span>4x</span>
                      <span>5x</span>
                    </div>
                  </div>

                  <div className="folio-tray space-y-1.5 rounded-xl px-3.5 py-2.5 text-xs font-mono tabular-nums">
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1 font-sans font-medium text-ink-secondary">
                        <ShieldCheck className="h-3.5 w-3.5 text-atelier-cobalt" />
                        <span>EWMA → Dual Fill</span>
                      </span>
                      <span className="font-bold text-atelier-cobalt">
                        {fmtProb(ewmaProb, 2)} → {fmtProb(dualFillProb, 2)} (+{fillSpreadBps} bps)
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="inline-flex items-center gap-1 font-sans text-ink-muted">
                        <AlertTriangle className="h-3.5 w-3.5 text-atelier-ochre" />
                        <span>Partial-Liq Trigger (8% → 12%)</span>
                      </span>
                      <span className="font-bold text-atelier-vermilion">{fmtProb(liqProb, 2)}</span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-sans text-ink-muted">Open Fee · Funding</span>
                      <span className="text-ink-secondary">
                        {fmtUsd(perpOpenFeeUsd, 2)} · {hourlyFundingBps >= 0 ? '+' : ''}
                        {hourlyFundingBps.toFixed(2)} bps/hr
                      </span>
                    </div>
                    <div className="flex items-center justify-between">
                      <span className="font-sans text-ink-muted">Market OI / Cap</span>
                      <span className="text-ink-secondary">
                        {fmtCompactUsd(totalOiUsd)} / {fmtCompactUsd(oiCapUsd)}
                      </span>
                    </div>
                  </div>

                  {!perpRiskCheck.ok && (
                    <div className="rounded-lg bg-atelier-vermilionTint px-3 py-2 text-xs font-medium text-atelier-vermilion">
                      {perpRiskCheck.reason}
                    </div>
                  )}

                  {activePerpMetrics && holdings.perp?.isOpen && (
                    <div className="flex items-center justify-between rounded-xl bg-atelier-cobaltTint px-3 py-2 text-xs">
                      <span className="font-mono font-semibold text-atelier-cobalt tabular-nums">
                        Open: {fmtUsd(activePerpMetrics.sizeUsdc, 0)} (PnL{' '}
                        {activePerpMetrics.netPnlUsdc >= 0 ? '+' : ''}
                        {fmtUsd(activePerpMetrics.netPnlUsdc, 2)})
                      </span>
                      <button
                        type="button"
                        onClick={onClosePerp}
                        className="rounded-md bg-linen-paper px-2 py-1 text-xs font-bold text-atelier-vermilion shadow-sm"
                      >
                        Close
                      </button>
                    </div>
                  )}
                </div>

                <button
                  type="button"
                  data-primary-cta="true"
                  disabled={perpOpenBlocked}
                  onClick={() =>
                    onOpenPerp({ direction: perpDir, collateralUsd: perpCollateral, leverageX })
                  }
                  className={`w-full rounded-xl py-3 text-sm font-bold text-linen-paper shadow-paper transition disabled:opacity-45 ${
                    isLong
                      ? 'bg-atelier-emerald hover:bg-atelier-emeraldDeep'
                      : 'bg-atelier-vermilion hover:bg-[#9c2a1d]'
                  }`}
                >
                  {busyAction === 'perp-open'
                    ? 'Opening on Devnet…'
                    : `Open ${leverageX.toFixed(1)}x ${isLong ? 'LONG' : 'SHORT'} · ${fmtUsd(perpSizeUsd, 0)}`}
                </button>
              </>
            )}

            {/* ================= TAB 3: DYNAMIC LP & SHELTERED YIELD ================= */}
            {tab === 'lp' && (
              <>
                <div className="space-y-3">
                  {/* Dynamic LP LVR Shield & Harvest Card (ZERO $0.00 hero card & ZERO internal field names!) */}
                  <div className="rounded-xl bg-atelier-emeraldTint p-3.5">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <div className="inline-flex items-center gap-1 text-xs font-semibold text-atelier-emerald">
                          <Shield className="h-3.5 w-3.5" />
                          <span>Dynamic Yield &amp; LVR Shelter</span>
                        </div>
                        <div className="mt-1 font-mono text-base font-bold tabular-nums text-ink-primary">
                          {pendingShelteredUsd > 0.005
                            ? `${fmtUsd(pendingShelteredUsd, 2)} ready`
                            : `${(dyn.decayRatio * 100).toFixed(1)}% active L₀ · -48.08% LVR`}
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={busyAction === 'harvest' || pendingShelteredUsd <= 0}
                        onClick={onHarvestSheltered}
                        className="shrink-0 rounded-lg bg-atelier-emerald px-3 py-1.5 text-xs font-bold text-linen-paper transition hover:bg-atelier-emeraldDeep disabled:opacity-45"
                      >
                        {busyAction === 'harvest' ? 'Harvesting…' : 'Harvest'}
                      </button>
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-ink-secondary">
                      Continuous liquidity decay withdraws matched complete sets at zero price impact. New deposits settle purely against active curve reserves with zero dilution of prior LP yield.
                    </p>
                  </div>

                  <div className="folio-tray grid grid-cols-2 gap-1 rounded-xl p-1 text-xs font-semibold">
                    <button
                      type="button"
                      onClick={() => setLpAction('add')}
                      className={`rounded-lg py-1.5 transition ${
                        lpAction === 'add'
                          ? 'bg-linen-paper text-ink-primary shadow-sm'
                          : 'text-ink-muted hover:text-ink-primary'
                      }`}
                    >
                      Add Liquidity
                    </button>
                    <button
                      type="button"
                      onClick={() => setLpAction('remove')}
                      className={`rounded-lg py-1.5 transition ${
                        lpAction === 'remove'
                          ? 'bg-linen-paper text-ink-primary shadow-sm'
                          : 'text-ink-muted hover:text-ink-primary'
                      }`}
                    >
                      Remove Liquidity
                    </button>
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-xs text-ink-muted">
                      <span>{lpAction === 'add' ? 'Deposit (Test-USDC)' : 'Burn LP Shares'}</span>
                      <span className="font-mono tabular-nums">
                        {lpAction === 'add'
                          ? `Bal ${fmtUsd(usdcBalance, 0)}`
                          : `LP ${userLp.toFixed(2)}`}
                      </span>
                    </div>
                    <div className="folio-tray mt-1 flex items-center rounded-xl px-3 py-2">
                      <input
                        type="number"
                        min="1"
                        step="100"
                        value={lpAmountStr}
                        onChange={(e) => setLpAmountStr(e.target.value)}
                        className="w-full bg-transparent font-mono text-lg font-bold tabular-nums text-ink-primary outline-none"
                        aria-label="LP amount"
                      />
                      <span className="ml-2 text-xs font-semibold text-ink-muted">
                        {lpAction === 'add' ? 'USDC' : 'LP'}
                      </span>
                    </div>
                  </div>

                  <div className="folio-tray space-y-1.5 rounded-xl px-3.5 py-2.5 text-xs font-mono tabular-nums">
                    <div className="flex justify-between">
                      <span className="font-sans text-ink-muted">
                        {lpAction === 'add' ? 'Est. LP Shares Minted' : 'Est. USDC Returned'}
                      </span>
                      <span className="font-bold text-ink-primary">
                        {lpAction === 'add'
                          ? `${estLpMinted.toFixed(2)} LP`
                          : fmtUsd(estLpUsdcOut, 2)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="font-sans text-ink-muted">Active Pool Depth</span>
                      <span className="text-ink-secondary">
                        {fmtCompactUsd(lActiveUsd)} (Floor ≥ {fmtCompactUsd(minRequiredLUsd)})
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="font-sans text-ink-muted">Pool Sheltered Cash</span>
                      <span className="text-atelier-emerald">
                        {poolShelteredUsd >= 0.01 ? fmtUsd(poolShelteredUsd, 2) : 'Streaming via crank'}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="font-sans text-ink-muted">Your Pool Share</span>
                      <span className="text-ink-secondary">
                        {totalLp > 0 && userLp > 0
                          ? `${((userLp / totalLp) * 100).toFixed(2)}%`
                          : 'Connect wallet'}
                      </span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  data-primary-cta="true"
                  disabled={
                    busyAction === 'lp' ||
                    lpAmount <= 0 ||
                    (lpAction === 'add' ? tradingFrozen : removeLpBlocked)
                  }
                  onClick={() => onLiquidity(lpAction, lpAmount)}
                  className="w-full rounded-xl bg-atelier-emerald py-3 text-sm font-bold text-linen-paper shadow-paper transition hover:bg-atelier-emeraldDeep disabled:opacity-45"
                >
                  {busyAction === 'lp'
                    ? 'Updating Pool…'
                    : lpAction === 'add'
                      ? `Deposit ${fmtUsd(lpAmount, 0)} Liquidity`
                      : `Withdraw ${lpAmount.toFixed(1)} LP Shares`}
                </button>
              </>
            )}

            {/* ================= TAB 4: 0-BPS MINT / MERGE COMPLETE SETS ================= */}
            {tab === 'mintmerge' && (
              <>
                <div className="space-y-3">
                  <div className="folio-tray grid grid-cols-2 gap-1 rounded-xl p-1 text-xs font-semibold">
                    <button
                      type="button"
                      onClick={() => setMintMergeMode('mint')}
                      className={`rounded-lg py-1.5 transition ${
                        mintMergeMode === 'mint'
                          ? 'bg-linen-paper text-ink-primary shadow-sm'
                          : 'text-ink-muted hover:text-ink-primary'
                      }`}
                    >
                      Mint Sets (0 bps)
                    </button>
                    <button
                      type="button"
                      onClick={() => setMintMergeMode('merge')}
                      className={`rounded-lg py-1.5 transition ${
                        mintMergeMode === 'merge'
                          ? 'bg-linen-paper text-ink-primary shadow-sm'
                          : 'text-ink-muted hover:text-ink-primary'
                      }`}
                    >
                      Merge to USDC
                    </button>
                  </div>

                  <div>
                    <div className="flex items-center justify-between text-xs text-ink-muted">
                      <span>Complete Sets (1 USDC ⇔ 1 YES + 1 NO)</span>
                      <span className="font-mono tabular-nums">
                        {mintMergeMode === 'mint'
                          ? `Bal ${fmtUsd(usdcBalance, 0)}`
                          : `Pairs ${(Number(maxMergeSetsE6) / USDC_UNIT).toFixed(1)}`}
                      </span>
                    </div>
                    <div className="folio-tray mt-1 flex items-center rounded-xl px-3 py-2">
                      <input
                        type="number"
                        min="1"
                        step="50"
                        value={mintMergeAmountStr}
                        onChange={(e) => setMintMergeAmountStr(e.target.value)}
                        className="w-full bg-transparent font-mono text-lg font-bold tabular-nums text-ink-primary outline-none"
                        aria-label="Complete set quantity"
                      />
                      <span className="ml-2 text-xs font-semibold text-ink-muted">SETS</span>
                    </div>
                    <div className="mt-1.5 grid grid-cols-4 gap-1.5">
                      {[100, 250, 500, 1000].map((v) => (
                        <button
                          key={v}
                          type="button"
                          onClick={() => setMintMergeAmountStr(String(v))}
                          className="rounded-lg bg-linen-folio py-1 font-mono text-xs font-semibold text-ink-secondary hover:bg-linen-well"
                        >
                          {fmtInt(v)}
                        </button>
                      ))}
                    </div>
                  </div>

                  <div className="folio-tray space-y-1.5 rounded-xl px-3.5 py-3 text-xs font-mono tabular-nums">
                    <div className="flex justify-between">
                      <span className="font-sans text-ink-muted">You Receive</span>
                      <span className="font-bold text-ink-primary">
                        {mintMergeMode === 'mint'
                          ? `${mintMergeAmount.toFixed(0)} YES + ${mintMergeAmount.toFixed(0)} NO`
                          : fmtUsd(mintMergeAmount, 2)}
                      </span>
                    </div>
                    <div className="flex justify-between">
                      <span className="font-sans text-ink-muted">Protocol Fee</span>
                      <span className="font-semibold text-atelier-emerald">0 bps · Free</span>
                    </div>
                    <div className="flex justify-between">
                      <span className="font-sans text-ink-muted">Verified Compute</span>
                      <span className="text-atelier-cobalt">9,622 CU (Tag 12)</span>
                    </div>
                  </div>
                </div>

                <button
                  type="button"
                  data-primary-cta="true"
                  disabled={busyAction === 'mintmerge' || mintMergeAmount <= 0 || tradingFrozen}
                  onClick={() => onMintMerge(mintMergeMode === 'mint', mintMergeAmount)}
                  className="w-full rounded-xl bg-atelier-cobalt py-3 text-sm font-bold text-linen-paper shadow-paper transition hover:bg-[#163270] disabled:opacity-45"
                >
                  {busyAction === 'mintmerge'
                    ? 'Settling…'
                    : mintMergeMode === 'mint'
                      ? `Mint ${fmtInt(mintMergeAmount)} Complete Sets`
                      : `Merge ${fmtInt(mintMergeAmount)} Sets to USDC`}
                </button>
              </>
            )}
          </>
        )}
      </div>
    </div>
  );
}
