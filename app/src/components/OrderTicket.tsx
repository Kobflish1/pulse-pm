import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  Cpu,
  Layers,
  Shield,
  Sliders,
  Zap,
} from 'lucide-react';
import {
  FP_SCALE_NUM,
  PerpDirection,
  USDC_UNIT,
  computeDynamicLiquidity,
  computeHourlyFundingBps,
  computePerpMetrics,
  previewNewPerp,
  quoteSwap,
} from '@pulsepm/sdk';
import type { TerminalDataMode, TerminalMarket, UserMarketHoldings } from '../types';
import { fmtBps, fmtCents, fmtCompactUsd, fmtProb, fmtUsd } from '../utils/format';

type TicketTab = 'spot' | 'perp' | 'lp';

interface OrderTicketProps {
  mode: TerminalDataMode;
  market: TerminalMarket | null;
  holdings: UserMarketHoldings;
  usdcBalance: number;
  swapFeeBps: number;
  maintBps: number;
  bountyBps: number;
  busyAction: string | null;
  onReferenceNotionalChange: (usd: number) => void;
  onSwap: (args: { isBuy: boolean; outcome: 0 | 1; amountIn: number; slippageBps: number }) => void;
  onOpenPerp: (args: { direction: 0 | 1; collateralUsd: number; leverageX: number }) => void;
  onClosePerp: () => void;
  onLiquidity: (action: 'add' | 'remove', amount: number) => void;
}

