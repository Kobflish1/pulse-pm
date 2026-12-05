import { useState } from 'react';
import {
  AlertOctagon,
  ChevronDown,
  ChevronUp,
  ExternalLink,
  Radio,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Terminal,
  Zap,
} from 'lucide-react';
import {
  PerpDirection,
  USDC_UNIT,
  explorerAddressUrl,
  explorerTxUrl,
} from '@pulsepm/sdk';
import type {
  ProtocolSolvencySummary,
  RadarPerpEntry,
  TerminalDataMode,
  TerminalMarket,
  TxLogEntry,
} from '../types';
import { fmtCompactUsd, fmtProb, fmtUsd, shortKey } from '../utils/format';

interface KeeperRadarProps {
  mode: TerminalDataMode;
  markets: TerminalMarket[];
  selectedMarket: TerminalMarket | null;
  radarPerps: RadarPerpEntry[];
  solvency: ProtocolSolvencySummary;
  maintBps: number;
  targetPartialMarginBps: number;
  busyAction: string | null;
  txLog: TxLogEntry[];
  onCrankOracle: () => void;
  onLiquidate: (entry: RadarPerpEntry) => void;
  onAdlDeleverage: (entry: RadarPerpEntry) => void;
  onResolvePyth: (market: TerminalMarket) => void;
}

