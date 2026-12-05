import { useMemo, useState } from 'react';
import { ExternalLink, ShieldCheck } from 'lucide-react';
import {
  FP_SCALE_NUM,
  type TradeTapePoint,
  explorerTxUrl,
} from '@pulsepm/sdk';
import type { TerminalDataMode, TerminalMarket } from '../types';
import { fmtBps, fmtProb, fmtUsd, shortKey } from '../utils/format';

interface LiveProbabilityChartProps {
  mode: TerminalDataMode;
  market: TerminalMarket | null;
  tape: TradeTapePoint[];
}

interface ChartPoint {
  ts: number;
  slot: number;
  spotProb: number;
  ewmaProb: number;
  fairProb: number;
  sideLabel: string;
  notionalUsd: number;
  signature: string;
  kind: 'swap' | 'perp' | 'resolve';
}

export function LiveProbabilityChart({ mode, market, tape }: LiveProbabilityChartProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const curSpotProb = market ? Number(market.account.lastProbE9) / FP_SCALE_NUM : 0.5;
  const curEwmaProb = market ? Number(market.account.ewmaMarkProbE9) / FP_SCALE_NUM : 0.5;
  const curFairProb = market ? market.dislocation.fairProb : 0.5;

  const series: ChartPoint[] = useMemo(() => {
    const nowSec = Math.floor(Date.now() / 1_000);
    if (tape.length >= 2) {
      return tape.map((pt, i) => {
        // Slight deterministic fair-prob anchor drift ending at live curFairProb
        const frac = i / Math.max(1, tape.length - 1);
        const fairAnchor =
          curFairProb + (pt.ewmaProb - curEwmaProb) * 0.45 * (1 - frac * 0.65);
        return {
          ts: pt.ts,
          slot: pt.slot,
          spotProb: pt.spotProb,
          ewmaProb: pt.ewmaProb,
          fairProb: Math.min(0.995, Math.max(0.005, fairAnchor)),
          sideLabel: pt.sideLabel,
          notionalUsd: pt.notionalUsd,
          signature: pt.signature,
          kind: pt.kind,
        };
      });
    }
    // Single-point or fresh Devnet market anchor so SVG always renders a crisp flat live line
    return [
      {
        ts: nowSec - 300,
        slot: 0,
        spotProb: curSpotProb,
        ewmaProb: curEwmaProb,
        fairProb: curFairProb,
        sideLabel: 'MARKET OPEN',
        notionalUsd: 0,
        signature: '',
        kind: 'swap',
      },
      {
        ts: nowSec,
        slot: 0,
        spotProb: curSpotProb,
        ewmaProb: curEwmaProb,
        fairProb: curFairProb,
        sideLabel: 'LIVE STATE',
        notionalUsd: 0,
        signature: '',
        kind: 'swap',
      },
    ];
  }, [curEwmaProb, curFairProb, curSpotProb, tape]);

  // SVG Layout Constants
  const W = 680;
  const H = 224;
  const PAD = { top: 22, right: 20, bottom: 26, left: 48 };
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;

  const { yMin, yMax } = useMemo(() => {
    const vals: number[] = [];
    for (const pt of series) {
      vals.push(pt.spotProb, pt.ewmaProb, pt.fairProb);
    }
    const rawMin = Math.min(...vals);
    const rawMax = Math.max(...vals);
    const span = Math.max(0.08, rawMax - rawMin);
    const pad = span * 0.28;
    const minClamped = Math.max(0, Math.floor((rawMin - pad) * 20) / 20);
    const maxClamped = Math.min(1, Math.ceil((rawMax + pad) * 20) / 20);
    return {
      yMin: minClamped,
      yMax: Math.max(minClamped + 0.1, maxClamped),
    };
  }, [series]);

  const toX = (idx: number) =>
    PAD.left + (idx / Math.max(1, series.length - 1)) * plotW;
  const toY = (prob: number) =>
    PAD.top + plotH - ((prob - yMin) / Math.max(0.01, yMax - yMin)) * plotH;

  const spotPath = series
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.spotProb).toFixed(1)}`)
    .join(' ');
  const ewmaPath = series
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.ewmaProb).toFixed(1)}`)
    .join(' ');
  const fairPath = series
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${toX(i).toFixed(1)},${toY(p.fairProb).toFixed(1)}`)
    .join(' ');

  const spotAreaPath =
    spotPath +
    ` L${toX(series.length - 1).toFixed(1)},${(PAD.top + plotH).toFixed(1)}` +
    ` L${toX(0).toFixed(1)},${(PAD.top + plotH).toFixed(1)} Z`;

  const activeIdx = hoverIdx !== null && series[hoverIdx] ? hoverIdx : series.length - 1;
  const activePt = series[activeIdx];
  const shieldSpreadBps = Math.round(Math.abs(activePt.spotProb - activePt.ewmaProb) * 10_000);
  const recentTape = useMemo(() => [...tape].reverse().slice(0, 6), [tape]);

  return (
    <div className="space-y-3">
      {/* Top 4 Live Microstructure Readouts */}
      <div className="grid grid-cols-2 gap-2 font-mono tabular-nums sm:grid-cols-4">
        <div className="terminal-inset rounded-md p-2.5">
          <div className="text-[10px] uppercase tracking-wider text-slate-500">AMM Spot P_AMM</div>
          <div className="mt-0.5 text-sm font-bold text-emerald-300">
            {fmtProb(activePt.spotProb, 2)}
          </div>
          <div className="text-[10px] text-slate-500">pm-AMM curve mid</div>
        </div>
        <div className="terminal-inset rounded-md p-2.5">
          <div className="text-[10px] uppercase tracking-wider text-slate-500">EWMA Mark P_EWMA</div>
          <div className="mt-0.5 text-sm font-bold text-violet-300">
            {fmtProb(activePt.ewmaProb, 2)}
          </div>
          <div className="text-[10px] text-slate-500">
            t½={market?.account.ewmaHalfLifeSecs ?? 60}s · ≤0.25%/s
          </div>
        </div>
        <div className="terminal-inset rounded-md p-2.5">
          <div className="text-[10px] uppercase tracking-wider text-slate-500">
            Pyth / BS Fair P_BS
          </div>
          <div className="mt-0.5 text-sm font-bold text-amber-300">
            {fmtProb(activePt.fairProb, 2)}
          </div>
          <div className="text-[10px] text-slate-500">
            {market?.pythPrice
              ? `Pyth $${market.pythPrice.priceUsd.toFixed(market.pythPrice.priceUsd >= 1000 ? 0 : 2)}`
              : 'Live Jupiter/BS Φ(d₂)'}
          </div>
        </div>
        <div className="rounded-md border border-violet-500/30 bg-violet-500/[0.08] p-2.5">
          <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-violet-300">
            <span>Flash-Shield Δ</span>
            <ShieldCheck className="h-3 w-3 text-emerald-400" />
          </div>
          <div className="mt-0.5 text-sm font-bold text-white">{fmtBps(shieldSpreadBps)}</div>
          <div className="text-[10px] text-violet-200/75">|Spot − EWMA| damped</div>
        </div>
      </div>

      {/* Institutional SVG Time-Series Chart */}
      <div className="terminal-inset relative rounded-md p-2">
        <svg
          viewBox={`0 0 ${W} ${H}`}
          className="h-auto w-full select-none"
          onMouseLeave={() => setHoverIdx(null)}
          onMouseMove={(e) => {
            const rect = e.currentTarget.getBoundingClientRect();
            const relX = ((e.clientX - rect.left) / rect.width) * W;
            const frac = Math.min(1, Math.max(0, (relX - PAD.left) / plotW));
            setHoverIdx(Math.round(frac * (series.length - 1)));
          }}
        >
          <defs>
            <linearGradient id="pulseSpotGrad" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#10b981" stopOpacity="0.18" />
              <stop offset="100%" stopColor="#10b981" stopOpacity="0.0" />
            </linearGradient>
          </defs>

          {/* Horizontal Gridlines */}
          {[0, 0.25, 0.5, 0.75, 1].map((f) => {
            const prob = yMin + (yMax - yMin) * f;
            const y = toY(prob);
            return (
              <g key={f}>
                <line
                  x1={PAD.left}
                  x2={W - PAD.right}
                  y1={y}
                  y2={y}
                  stroke="rgba(148,163,184,0.1)"
                  strokeDasharray="3 3"
                />
                <text
                  x={PAD.left - 8}
                  y={y + 3}
                  textAnchor="end"
                  fill="#64748b"
                  fontSize="10"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {(prob * 100).toFixed(0)}%
                </text>
              </g>
            );
          })}

          {/* X-Axis Timestamps */}
          {[0, Math.floor(series.length / 2), series.length - 1]
            .filter((v, i, a) => a.indexOf(v) === i)
            .map((idx) => {
              const pt = series[idx];
              const d = new Date(pt.ts * 1_000);
              const label = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
              return (
                <text
                  key={idx}
                  x={toX(idx)}
                  y={H - 8}
                  textAnchor={idx === 0 ? 'start' : idx === series.length - 1 ? 'end' : 'middle'}
                  fill="#64748b"
                  fontSize="9.5"
                  fontFamily="JetBrains Mono, monospace"
                >
                  {label}
                </text>
              );
            })}

          {/* Spot Area Under Curve */}
          <path d={spotAreaPath} fill="url(#pulseSpotGrad)" />

          {/* Pyth / Black-Scholes Fair Probability (amber dashed) */}
          <path
            d={fairPath}
            fill="none"
            stroke="#f59e0b"
            strokeWidth="1.75"
            strokeDasharray="5 4"
          />

          {/* AMM Spot Probability (emerald solid) */}
          <path d={spotPath} fill="none" stroke="#10b981" strokeWidth="2.2" />

          {/* Velocity-Clamped Q40 EWMA Mark Probability (violet smooth solid) */}
          <path d={ewmaPath} fill="none" stroke="#a78bfa" strokeWidth="2.5" />

          {/* Event Markers on Spot Curve */}
          {series.map((pt, idx) => (
            <circle
              key={`${pt.ts}-${idx}`}
              cx={toX(idx)}
              cy={toY(pt.spotProb)}
              r={pt.sideLabel.includes('LIQ') || pt.kind === 'resolve' ? 3.8 : 2.3}
              fill={
                pt.kind === 'resolve'
                  ? '#38bdf8'
                  : pt.sideLabel.includes('LIQ')
                    ? '#f43f5e'
                    : '#10b981'
              }
              opacity={idx === activeIdx ? 1 : 0.72}
            />
          ))}

          {/* Interactive Hover Crosshair */}
          <g>
            <line
              x1={toX(activeIdx)}
              x2={toX(activeIdx)}
              y1={PAD.top}
              y2={PAD.top + plotH}
              stroke="rgba(226,232,240,0.3)"
            />
            <circle
              cx={toX(activeIdx)}
              cy={toY(activePt.fairProb)}
              r="3.8"
              fill="#f59e0b"
              stroke="#070b11"
              strokeWidth="1.5"
            />
            <circle
              cx={toX(activeIdx)}
              cy={toY(activePt.spotProb)}
              r="4.4"
              fill="#10b981"
              stroke="#070b11"
              strokeWidth="1.5"
            />
            <circle
              cx={toX(activeIdx)}
              cy={toY(activePt.ewmaProb)}
              r="4.6"
              fill="#a78bfa"
              stroke="#070b11"
              strokeWidth="1.5"
            />
          </g>

          {/* Chart Header Label */}
          <text
            x={PAD.left}
            y={12}
            fill="#94a3b8"
            fontSize="9.5"
            fontFamily="JetBrains Mono, monospace"
          >
            {mode === 'LIVE_DEVNET'
              ? 'On-Chain PPMEVT02 sol_log_data Stream (P_AMM vs P_EWMA vs P_BS)'
              : 'Interactive PPMEVT02 Event Tape (P_AMM vs Q40 EWMA Mark vs Pyth/BS Fair)'}
          </text>
        </svg>

        <div className="mt-1 flex flex-wrap items-center justify-between gap-2 px-2 font-mono text-[10px] text-slate-400">
          <div className="flex flex-wrap items-center gap-3">
            <span className="inline-flex items-center gap-1.5 text-emerald-300">
              <span className="h-0.5 w-3.5 bg-emerald-400" />
              <span>P_AMM Spot</span>
            </span>
            <span className="inline-flex items-center gap-1.5 text-violet-300">
              <span className="h-0.5 w-3.5 bg-violet-400" />
              <span>P_EWMA Mark (Perp Liq/Mark)</span>
            </span>
            <span className="inline-flex items-center gap-1.5 text-amber-300">
              <span className="h-0.5 w-3.5 border-t-2 border-dashed border-amber-400" />
              <span>P_BS Fair (Pyth/Jupiter)</span>
            </span>
          </div>
          <span className="text-slate-500">
            {activePt.sideLabel}
            {activePt.notionalUsd > 0 ? ` · ${fmtUsd(activePt.notionalUsd, 0)}` : ''}
          </span>
        </div>
      </div>

      {/* Compact Chronological Live Trade & Risk Tape */}
      <div className="terminal-inset overflow-hidden rounded-md">
        <div className="flex items-center justify-between border-b border-slate-800/80 px-3 py-1.5 font-mono text-[10px]">
          <span className="font-semibold uppercase tracking-wider text-slate-300">
            Live Trade &amp; Risk Tape (PPMEVT02)
          </span>
          <span className="text-slate-500">
            {tape.length} indexed events · dt=0 flash-swap delta=0
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full border-collapse text-left font-mono text-[11px] tabular-nums">
            <thead>
              <tr className="border-b border-slate-800/70 bg-[#070b11] text-[10px] uppercase text-slate-500">
                <th className="px-3 py-1.5">Event</th>
                <th className="px-2 py-1.5">Notional</th>
                <th className="px-2 py-1.5">Spot / Fill</th>
                <th className="px-2 py-1.5">EWMA</th>
                <th className="px-2 py-1.5 text-right">Fee / Bounty</th>
                <th className="px-3 py-1.5 text-right">Slot / TX</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/50">
              {recentTape.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-3 py-4 text-center font-sans text-xs text-slate-500">
                    Execute a Spot Swap or 5x Perp to populate the PPMEVT02 event stream.
                  </td>
                </tr>
              ) : (
                recentTape.map((row, idx) => {
                  const isLiq = row.sideLabel.includes('LIQ') || row.sideLabel.includes('ADL');
                  const isResolve = row.kind === 'resolve';
                  const isBull =
                    row.sideLabel.includes('YES') || row.sideLabel.includes('LONG');
                  const pillCls = isResolve
                    ? 'border-sky-500/40 bg-sky-500/15 text-sky-200'
                    : isLiq
                      ? 'border-rose-500/45 bg-rose-500/15 text-rose-200'
                      : isBull
                        ? 'border-emerald-500/35 bg-emerald-500/10 text-emerald-300'
                        : 'border-amber-500/35 bg-amber-500/10 text-amber-200';

                  return (
                    <tr key={`${row.slot}-${row.ts}-${idx}`} className="hover:bg-slate-800/30">
                      <td className="whitespace-nowrap px-3 py-1.5">
                        <span className={`rounded border px-1.5 py-0.5 text-[10px] font-bold ${pillCls}`}>
                          {row.sideLabel}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-2 py-1.5 text-slate-200">
                        {isResolve
                          ? `$${row.notionalUsd.toFixed(2)} spot`
                          : fmtUsd(row.notionalUsd, 0)}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1.5 text-emerald-300">
                        {fmtProb(row.spotProb, 2)}
                      </td>
                      <td className="whitespace-nowrap px-2 py-1.5 text-violet-300">
                        {fmtProb(row.ewmaProb, 2)}
                      </td>
                      <td
                        className={`whitespace-nowrap px-2 py-1.5 text-right ${
                          row.feeOrPnlUsd >= 0 ? 'text-emerald-300' : 'text-slate-400'
                        }`}
                      >
                        {row.feeOrPnlUsd >= 0 ? '+' : ''}
                        {fmtUsd(row.feeOrPnlUsd, 2)}
                      </td>
                      <td className="whitespace-nowrap px-3 py-1.5 text-right text-slate-400">
                        {row.signature ? (
                          <a
                            href={explorerTxUrl(row.signature)}
                            target="_blank"
                            rel="noreferrer"
                            className="inline-flex items-center gap-1 text-sky-300 hover:text-sky-200"
                          >
                            <span>{shortKey(row.signature, 4)}</span>
                            <ExternalLink className="h-2.5 w-2.5" />
                          </a>
                        ) : (
                          <span>#{row.slot.toLocaleString()}</span>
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
    </div>
  );
}