export function OrderTicket({
  mode,
  market,
  holdings,
  usdcBalance,
  swapFeeBps,
  maintBps,
  bountyBps,
  busyAction,
  onReferenceNotionalChange,
  onSwap,
  onOpenPerp,
  onClosePerp,
  onLiquidity,
}: OrderTicketProps) {
  const [tab, setTab] = useState<TicketTab>('spot');

  // Spot State
  const [isBuy, setIsBuy] = useState(true);
  const [outcome, setOutcome] = useState<0 | 1>(0);
  const [spotAmountStr, setSpotAmountStr] = useState('250');
  const [slippageBps, setSlippageBps] = useState(100); // 1.0%

  // 5x Perp State
  const [perpDir, setPerpDir] = useState<0 | 1>(PerpDirection.LongYes);
  const [perpCollateralStr, setPerpCollateralStr] = useState('200');
  const [leverageX, setLeverageX] = useState(5.0);

  // Dynamic LP State
  const [lpAction, setLpAction] = useState<'add' | 'remove'>('add');
  const [lpAmountStr, setLpAmountStr] = useState('1000');

  const spotAmount = Math.max(0, Number(spotAmountStr) || 0);
  const perpCollateral = Math.max(0, Number(perpCollateralStr) || 0);
  const lpAmount = Math.max(0, Number(lpAmountStr) || 0);

  // Sync user's active trade notional into Dislocation Banner Jupiter Perps delta-hedge sizing
  useEffect(() => {
    if (tab === 'spot' && spotAmount > 0) {
      onReferenceNotionalChange(spotAmount);
    } else if (tab === 'perp' && perpCollateral > 0) {
      onReferenceNotionalChange(perpCollateral * leverageX);
    }
  }, [tab, spotAmount, perpCollateral, leverageX, onReferenceNotionalChange]);

  const spotQuote = useMemo(() => {
    if (!market) return null;
    const m = market.account;
    return quoteSwap(
      Number(m.xYesE6) / USDC_UNIT,
      Number(m.yNoE6) / USDC_UNIT,
      Number(m.lActiveE6) / USDC_UNIT,
      isBuy,
      outcome,
      spotAmount,
      swapFeeBps,
    );
  }, [market, isBuy, outcome, spotAmount, swapFeeBps]);

  if (!market) return null;

  const m = market.account;
  const markProb = Number(m.lastProbE9) / FP_SCALE_NUM;
  const userYes = Number(holdings.spot?.yesSharesE6 ?? 0n) / USDC_UNIT;
  const userNo = Number(holdings.spot?.noSharesE6 ?? 0n) / USDC_UNIT;
  const userLp = Number(holdings.spot?.lpShares ?? 0n) / USDC_UNIT;

  const perpPreview = previewNewPerp({
    direction: perpDir,
    collateralUsdc: perpCollateral,
    leverageX,
    markProb,
    maintenanceMarginBps: maintBps,
  });

  const hourlyFundingBps = computeHourlyFundingBps(
    Number(m.longOiE6) / USDC_UNIT,
    Number(m.shortOiE6) / USDC_UNIT,
    Number(m.lActiveE6) / USDC_UNIT,
  );

  const activePerpMetrics = holdings.perp
    ? computePerpMetrics(holdings.perp, m, maintBps, bountyBps)
    : null;

  const nowSec = Math.floor(Date.now() / 1_000);
  const l0Usd = Number(m.l0E6) / USDC_UNIT;
  const lActiveUsd = Number(m.lActiveE6) / USDC_UNIT;
  const shelteredUsd = Number(m.shelteredUsdcE6) / USDC_UNIT;
  const totalLp = Number(m.totalLpShares) / USDC_UNIT;
  const vaultUsd = Number(m.vaultUsdcE6) / USDC_UNIT;
  const dyn = computeDynamicLiquidity(
    l0Usd,
    Number(m.openTs),
    Number(m.expiryTs),
    nowSec,
    Number(m.minTauSecs),
  );

  const estLpMinted = vaultUsd > 0 ? (lpAmount / vaultUsd) * totalLp : lpAmount;
  const estLpUsdcOut = totalLp > 0 ? (lpAmount / totalLp) * vaultUsd : 0;

  return (
    <div className="terminal-panel flex flex-col rounded-lg">
      {/* Top Tabs */}
      <div className="grid grid-cols-3 border-b border-slate-800/80 p-1.5">
        {(
          [
            { id: 'spot', label: 'Spot pm-AMM', icon: Zap },
            { id: 'perp', label: '5x Perp', icon: Sliders },
            { id: 'lp', label: 'Dynamic LP', icon: Layers },
          ] as const
        ).map(({ id, label, icon: Icon }) => (
          <button
            key={id}
            type="button"
            onClick={() => setTab(id)}
            className={`flex items-center justify-center gap-1.5 rounded-md py-2 text-xs font-semibold transition ${
              tab === id
                ? 'bg-violet-600/20 text-violet-200 ring-1 ring-inset ring-violet-500/45'
                : 'text-slate-400 hover:bg-slate-800/50 hover:text-slate-200'
            }`}
          >
            <Icon className="h-3.5 w-3.5" />
            <span>{label}</span>
          </button>
        ))}
      </div>

      {/* Mode Clarifier Strip */}
      <div className="flex items-center justify-between border-b border-slate-800/60 bg-[#090e16] px-4 py-1.5 font-mono text-[10px]">
        <span className="text-slate-500">{m.symbol}</span>
        {mode === 'LIVE_DEVNET' ? (
          <span className="text-emerald-400">● Signed Devnet Execution</span>
        ) : (
          <span className="text-amber-300/90">◐ Off-Chain Math Preview (Zero Fake Txs)</span>
        )}
      </div>

      <div className="flex-1 p-4">
        {/* ================= TAB 1: SPOT pm-AMM ================= */}
        {tab === 'spot' && (
          <div className="space-y-3.5">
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
                Sell Shares (O(1))
              </button>
            </div>

            {/* YES / NO Outcome Selector */}
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setOutcome(0)}
                className={`rounded-md border px-3 py-2.5 text-left transition ${
                  outcome === 0
                    ? 'border-emerald-500/60 bg-emerald-500/15 text-emerald-200'
                    : 'border-slate-800 bg-[#080d14] text-slate-400 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between text-[11px] font-semibold">
                  <span>YES</span>
                  <span className="font-mono text-emerald-300">{fmtCents(markProb)}</span>
                </div>
                <div className="mt-1 font-mono text-[10px] opacity-75 tabular-nums">
                  Owned: {userYes.toFixed(2)}
                </div>
              </button>
              <button
                type="button"
                onClick={() => setOutcome(1)}
                className={`rounded-md border px-3 py-2.5 text-left transition ${
                  outcome === 1
                    ? 'border-rose-500/60 bg-rose-500/15 text-rose-200'
                    : 'border-slate-800 bg-[#080d14] text-slate-400 hover:border-slate-700'
                }`}
              >
                <div className="flex items-center justify-between text-[11px] font-semibold">
                  <span>NO</span>
                  <span className="font-mono text-rose-300">{fmtCents(1 - markProb)}</span>
                </div>
                <div className="mt-1 font-mono text-[10px] opacity-75 tabular-nums">
                  Owned: {userNo.toFixed(2)}
                </div>
              </button>
            </div>

            {/* Input Amount */}
            <div>
              <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                <span>{isBuy ? 'Pay Amount (Test-USDC)' : `Sell ${outcome === 0 ? 'YES' : 'NO'} Shares`}</span>
                <span className="font-mono tabular-nums text-slate-400">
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
                  className="w-full rounded-md border border-slate-700/90 bg-[#080d14] px-3 py-2.5 pr-16 font-mono text-sm font-semibold text-white outline-none focus:border-violet-500"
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
                  : [0.25, 0.5, 0.75, 1].map((frac) => {
                      const avail = outcome === 0 ? userYes : userNo;
                      return (
                        <button
                          key={frac}
                          type="button"
                          onClick={() => setSpotAmountStr((avail * frac).toFixed(2))}
                          className="rounded border border-slate-800 bg-[#090e16] py-1 font-mono text-[11px] text-slate-300 hover:border-slate-700 hover:text-white"
                        >
                          {Math.round(frac * 100)}%
                        </button>
                      );
                    })}
              </div>
            </div>

            {/* Slippage Guard */}
            <div className="flex items-center justify-between text-[11px]">
              <span className="text-slate-400">Slippage Guard</span>
              <div className="flex items-center gap-1">
                {[50, 100, 200].map((bps) => (
                  <button
                    key={bps}
                    type="button"
                    onClick={() => setSlippageBps(bps)}
                    className={`rounded px-2 py-0.5 font-mono text-[10px] ${
                      slippageBps === bps
                        ? 'bg-violet-500/25 text-violet-200 border border-violet-500/50'
                        : 'bg-[#080d14] text-slate-400 border border-slate-800 hover:text-slate-200'
                    }`}
                  >
                    {(bps / 100).toFixed(1)}%
                  </button>
                ))}
              </div>
            </div>

            {/* Live pm-AMM Quote Breakdown */}
            {spotQuote && (
              <div className="terminal-inset space-y-1.5 rounded-md p-3 font-mono text-xs tabular-nums">
                <div className="flex items-center justify-between">
                  <span className="text-slate-400">
                    {isBuy ? `Est. ${outcome === 0 ? 'YES' : 'NO'} Out` : 'Est. USDC Out'}
                  </span>
                  <span className="text-sm font-bold text-white">
                    {isBuy
                      ? `${spotQuote.amountOut.toFixed(2)} ${outcome === 0 ? 'YES' : 'NO'}`
                      : fmtUsd(spotQuote.amountOut, 2)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-500">Avg Execution Price</span>
                  <span className="text-slate-200">{fmtCents(spotQuote.effectivePrice)}</span>
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-500">Post-Trade Prob</span>
                  <span className="text-violet-300">
                    {fmtProb(spotQuote.preProbYes, 2)} → {fmtProb(spotQuote.postProbYes, 2)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-500">Price Impact</span>
                  <span
                    className={
                      spotQuote.priceImpactBps > 200 ? 'text-amber-300' : 'text-emerald-300'
                    }
                  >
                    {fmtBps(spotQuote.priceImpactBps)}
                  </span>
                </div>
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-500">
                    Fee ({(swapFeeBps / 100).toFixed(2)}% · 80% LP / 20% Ins)
                  </span>
                  <span className="text-slate-300">{fmtUsd(spotQuote.feeUsdc, 3)}</span>
                </div>
                <div className="flex items-center justify-between border-t border-slate-800/80 pt-1.5 text-[11px]">
                  <span className="inline-flex items-center gap-1 text-slate-500">
                    <Cpu className="h-3 w-3 text-violet-400" />
                    <span>Measured SBF CU</span>
                  </span>
                  <span className="text-sky-300">
                    ~{(spotQuote.estimatedCu / 1000).toFixed(1)}k CU {!isBuy && '(O(1) Closed-Form)'}
                  </span>
                </div>
              </div>
            )}

            <button
              type="button"
              disabled={busyAction === 'swap' || spotAmount <= 0}
              onClick={() => onSwap({ isBuy, outcome, amountIn: spotAmount, slippageBps })}
              className={`w-full rounded-md py-2.5 text-xs font-bold tracking-wide text-white transition disabled:opacity-50 ${
                outcome === 0
                  ? 'bg-emerald-600 hover:bg-emerald-500 shadow-[0_0_20px_rgba(16,185,129,0.22)]'
                  : 'bg-rose-600 hover:bg-rose-500 shadow-[0_0_20px_rgba(244,63,94,0.22)]'
              }`}
            >
              {busyAction === 'swap'
                ? 'Executing…'
                : mode === 'LIVE_DEVNET'
                  ? `${isBuy ? 'Buy' : 'Sell'} ${outcome === 0 ? 'YES' : 'NO'} on Devnet`
                  : `Simulate ${isBuy ? 'Buy' : 'Sell'} ${outcome === 0 ? 'YES' : 'NO'} (Preview)`}
            </button>
          </div>
        )}

        {/* ================= TAB 2: 5x PREDICTION PERP ================= */}
        {tab === 'perp' && (
          <div className="space-y-3.5">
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
                <span>Isolated Margin Collateral (Test-USDC)</span>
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
            <div className="terminal-inset rounded-md p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="text-slate-400">Leverage</span>
                <span className="font-mono text-sm font-bold text-violet-300 tabular-nums">
                  {leverageX.toFixed(1)}x
                </span>
              </div>
              <input
                type="range"
                min={1}
                max={5}
                step={0.1}
                value={leverageX}
                onChange={(e) => setLeverageX(Number(e.target.value))}
                className="quant-slider mt-2.5 w-full"
              />
              <div className="mt-2 flex items-center justify-between">
                {[1, 2, 3, 4, 5].map((x) => (
                  <button
                    key={x}
                    type="button"
                    onClick={() => setLeverageX(x)}
                    className={`rounded px-2 py-0.5 font-mono text-[10px] ${
                      Math.abs(leverageX - x) < 0.05
                        ? 'bg-violet-500/30 text-violet-200 border border-violet-500/50'
                        : 'text-slate-500 hover:text-slate-300'
                    }`}
                  >
                    {x}x
                  </button>
                ))}
              </div>
            </div>

            {/* Perp Margin & Exact Liquidation Readout */}
            <div className="terminal-inset space-y-1.5 rounded-md p-3 font-mono text-xs tabular-nums">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">Contract Size (Linear)</span>
                <span className="font-bold text-white">{fmtUsd(perpPreview.sizeUsdc, 2)}</span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Entry Mark Prob</span>
                <span className="text-slate-200">{fmtProb(markProb, 2)}</span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="inline-flex items-center gap-1 text-rose-300">
                  <AlertTriangle className="h-3 w-3" />
                  <span>Liquidation Prob</span>
                </span>
                <span className="font-bold text-rose-400">
                  {fmtProb(perpPreview.liquidationProb, 2)}
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Maintenance Margin ({(maintBps / 100).toFixed(0)}%)</span>
                <span className="text-slate-300">{fmtUsd(perpPreview.maintenanceMarginUsdc, 2)}</span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Est. Funding Rate</span>
                <span className={hourlyFundingBps >= 0 ? 'text-amber-300' : 'text-emerald-300'}>
                  {hourlyFundingBps >= 0 ? '+' : ''}
                  {hourlyFundingBps.toFixed(2)} bps/hr
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Open Fee (0.10%)</span>
                <span className="text-slate-300">{fmtUsd(perpPreview.openFeeUsdc, 2)}</span>
              </div>
            </div>

            <button
              type="button"
              disabled={busyAction === 'perp-open' || perpCollateral <= 0}
              onClick={() => onOpenPerp({ direction: perpDir, collateralUsd: perpCollateral, leverageX })}
              className={`w-full rounded-md py-2.5 text-xs font-bold tracking-wide text-white transition disabled:opacity-50 ${
                perpDir === PerpDirection.LongYes
                  ? 'bg-emerald-600 hover:bg-emerald-500'
                  : 'bg-rose-600 hover:bg-rose-500'
              }`}
            >
              {busyAction === 'perp-open'
                ? 'Opening…'
                : mode === 'LIVE_DEVNET'
                  ? `Open ${leverageX.toFixed(1)}x ${perpDir === 0 ? 'LONG' : 'SHORT'} on Devnet`
                  : `Simulate ${leverageX.toFixed(1)}x ${perpDir === 0 ? 'LONG' : 'SHORT'} (Preview)`}
            </button>

            {/* User's Active Open Perp Position on this Market */}
            {activePerpMetrics && activePerpMetrics.isOpen && (
              <div className="rounded-md border border-violet-500/35 bg-violet-500/10 p-3 font-mono text-xs tabular-nums">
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
                <div className="mt-1.5 grid grid-cols-2 gap-1 text-[11px] text-slate-300">
                  <span>Size: {fmtUsd(activePerpMetrics.sizeUsdc, 0)}</span>
                  <span>Margin: {(activePerpMetrics.marginRatioBps / 100).toFixed(1)}%</span>
                  <span>Entry: {fmtProb(activePerpMetrics.entryProb, 2)}</span>
                  <span className="text-rose-300">
                    Liq: {fmtProb(activePerpMetrics.liquidationProb, 2)}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={busyAction === 'perp-close'}
                  onClick={onClosePerp}
                  className="mt-2.5 w-full rounded border border-slate-600 bg-slate-900 py-1.5 text-[11px] font-semibold text-white hover:border-rose-400 hover:text-rose-200 disabled:opacity-50"
                >
                  {busyAction === 'perp-close' ? 'Closing…' : 'Close Perp & Settle Equity'}
                </button>
              </div>
            )}
          </div>
        )}

        {/* ================= TAB 3: DYNAMIC LP ================= */}
        {tab === 'lp' && (
          <div className="space-y-3.5">
            {/* Dynamic L(t) / L_0 Decay Progress Card */}
            <div className="rounded-md border border-emerald-500/25 bg-emerald-500/5 p-3">
              <div className="flex items-center justify-between text-xs">
                <span className="inline-flex items-center gap-1.5 font-semibold text-emerald-300">
                  <Shield className="h-3.5 w-3.5" />
                  <span>Dynamic L(t) Auto-Shelter</span>
                </span>
                <span className="font-mono text-xs font-bold text-white tabular-nums">
                  L(t)/L₀ = {(dyn.decayRatio * 100).toFixed(1)}%
                </span>
              </div>
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-slate-800">
                <div
                  className="h-full rounded-full bg-gradient-to-r from-violet-500 to-emerald-400 transition-all"
                  style={{ width: `${Math.min(100, Math.max(4, dyn.decayRatio * 100))}%` }}
                />
              </div>
              <div className="mt-2 grid grid-cols-2 gap-2 font-mono text-[10px] text-slate-300 tabular-nums">
                <div>
                  <span className="text-slate-500">Active L(t): </span>
                  {fmtCompactUsd(lActiveUsd)}
                </div>
                <div className="text-right">
                  <span className="text-slate-500">Sheltered USDC: </span>
                  <span className="font-semibold text-emerald-300">{fmtCompactUsd(shelteredUsd)}</span>
                </div>
              </div>
              <p className="mt-1.5 text-[10px] leading-relaxed text-slate-400">
                As expiry approaches, L(t) = L₀√(τ/T) shrinks at constant z (zero price impact), pulling matched YES+NO pairs into risk-free USDC to shield LPs from expiry LVR.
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
                  lpAction === 'remove' ? 'bg-slate-800 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                Remove Liquidity
              </button>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                <span>{lpAction === 'add' ? 'Deposit Test-USDC' : 'Burn LP Shares'}</span>
                <span className="font-mono tabular-nums">
                  {lpAction === 'add' ? `Avail: ${fmtUsd(usdcBalance, 2)}` : `Owned: ${userLp.toFixed(2)} LP`}
                </span>
              </div>
              <input
                type="number"
                min="0"
                step="any"
                value={lpAmountStr}
                onChange={(e) => setLpAmountStr(e.target.value)}
                className="w-full rounded-md border border-slate-700/90 bg-[#080d14] px-3 py-2.5 font-mono text-sm font-semibold text-white outline-none focus:border-violet-500"
              />
            </div>

            <div className="terminal-inset space-y-1.5 rounded-md p-3 font-mono text-xs tabular-nums">
              <div className="flex items-center justify-between">
                <span className="text-slate-400">
                  {lpAction === 'add' ? 'Est. LP Shares Minted' : 'Est. USDC Redeemed'}
                </span>
                <span className="font-bold text-white">
                  {lpAction === 'add' ? `${estLpMinted.toFixed(2)} LP` : fmtUsd(estLpUsdcOut, 2)}
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Your Current LP Position</span>
                <span className="text-slate-200">
                  {userLp.toFixed(2)} LP ({totalLp > 0 ? ((userLp / totalLp) * 100).toFixed(2) : '0.00'}%)
                </span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">Pool Vault Backing</span>
                <span className="text-emerald-300">{fmtCompactUsd(vaultUsd)}</span>
              </div>
              <div className="flex items-center justify-between text-[11px]">
                <span className="text-slate-500">LP Fee Share</span>
                <span className="text-slate-300">80% of 0.20% spot fees</span>
              </div>
            </div>

            <button
              type="button"
              disabled={busyAction === 'lp' || lpAmount <= 0}
              onClick={() => onLiquidity(lpAction, lpAmount)}
              className="w-full rounded-md bg-violet-600 py-2.5 text-xs font-bold tracking-wide text-white shadow-[0_0_20px_rgba(139,92,246,0.28)] transition hover:bg-violet-500 disabled:opacity-50"
            >
              {busyAction === 'lp'
                ? 'Submitting…'
                : mode === 'LIVE_DEVNET'
                  ? `${lpAction === 'add' ? 'Add Liquidity' : 'Remove Liquidity'} on Devnet`
                  : `Simulate ${lpAction === 'add' ? 'Add' : 'Remove'} Liquidity (Preview)`}
            </button>
          </div>
        )}
      </div>
    </div>
  );
}
