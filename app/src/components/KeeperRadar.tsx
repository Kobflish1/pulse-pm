import { useState } from 'react';
import {
  AlertOctagon,
  ExternalLink,
  Radio,
  ShieldAlert,
  Terminal,
  Zap,
} from 'lucide-react';
import { PerpDirection, explorerAddressUrl, explorerTxUrl } from '@pulsepm/sdk';
import type { RadarPerpEntry, TerminalDataMode, TerminalMarket, TxLogEntry } from '../types';
import { fmtProb, fmtUsd, shortKey } from '../utils/format';

interface KeeperRadarProps {
  mode: TerminalDataMode;
  selectedMarket: TerminalMarket | null;
  radarPerps: RadarPerpEntry[];
  maintBps: number;
  busyAction: string | null;
  txLog: TxLogEntry[];
  onCrankOracle: () => void;
  onLiquidate: (entry: RadarPerpEntry) => void;
}

export function KeeperRadar({
  mode,
  selectedMarket,
  radarPerps,
  maintBps,
  busyAction,
  txLog,
  onCrankOracle,
  onLiquidate,
}: KeeperRadarProps) {
  const [filterSelectedOnly, setFilterSelectedOnly] = useState(false);

  const visiblePerps =
    filterSelectedOnly && selectedMarket
      ? radarPerps.filter((r) => r.marketPubkey.toBase58() === selectedMarket.pubkey.toBase58())
      : radarPerps;

  const liquidatableCount = visiblePerps.filter((r) => r.metrics.isLiquidatable).length;

  return (
    <section className="grid grid-cols-1 gap-4 xl:grid-cols-3">
      {/* Left 2 Columns: Permissionless Keeper & Liquidation Radar Table */}
      <div className="terminal-panel flex flex-col rounded-lg xl:col-span-2">
        <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-4 py-3">
          <div className="flex items-center gap-2.5">
            <ShieldAlert
              className={`h-4 w-4 ${liquidatableCount > 0 ? 'animate-pulse text-rose-400' : 'text-violet-400'}`}
            />
            <div>
              <div className="flex items-center gap-2">
                <h2 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                  Permissionless Keeper &amp; Liquidation Radar
                </h2>
                {liquidatableCount > 0 && (
                  <span className="rounded-full border border-rose-500/45 bg-rose-500/15 px-2 py-0.5 font-mono text-[10px] font-bold text-rose-300">
                    {liquidatableCount} LIQUIDATABLE
                  </span>
                )}
                {mode === 'SIMULATION_PREVIEW' && (
                  <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                    DEMO POSITIONS
                  </span>
                )}
              </div>
              <p className="text-[11px] text-slate-500">
                Anyone can crank Black-Scholes fair probs &amp; liquidate equity &lt; {(maintBps / 100).toFixed(0)}% maint margin for 2.5% bounty
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setFilterSelectedOnly((v) => !v)}
              className={`rounded border px-2.5 py-1.5 font-mono text-[11px] transition ${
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
              className="flex items-center gap-1.5 rounded border border-violet-500/45 bg-violet-600/20 px-3 py-1.5 text-xs font-semibold text-violet-200 transition hover:bg-violet-600/30 disabled:opacity-50"
            >
              <Radio className="h-3.5 w-3.5 text-violet-300" />
              <span>{busyAction === 'crank' ? 'Cranking…' : 'Crank Funding & Oracle'}</span>
            </button>
          </div>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left font-mono text-xs tabular-nums">
            <thead>
              <tr className="border-b border-slate-800/80 bg-[#090e16] text-[10px] uppercase tracking-wider text-slate-500">
                <th className="px-4 py-2.5">Trader</th>
                <th className="px-3 py-2.5">Market</th>
                <th className="px-3 py-2.5">Side / Size</th>
                <th className="px-3 py-2.5">Entry → Mark</th>
                <th className="px-3 py-2.5">PnL + Funding</th>
                <th className="px-3 py-2.5">Margin Health</th>
                <th className="px-4 py-2.5 text-right">Keeper Action</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {visiblePerps.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center font-sans text-xs text-slate-500">
                    No open leveraged perp positions found on Devnet yet. Open a 5x Perp above to inspect live margin health.
                  </td>
                </tr>
              ) : (
                visiblePerps.map((row) => {
                  const { metrics } = row;
                  const marginPct = metrics.marginRatioBps / 100;
                  const barPct = Math.min(100, Math.max(4, (marginPct / 30) * 100));
                  const healthTone = metrics.isLiquidatable
                    ? 'bg-rose-500'
                    : marginPct < 14
                      ? 'bg-amber-400'
                      : 'bg-emerald-400';
                  const isLiqBusy = busyAction === `liq-${row.pubkey.toBase58()}`;

                  return (
                    <tr
                      key={row.pubkey.toBase58()}
                      className={`transition hover:bg-[#101826] ${
                        metrics.isLiquidatable ? 'bg-rose-500/[0.06]' : ''
                      }`}
                    >
                      <td className="whitespace-nowrap px-4 py-2.5">
                        <a
                          href={explorerAddressUrl(row.account.owner)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-slate-300 hover:text-violet-300"
                        >
                          <span>{shortKey(row.account.owner.toBase58(), 4)}</span>
                          <ExternalLink className="h-2.5 w-2.5 opacity-60" />
                        </a>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-slate-200">{row.marketSymbol}</td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <span
                          className={`mr-1.5 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                            row.account.direction === PerpDirection.LongYes
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-rose-500/15 text-rose-300'
                          }`}
                        >
                          {row.account.direction === PerpDirection.LongYes ? 'LONG' : 'SHORT'}
                        </span>
                        <span className="text-white">{fmtUsd(metrics.sizeUsdc, 0)}</span>
                        <span className="ml-1 text-[10px] text-slate-500">
                          ({metrics.leverage.toFixed(1)}x)
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5 text-slate-300">
                        {fmtProb(metrics.entryProb, 1)} →{' '}
                        <span className="text-white">{fmtProb(metrics.markProb, 1)}</span>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
                        <div
                          className={
                            metrics.netPnlUsdc >= 0 ? 'text-emerald-300' : 'text-rose-300'
                          }
                        >
                          {metrics.netPnlUsdc >= 0 ? '+' : ''}
                          {fmtUsd(metrics.netPnlUsdc, 2)}
                        </div>
                        <div className="text-[10px] text-slate-500">
                          Fund: {metrics.fundingPnlUsdc >= 0 ? '+' : ''}
                          {fmtUsd(metrics.fundingPnlUsdc, 2)}
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-3 py-2.5">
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
                        <div className="mt-1 h-1.5 w-24 overflow-hidden rounded-full bg-slate-800">
                          <div
                            className={`h-full rounded-full ${healthTone}`}
                            style={{ width: `${barPct}%` }}
                          />
                        </div>
                      </td>
                      <td className="whitespace-nowrap px-4 py-2.5 text-right">
                        {metrics.isLiquidatable ? (
                          <button
                            type="button"
                            disabled={isLiqBusy}
                            onClick={() => onLiquidate(row)}
                            className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-rose-500/60 bg-rose-600 px-2.5 py-1.5 text-[11px] font-bold text-white shadow-[0_0_14px_rgba(244,63,94,0.35)] transition hover:bg-rose-500 disabled:opacity-50"
                          >
                            <AlertOctagon className="h-3 w-3 shrink-0" />
                            <span>
                              {isLiqBusy
                                ? 'Liquidating…'
                                : `Liquidate (+${fmtUsd(metrics.estimatedKeeperBountyUsdc, 2)})`}
                            </span>
                          </button>
                        ) : (
                          <span className="inline-flex items-center gap-1 whitespace-nowrap rounded border border-slate-800 bg-[#080d14] px-2 py-1 text-[10px] text-slate-500">
                            <Zap className="h-2.5 w-2.5 shrink-0 text-emerald-500/70" />
                            <span>Healthy (&gt;{(maintBps / 100).toFixed(0)}%)</span>
                          </span>
                        )}
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Right Column: Live Execution & Solana Explorer Activity Feed */}
      <div className="terminal-panel flex flex-col rounded-lg">
        <div className="flex items-center justify-between border-b border-slate-800/80 px-4 py-3">
          <div className="flex items-center gap-2">
            <Terminal className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="text-xs font-bold uppercase tracking-wider text-slate-200">
                Execution &amp; Receipt Feed
              </h2>
              <p className="text-[11px] text-slate-500">
                Solana Devnet TX links &amp; keeper telemetry
              </p>
            </div>
          </div>
          <span className="font-mono text-[10px] text-slate-500">{txLog.length} events</span>
        </div>

        <div className="max-h-[300px] flex-1 space-y-2 overflow-y-auto p-3">
          {txLog.length === 0 ? (
            <div className="rounded-md border border-dashed border-slate-800 p-6 text-center text-xs text-slate-500">
              No actions yet. Submit a Spot Swap, open a 5x Perp, Crank the Oracle, or Liquidate an unhealthy position.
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
                <div key={entry.id} className={`rounded-md border p-2.5 text-xs ${tone}`}>
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-semibold text-slate-100">{entry.label}</span>
                    <span className="font-mono text-[10px] text-slate-500">
                      {new Date(entry.timestampMs).toLocaleTimeString()}
                    </span>
                  </div>
                  <p className="mt-1 font-mono text-[11px] text-slate-300">{entry.detail}</p>
                  {entry.signature && (
                    <a
                      href={explorerTxUrl(entry.signature)}
                      target="_blank"
                      rel="noreferrer"
                      className="mt-1.5 inline-flex items-center gap-1 font-mono text-[10px] font-semibold text-emerald-300 hover:text-emerald-200"
                    >
                      <span>Explorer TX: {shortKey(entry.signature, 8)}</span>
                      <ExternalLink className="h-3 w-3" />
                    </a>
                  )}
                </div>
              );
            })
          )}
        </div>
      </div>
    </section>
  );
}