export function KeeperRadar({
  mode,
  markets,
  selectedMarket,
  radarPerps,
  solvency,
  maintBps,
  targetPartialMarginBps,
  busyAction,
  txLog,
  onCrankOracle,
  onLiquidate,
  onAdlDeleverage,
  onResolvePyth,
}: KeeperRadarProps) {
  const [collapsed, setCollapsed] = useState(false);
  const [filterSelectedOnly, setFilterSelectedOnly] = useState(false);

  const visiblePerps =
    filterSelectedOnly && selectedMarket
      ? radarPerps.filter((r) => r.marketPubkey.toBase58() === selectedMarket.pubkey.toBase58())
      : radarPerps;

  const liquidatableCount = visiblePerps.filter(
    (r) => r.metrics.isLiquidatable || r.isResolvedSweepable,
  ).length;

  const expiredPythMarkets = markets.filter(
    (m) => m.isExpired && !m.isResolved && m.isPythBacked,
  );

  const insRatioPct = Math.min(
    100,
    solvency.adlThresholdUsd > 0
      ? (solvency.insuranceVaultUsd / (solvency.adlThresholdUsd * 5)) * 100
      : 100,
  );
  const skewRatioPct = Math.min(
    100,
    solvency.maxGlobalSkewUsd > 0
      ? (solvency.globalNetSkewUsd / solvency.maxGlobalSkewUsd) * 100
      : 0,
  );

  return (
    <section className="terminal-panel overflow-hidden rounded-lg">
      {/* Collapsible Master Header */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-3.5 py-2.5 sm:px-4">
        <div className="flex flex-wrap items-center gap-2">
          <ShieldAlert
            className={`h-4 w-4 ${
              liquidatableCount > 0 ? 'animate-pulse text-rose-400' : 'text-violet-400'
            }`}
          />
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-100">
            Permissionless Keeper, Partial Liq, ADL &amp; Pyth Settlement Radar
          </h2>
          {liquidatableCount > 0 && (
            <span className="rounded-full border border-rose-500/45 bg-rose-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-rose-300">
              {liquidatableCount} LIQUIDATABLE
            </span>
          )}
          {expiredPythMarkets.length > 0 && (
            <span className="rounded-full border border-sky-400/50 bg-sky-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-sky-200">
              {expiredPythMarkets.length} PYTH SETTLE READY
            </span>
          )}
          {mode === 'SIMULATION_PREVIEW' && (
            <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
              PREVIEW RADAR
            </span>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setFilterSelectedOnly((v) => !v)}
            className={`rounded border px-2 py-1 font-mono text-[10px] transition ${
              filterSelectedOnly
                ? 'border-violet-500/50 bg-violet-500/15 text-violet-200'
                : 'border-slate-800 bg-[#080d14] text-slate-400 hover:text-slate-200'
            }`}
          >
            {filterSelectedOnly ? `Only ${selectedMarket?.account.symbol ?? 'Selected'}` : 'All Markets'}
          </button>
          <button
            type="button"
            disabled={busyAction === 'crank' || !selectedMarket}
            onClick={onCrankOracle}
            className="flex items-center gap-1.5 rounded border border-violet-500/45 bg-violet-600/20 px-2.5 py-1 text-[11px] font-semibold text-violet-200 transition hover:bg-violet-600/30 disabled:opacity-50"
          >
            <Radio className="h-3 w-3 text-violet-300" />
            <span>{busyAction === 'crank' ? 'Cranking…' : 'Crank EWMA & Oracle'}</span>
          </button>
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="inline-flex items-center gap-1 rounded border border-slate-800 bg-[#080d14] px-2 py-1 font-mono text-[10px] text-slate-400 hover:text-white"
          >
            <span>{collapsed ? 'Expand' : 'Collapse'}</span>
            {collapsed ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="space-y-3 p-3.5 sm:p-4">
          {/* ADL & Global Solvency Meter + Expired Pyth Settlement Strip */}
          <div className="grid grid-cols-1 gap-2.5 lg:grid-cols-4">
            <div className="terminal-inset rounded-md p-2.5 font-mono text-[11px] tabular-nums">
              <div className="flex items-center justify-between text-[10px] text-slate-400">
                <span>Insurance vs ADL Threshold</span>
                <span className={solvency.adlActive ? 'font-bold text-rose-400' : 'text-emerald-300'}>
                  {solvency.adlActive ? 'ADL ACTIVE' : 'SAFE'}
                </span>
              </div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-bold text-white">{fmtCompactUsd(solvency.insuranceVaultUsd)}</span>
                <span className="text-[10px] text-slate-500">
                  Floor {fmtCompactUsd(solvency.adlThresholdUsd)}
                </span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full rounded-full ${
                    solvency.adlActive ? 'bg-rose-500' : 'bg-emerald-400'
                  }`}
                  style={{ width: `${Math.max(8, insRatioPct)}%` }}
                />
              </div>
            </div>

            <div className="terminal-inset rounded-md p-2.5 font-mono text-[11px] tabular-nums">
              <div className="flex items-center justify-between text-[10px] text-slate-400">
                <span>Global Net Skew / Cap</span>
                <span className="text-violet-300">{skewRatioPct.toFixed(0)}%</span>
              </div>
              <div className="mt-1 flex items-baseline justify-between">
                <span className="font-bold text-white">{fmtCompactUsd(solvency.globalNetSkewUsd)}</span>
                <span className="text-[10px] text-slate-500">
                  Cap {fmtCompactUsd(solvency.maxGlobalSkewUsd)}
                </span>
              </div>
              <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-slate-800">
                <div
                  className={`h-full rounded-full ${
                    skewRatioPct > 80 ? 'bg-amber-400' : 'bg-violet-400'
                  }`}
                  style={{ width: `${Math.max(6, skewRatioPct)}%` }}
                />
              </div>
            </div>

            <div className="terminal-inset rounded-md p-2.5 font-mono text-[11px] tabular-nums">
              <div className="flex items-center justify-between text-[10px] text-slate-400">
                <span>Perp Bad Debt Ledger</span>
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              </div>
              <div
                className={`mt-1 text-base font-bold ${
                  solvency.badDebtUsd === 0 ? 'text-emerald-300' : 'text-rose-400'
                }`}
              >
                {fmtUsd(solvency.badDebtUsd, 2)}
              </div>
              <div className="text-[10px] text-slate-500">
                Locked Collat: {fmtCompactUsd(solvency.totalLockedCollateralUsd)}
              </div>
            </div>

            {/* 1-Click Permissionless Pyth Settlement Card */}
            <div className="rounded-md border border-sky-500/35 bg-sky-500/[0.08] p-2.5 font-mono text-[11px]">
              <div className="flex items-center justify-between text-[10px] text-sky-200">
                <span className="inline-flex items-center gap-1 font-bold">
                  <Sparkles className="h-3 w-3 text-sky-300" />
                  <span>Pyth Permissionless Settle</span>
                </span>
                <span className="text-sky-300">Tag 14</span>
              </div>
              {expiredPythMarkets.length > 0 ? (
                <div className="mt-1.5 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="truncate font-bold text-white">
                      {expiredPythMarkets[0].account.symbol}
                    </div>
                    <div className="text-[10px] text-sky-200/80">
                      Bounty +
                      {fmtUsd(
                        Number(expiredPythMarkets[0].account.settlementBountyE6) / USDC_UNIT,
                        2,
                      )}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={busyAction === `pyth-${expiredPythMarkets[0].pubkey.toBase58()}`}
                    onClick={() => onResolvePyth(expiredPythMarkets[0])}
                    className="shrink-0 rounded border border-sky-400/60 bg-sky-600 px-2.5 py-1.5 text-[10px] font-bold text-white shadow-[0_0_12px_rgba(14,165,233,0.35)] hover:bg-sky-500 disabled:opacity-50"
                  >
                    {busyAction === `pyth-${expiredPythMarkets[0].pubkey.toBase58()}`
                      ? 'Settling…'
                      : 'Settle via Pyth'}
                  </button>
                </div>
              ) : (
                <div className="mt-1.5 text-[10px] text-slate-300">
                  All expired Pyth markets settled cleanly via <span className="text-sky-300">PriceUpdateV2::Full</span>.
                </div>
              )}
            </div>
          </div>

          {/* Main 2-Part Grid: Perp Health/Liquidation Table (Left 2 cols) + Execution Feed (Right 1 col) */}
          <div className="grid grid-cols-1 gap-3.5 xl:grid-cols-3">
            {/* Left 2 Columns: Perp Positions + Partial Liq Preview */}
            <div className="terminal-inset overflow-hidden rounded-md xl:col-span-2">
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-left font-mono text-xs tabular-nums">
                  <thead>
                    <tr className="border-b border-slate-800/80 bg-[#070b11] text-[10px] uppercase tracking-wider text-slate-500">
                      <th className="px-3 py-2">Trader / Market</th>
                      <th className="px-2.5 py-2">Side / Size</th>
                      <th className="px-2.5 py-2">Entry → EWMA</th>
                      <th className="px-2.5 py-2">Margin Health</th>
                      <th className="px-2.5 py-2">Partial-Liq / Risk Plan</th>
                      <th className="px-3 py-2 text-right">Keeper Action</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {visiblePerps.length === 0 ? (
                      <tr>
                        <td colSpan={6} className="px-4 py-6 text-center font-sans text-xs text-slate-500">
                          No open leveraged perp positions found. Open a 5x Perp above to inspect live EWMA health.
                        </td>
                      </tr>
                    ) : (
                      visiblePerps.map((row) => {
                        const { metrics, liquidationPlan: plan } = row;
                        const marginPct = metrics.marginRatioBps / 100;
                        const barPct = Math.min(100, Math.max(4, (marginPct / 28) * 100));
                        const healthTone = metrics.isLiquidatable
                          ? 'bg-rose-500'
                          : marginPct < 14
                            ? 'bg-amber-400'
                            : 'bg-emerald-400';
                        const isLiqBusy = busyAction === `liq-${row.pubkey.toBase58()}`;
                        const isAdlBusy = busyAction === `adl-${row.pubkey.toBase58()}`;

                        return (
                          <tr
                            key={row.pubkey.toBase58()}
                            className={`transition hover:bg-[#101826] ${
                              metrics.isLiquidatable || row.isResolvedSweepable
                                ? 'bg-rose-500/[0.06]'
                                : ''
                            }`}
                          >
                            <td className="whitespace-nowrap px-3 py-2">
                              <a
                                href={explorerAddressUrl(row.account.owner)}
                                target="_blank"
                                rel="noreferrer"
                                className="inline-flex items-center gap-1 text-slate-200 hover:text-violet-300"
                              >
                                <span>{shortKey(row.account.owner.toBase58(), 4)}</span>
                                <ExternalLink className="h-2.5 w-2.5 opacity-60" />
                              </a>
                              <div className="text-[10px] text-slate-500">{row.marketSymbol}</div>
                            </td>

                            <td className="whitespace-nowrap px-2.5 py-2">
                              <div>
                                <span
                                  className={`mr-1 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                                    row.account.direction === PerpDirection.LongYes
                                      ? 'bg-emerald-500/15 text-emerald-300'
                                      : 'bg-rose-500/15 text-rose-300'
                                  }`}
                                >
                                  {row.account.direction === PerpDirection.LongYes ? 'LONG' : 'SHORT'}
                                </span>
                                <span className="text-white">{fmtUsd(metrics.sizeUsdc, 0)}</span>
                              </div>
                              <div className="mt-0.5 text-[10px] text-slate-500">
                                {metrics.leverage.toFixed(1)}x · Collat {fmtUsd(metrics.collateralUsdc, 0)}
                              </div>
                            </td>

                            <td className="whitespace-nowrap px-2.5 py-2 text-slate-300">
                              <div>
                                {fmtProb(metrics.entryProb, 1)} →{' '}
                                <span className="text-violet-300">{fmtProb(metrics.markProb, 1)}</span>
                              </div>
                              <div
                                className={`text-[10px] ${
                                  metrics.netPnlUsdc >= 0 ? 'text-emerald-400' : 'text-rose-400'
                                }`}
                              >
                                PnL {metrics.netPnlUsdc >= 0 ? '+' : ''}
                                {fmtUsd(metrics.netPnlUsdc, 2)}
                              </div>
                            </td>

                            <td className="whitespace-nowrap px-2.5 py-2">
                              <div className="flex items-center justify-between text-[11px]">
                                <span
                                  className={
                                    metrics.isLiquidatable
                                      ? 'font-bold text-rose-400'
                                      : marginPct < 14
                                        ? 'text-amber-300'
                                        : 'text-emerald-300'
                                  }
                                >
                                  {marginPct.toFixed(1)}%
                                </span>
                                <span className="text-[10px] text-slate-500">
                                  Eq {fmtUsd(metrics.equityUsdc, 0)}
                                </span>
                              </div>
                              <div className="mt-1 h-1.5 w-20 overflow-hidden rounded-full bg-slate-800">
                                <div
                                  className={`h-full rounded-full ${healthTone}`}
                                  style={{ width: `${barPct}%` }}
                                />
                              </div>
                            </td>

                            <td className="whitespace-nowrap px-2.5 py-2 text-[10px]">
                              {row.isResolvedSweepable ? (
                                <span className="rounded border border-amber-500/40 bg-amber-500/15 px-1.5 py-0.5 font-semibold text-amber-200">
                                  RESOLVED LOSER SWEEP
                                </span>
                              ) : plan.kind === 'Partial' ? (
                                <div>
                                  <span className="rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 font-bold text-sky-200">
                                    PARTIAL dS={fmtUsd(Number(plan.closeSizeE6) / USDC_UNIT, 0)}
                                  </span>
                                  <div className="mt-0.5 text-emerald-300">
                                    Restores → ≥{(targetPartialMarginBps / 100).toFixed(0)}% margin
                                  </div>
                                </div>
                              ) : plan.kind === 'Full' ? (
                                <div>
                                  <span className="rounded border border-rose-500/45 bg-rose-500/15 px-1.5 py-0.5 font-bold text-rose-200">
                                    FULL CLOSE (&lt;3% floor)
                                  </span>
                                  <div className="mt-0.5 text-slate-400">
                                    Bad debt {fmtUsd(Number(plan.badDebtE6) / USDC_UNIT, 2)}
                                  </div>
                                </div>
                              ) : (
                                <span className="text-slate-500">
                                  Safe (&gt;{(maintBps / 100).toFixed(0)}% maint)
                                </span>
                              )}
                            </td>

                            <td className="whitespace-nowrap px-3 py-2 text-right">
                              <div className="inline-flex items-center justify-end gap-1.5">
                                {row.isResolvedSweepable || metrics.isLiquidatable ? (
                                  <button
                                    type="button"
                                    disabled={isLiqBusy}
                                    onClick={() => onLiquidate(row)}
                                    className="inline-flex items-center gap-1 rounded border border-rose-500/60 bg-rose-600 px-2 py-1 text-[10px] font-bold text-white shadow-[0_0_12px_rgba(244,63,94,0.3)] hover:bg-rose-500 disabled:opacity-50"
                                  >
                                    <AlertOctagon className="h-3 w-3 shrink-0" />
                                    <span>
                                      {isLiqBusy
                                        ? 'Running…'
                                        : row.isResolvedSweepable
                                          ? 'Sweep Loser'
                                          : plan.kind === 'Partial'
                                            ? `Partial Liq (+${fmtUsd(Number(plan.bountyE6) / USDC_UNIT, 2)})`
                                            : `Full Liq (+${fmtUsd(
                                                plan.kind === 'Full'
                                                  ? Number(plan.bountyE6) / USDC_UNIT
                                                  : metrics.estimatedKeeperBountyUsdc,
                                                2,
                                              )})`}
                                    </span>
                                  </button>
                                ) : row.isAdlEligible ? (
                                  <button
                                    type="button"
                                    disabled={isAdlBusy}
                                    onClick={() => onAdlDeleverage(row)}
                                    className="rounded border border-amber-500/50 bg-amber-600/25 px-2 py-1 text-[10px] font-bold text-amber-200 hover:bg-amber-600/40 disabled:opacity-50"
                                  >
                                    {isAdlBusy ? 'ADL…' : 'ADL Deleverage'}
                                  </button>
                                ) : (
                                  <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-[#080d14] px-2 py-1 text-[10px] text-slate-500">
                                    <Zap className="h-2.5 w-2.5 text-emerald-500/70" />
                                    <span>Healthy</span>
                                  </span>
                                )}
                              </div>
                            </td>
                          </tr>
                        );
                      })
                    )}
                  </tbody>
                </table>
              </div>
            </div>

            {/* Right Column: Execution & Explorer Receipt Feed */}
            <div className="terminal-inset flex flex-col rounded-md">
              <div className="flex items-center justify-between border-b border-slate-800/80 px-3 py-2">
                <div className="flex items-center gap-1.5">
                  <Terminal className="h-3.5 w-3.5 text-emerald-400" />
                  <span className="text-[11px] font-bold uppercase tracking-wider text-slate-200">
                    Execution &amp; Receipt Feed
                  </span>
                </div>
                <span className="font-mono text-[10px] text-slate-500">{txLog.length} events</span>
              </div>

              <div className="max-h-[240px] flex-1 space-y-1.5 overflow-y-auto p-2.5">
                {txLog.length === 0 ? (
                  <div className="rounded border border-dashed border-slate-800 p-4 text-center text-[11px] text-slate-500">
                    No actions yet. Mint tUSDC, execute a Spot/5x Perp trade, Harvest LP yield, trigger Partial Liq, or click Settle via Pyth.
                  </div>
                ) : (
                  txLog.map((entry) => {
                    const tone =
                      entry.status === 'confirmed'
                        ? 'border-emerald-500/30 bg-emerald-500/[0.06]'
                        : entry.status === 'simulated'
                          ? 'border-amber-500/25 bg-amber-500/[0.05]'
                          : 'border-rose-500/35 bg-rose-500/[0.07]';
                    return (
                      <div key={entry.id} className={`rounded border p-2 text-[11px] ${tone}`}>
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-100">{entry.label}</span>
                          <span className="font-mono text-[9.5px] text-slate-500">
                            {new Date(entry.timestampMs).toLocaleTimeString()}
                          </span>
                        </div>
                        <p className="mt-0.5 font-mono text-[10px] text-slate-300">{entry.detail}</p>
                        {entry.signature && (
                          <a
                            href={explorerTxUrl(entry.signature)}
                            target="_blank"
                            rel="noreferrer"
                            className="mt-1 inline-flex items-center gap-1 font-mono text-[10px] font-semibold text-emerald-300 hover:text-emerald-200"
                          >
                            <span>Explorer TX: {shortKey(entry.signature, 8)}</span>
                            <ExternalLink className="h-2.5 w-2.5" />
                          </a>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
            </div>
          </div>
        </div>
      )}
    </section>
  );
}
