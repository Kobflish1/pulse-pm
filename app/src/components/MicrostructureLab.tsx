import { useMemo, useState } from 'react';
import type { PublicKey } from '@solana/web3.js';
import { BarChart3, BookOpen, ExternalLink, ShieldCheck, TrendingDown } from 'lucide-react';
import {
  FP_SCALE_NUM,
  compareCpmmVsPmAmm,
  deriveConfigPda,
  derivePerpPda,
  deriveSpotPda,
  deriveUserPda,
  explorerAddressUrl,
  isProgramIdConfigured,
  simulateLvrComparison,
} from '@pulsepm/sdk';
import type { TerminalMarket } from '../types';
import { fmtBps, fmtCompactUsd, fmtProb, shortKey } from '../utils/format';

type LabTab = 'slippage' | 'lvr' | 'proof';

interface MicrostructureLabProps {
  programId: PublicKey;
  selectedMarket: TerminalMarket | null;
  activePubkey: PublicKey | null;
}

export function MicrostructureLab({
  programId,
  selectedMarket,
  activePubkey,
}: MicrostructureLabProps) {
  const [tab, setTab] = useState<LabTab>('slippage');

  // Tab A Controls: Slippage & Liquidity Depth
  const [poolCapitalUsd, setPoolCapitalUsd] = useState(100_000);
  const [tradeSizeUsd, setTradeSizeUsd] = useState(2_500);
  const [hoverSlipIdx, setHoverSlipIdx] = useState<number | null>(null);

  // Tab B Controls: Dynamic L(t) & LVR Reduction
  const [volPct, setVolPct] = useState(80);
  const [horizonDays, setHorizonDays] = useState(14);
  const [hoverLvrIdx, setHoverLvrIdx] = useState<number | null>(null);

  const activeProb = selectedMarket
    ? Number(selectedMarket.account.lastProbE9) / FP_SCALE_NUM
    : 0.5;

  const slipCurve = useMemo(
    () => compareCpmmVsPmAmm(poolCapitalUsd, tradeSizeUsd, 49),
    [poolCapitalUsd, tradeSizeUsd],
  );

  const lvrSim = useMemo(
    () =>
      simulateLvrComparison({
        volatility: volPct / 100,
        horizonDays,
        steps: 48,
        paths: 160,
        seed: 20261208,
      }),
    [volPct, horizonDays],
  );

  const midPt = slipCurve[Math.floor(slipCurve.length / 2)];
  const activePt = useMemo(() => {
    let best = slipCurve[0];
    let bestDiff = Infinity;
    for (const pt of slipCurve) {
      const diff = Math.abs(pt.prob - activeProb);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = pt;
      }
    }
    return best;
  }, [slipCurve, activeProb]);

  // SVG Layout Constants
  const W = 680;
  const H = 228;
  const PAD = { top: 24, right: 20, bottom: 28, left: 52 };
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;

  // Slippage Chart Scaling (focus on [0.10, 0.90] readable core, capped nicely for clean visual comparison)
  const visibleSlip = useMemo(
    () => slipCurve.filter((pt) => pt.prob >= 0.08 && pt.prob <= 0.92),
    [slipCurve],
  );
  const maxSlip = useMemo(() => {
    const rawMax = Math.max(
      ...visibleSlip.map((p) => Math.max(p.pmAmmSlippageBps, p.cpmmSlippageBps)),
      50,
    );
    return Math.min(rawMax * 1.08, Math.max(250, midPt.cpmmSlippageBps * 5));
  }, [visibleSlip, midPt]);

  const slipX = (prob: number) => PAD.left + ((prob - 0.08) / 0.84) * plotW;
  const slipY = (bps: number) =>
    PAD.top + plotH - (Math.min(bps, maxSlip) / Math.max(1, maxSlip)) * plotH;

  const pmSlipPath = visibleSlip
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${slipX(p.prob).toFixed(1)},${slipY(p.pmAmmSlippageBps).toFixed(1)}`)
    .join(' ');
  const cpmmSlipPath = visibleSlip
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${slipX(p.prob).toFixed(1)},${slipY(p.cpmmSlippageBps).toFixed(1)}`)
    .join(' ');

  const hoveredSlip =
    hoverSlipIdx !== null && visibleSlip[hoverSlipIdx] ? visibleSlip[hoverSlipIdx] : activePt;

  // LVR Chart Scaling
  const maxLvrY = Math.max(
    100,
    lvrSim.finalCpmmLvrPct * 1.1,
    lvrSim.finalStaticLvrPct * 1.1,
  );
  const lvrX = (progress: number) => PAD.left + progress * plotW;
  const lvrY = (pct: number) => PAD.top + plotH - (Math.min(pct, maxLvrY) / maxLvrY) * plotH;

  const dynLvrPath = lvrSim.points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.cumLvrDynamicPct).toFixed(1)}`)
    .join(' ');
  const staticLvrPath = lvrSim.points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.cumLvrStaticPct).toFixed(1)}`)
    .join(' ');
  const cpmmLvrPath = lvrSim.points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.cumLvrCpmmPct).toFixed(1)}`)
    .join(' ');
  const lDecayPath = lvrSim.points
    .map((p, i) => `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.lRatio * 100).toFixed(1)}`)
    .join(' ');
  const shelteredAreaPath =
    lvrSim.points
      .map((p, i) => `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.shelteredUsdcPct).toFixed(1)}`)
      .join(' ') +
    ` L${lvrX(1).toFixed(1)},${lvrY(0).toFixed(1)} L${lvrX(0).toFixed(1)},${lvrY(0).toFixed(1)} Z`;

  const hoveredLvr =
    hoverLvrIdx !== null && lvrSim.points[hoverLvrIdx]
      ? lvrSim.points[hoverLvrIdx]
      : lvrSim.points[lvrSim.points.length - 1];

  // Derived PDAs for Tab C Inspector
  const [configPda] = useMemo(() => deriveConfigPda(programId), [programId]);
  const userPda = useMemo(
    () => (activePubkey ? deriveUserPda(activePubkey, programId)[0] : null),
    [activePubkey, programId],
  );
  const spotPda = useMemo(
    () =>
      activePubkey && selectedMarket
        ? deriveSpotPda(selectedMarket.pubkey, activePubkey, programId)[0]
        : null,
    [activePubkey, selectedMarket, programId],
  );
  const perpPda = useMemo(
    () =>
      activePubkey && selectedMarket
        ? derivePerpPda(selectedMarket.pubkey, activePubkey, programId)[0]
        : null,
    [activePubkey, selectedMarket, programId],
  );

  const programLive = isProgramIdConfigured(programId);

  return (
    <div className="terminal-panel flex flex-col rounded-lg">
      {/* Header + 3 Lab Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-4 py-2.5">
        <div>
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-200">
            pm-AMM vs CPMM Microstructure &amp; LVR Lab
          </h2>
          <p className="text-[11px] text-slate-500">
            Paradigm Gaussian Invariant &amp; Dynamic L(t) Expiry-LVR Attenuation
          </p>
        </div>
        <div className="flex items-center gap-1 rounded-md border border-slate-800 bg-[#080d14] p-1">
          {(
            [
              { id: 'slippage', label: 'Slippage Curve', icon: BarChart3 },
              { id: 'lvr', label: 'Dynamic L(t) & LVR', icon: TrendingDown },
              { id: 'proof', label: 'Solana & Math Proof', icon: BookOpen },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`flex items-center gap-1.5 rounded px-2.5 py-1 text-[11px] font-semibold transition ${
                tab === id
                  ? 'bg-violet-600/25 text-violet-200 ring-1 ring-inset ring-violet-500/45'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="h-3 w-3" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 p-4">
        {/* ================= TAB A: SLIPPAGE & LIQUIDITY DEPTH CURVE ================= */}
        {tab === 'slippage' && (
          <div className="space-y-3.5">
            {/* Interactive Controls */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="terminal-inset rounded-md p-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-400">Buy YES Order Size</span>
                  <span className="font-mono font-bold text-white tabular-nums">
                    {fmtCompactUsd(tradeSizeUsd)}
                  </span>
                </div>
                <input
                  type="range"
                  min={250}
                  max={25000}
                  step={250}
                  value={tradeSizeUsd}
                  onChange={(e) => setTradeSizeUsd(Number(e.target.value))}
                  className="quant-slider mt-2 w-full"
                />
              </div>

              <div className="terminal-inset flex items-center justify-between rounded-md p-2.5">
                <span className="text-[11px] text-slate-400">Equal Pool Capital V₀</span>
                <div className="flex items-center gap-1">
                  {[50_000, 100_000, 250_000, 1_000_000].map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setPoolCapitalUsd(v)}
                      className={`rounded px-2 py-1 font-mono text-[10px] font-semibold ${
                        poolCapitalUsd === v
                          ? 'bg-violet-500/25 text-violet-200 border border-violet-500/50'
                          : 'bg-[#0b1019] text-slate-400 border border-slate-800 hover:text-slate-200'
                      }`}
                    >
                      {fmtCompactUsd(v)}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            {/* KPI Callouts */}
            <div className="grid grid-cols-3 gap-2.5 font-mono tabular-nums">
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">Depth Advantage @ 50%</div>
                <div className="mt-0.5 text-sm font-bold text-emerald-300">
                  {(midPt.pmAmmDepthUsd / Math.max(1e-6, midPt.cpmmDepthUsd)).toFixed(2)}× (π/2)
                </div>
                <div className="text-[10px] text-slate-500">Same LP capital V₀</div>
              </div>
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">
                  pm-AMM Slip @ {fmtProb(hoveredSlip.prob, 0)}
                </div>
                <div className="mt-0.5 text-sm font-bold text-violet-300">
                  {fmtBps(hoveredSlip.pmAmmSlippageBps)}
                </div>
                <div className="text-[10px] text-slate-500">
                  vs CPMM {fmtBps(hoveredSlip.cpmmSlippageBps)}
                </div>
              </div>
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">Core Slippage Savings</div>
                <div className="mt-0.5 text-sm font-bold text-emerald-300">
                  -{(((midPt.cpmmSlippageBps - midPt.pmAmmSlippageBps) / Math.max(1, midPt.cpmmSlippageBps)) * 100).toFixed(1)}%
                </div>
                <div className="text-[10px] text-slate-500">Across P ∈ [0.16, 0.84]</div>
              </div>
            </div>

            {/* Crisp Interactive SVG Slippage Chart */}
            <div className="terminal-inset relative rounded-md p-2">
              <svg
                viewBox={`0 0 ${W} ${H}`}
                className="h-auto w-full select-none"
                onMouseLeave={() => setHoverSlipIdx(null)}
                onMouseMove={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const relX = ((e.clientX - rect.left) / rect.width) * W;
                  const frac = Math.min(1, Math.max(0, (relX - PAD.left) / plotW));
                  setHoverSlipIdx(Math.round(frac * (visibleSlip.length - 1)));
                }}
              >
                {/* Horizontal gridlines */}
                {[0, 0.25, 0.5, 0.75, 1].map((f) => {
                  const y = PAD.top + plotH * (1 - f);
                  const val = maxSlip * f;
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
                        {Math.round(val)}
                      </text>
                    </g>
                  );
                })}

                {/* X-axis probability labels */}
                {[0.1, 0.25, 0.5, 0.75, 0.9].map((p) => (
                  <g key={p}>
                    <line
                      x1={slipX(p)}
                      x2={slipX(p)}
                      y1={PAD.top}
                      y2={PAD.top + plotH}
                      stroke="rgba(148,163,184,0.07)"
                    />
                    <text
                      x={slipX(p)}
                      y={H - 10}
                      textAnchor="middle"
                      fill="#64748b"
                      fontSize="10"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {Math.round(p * 100)}%
                    </text>
                  </g>
                ))}

                {/* Active Market Vertical Marker */}
                {activeProb >= 0.08 && activeProb <= 0.92 && (
                  <g>
                    <line
                      x1={slipX(activeProb)}
                      x2={slipX(activeProb)}
                      y1={PAD.top}
                      y2={PAD.top + plotH}
                      stroke="rgba(139,92,246,0.55)"
                      strokeDasharray="4 3"
                    />
                    <text
                      x={slipX(activeProb) + 4}
                      y={PAD.top + 11}
                      fill="#c4b5fd"
                      fontSize="9"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      Market P={fmtProb(activeProb, 0)}
                    </text>
                  </g>
                )}

                {/* CPMM Curve (amber dashed) */}
                <path
                  d={cpmmSlipPath}
                  fill="none"
                  stroke="#f59e0b"
                  strokeWidth="2"
                  strokeDasharray="5 4"
                />

                {/* PulsePM pm-AMM Curve (emerald solid) */}
                <path d={pmSlipPath} fill="none" stroke="#10b981" strokeWidth="2.5" />

                {/* Hover Crosshair & Dots */}
                {hoveredSlip && hoveredSlip.prob >= 0.08 && hoveredSlip.prob <= 0.92 && (
                  <g>
                    <line
                      x1={slipX(hoveredSlip.prob)}
                      x2={slipX(hoveredSlip.prob)}
                      y1={PAD.top}
                      y2={PAD.top + plotH}
                      stroke="rgba(226,232,240,0.35)"
                    />
                    <circle
                      cx={slipX(hoveredSlip.prob)}
                      cy={slipY(hoveredSlip.cpmmSlippageBps)}
                      r="4"
                      fill="#f59e0b"
                      stroke="#070b11"
                      strokeWidth="1.5"
                    />
                    <circle
                      cx={slipX(hoveredSlip.prob)}
                      cy={slipY(hoveredSlip.pmAmmSlippageBps)}
                      r="4.5"
                      fill="#10b981"
                      stroke="#070b11"
                      strokeWidth="1.5"
                    />
                  </g>
                )}

                {/* Y-axis unit label */}
                <text
                  x={PAD.left}
                  y={12}
                  fill="#94a3b8"
                  fontSize="9.5"
                  fontFamily="JetBrains Mono, monospace"
                >
                  Slippage (bps)
                </text>
              </svg>

              <div className="mt-1 flex flex-wrap items-center justify-between px-2 font-mono text-[10px] text-slate-400">
                <div className="flex items-center gap-4">
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-0.5 w-4 bg-emerald-400" />
                    <span className="text-emerald-300">PulsePM Dynamic pm-AMM</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <span className="h-0.5 w-4 border-t-2 border-dashed border-amber-400" />
                    <span className="text-amber-300">Standard CPMM (x·y = k)</span>
                  </span>
                </div>
                <span>Hover chart to inspect exact slippage bps across P ∈ [8%, 92%]</span>
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB B: DYNAMIC L(t) & LVR REDUCTION ================= */}
        {tab === 'lvr' && (
          <div className="space-y-3.5">
            {/* Interactive Volatility & Horizon Sliders */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <div className="terminal-inset rounded-md p-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-400">Underlying Realized Volatility σ</span>
                  <span className="font-mono font-bold text-violet-300 tabular-nums">{volPct}%</span>
                </div>
                <input
                  type="range"
                  min={30}
                  max={150}
                  step={5}
                  value={volPct}
                  onChange={(e) => setVolPct(Number(e.target.value))}
                  className="quant-slider mt-2 w-full"
                />
              </div>

              <div className="terminal-inset rounded-md p-2.5">
                <div className="flex items-center justify-between text-[11px]">
                  <span className="text-slate-400">Market Horizon to Expiry T</span>
                  <span className="font-mono font-bold text-white tabular-nums">
                    {horizonDays} days
                  </span>
                </div>
                <input
                  type="range"
                  min={3}
                  max={60}
                  step={1}
                  value={horizonDays}
                  onChange={(e) => setHorizonDays(Number(e.target.value))}
                  className="quant-slider mt-2 w-full"
                />
              </div>
            </div>

            {/* LVR Savings KPIs */}
            <div className="grid grid-cols-3 gap-2.5 font-mono tabular-nums">
              <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5">
                <div className="text-[10px] uppercase text-emerald-300/80">LVR Cut vs CPMM</div>
                <div className="mt-0.5 text-base font-bold text-emerald-300">
                  -{lvrSim.reductionVsCpmmPct.toFixed(1)}%
                </div>
                <div className="text-[10px] text-emerald-200/70">
                  {lvrSim.finalDynamicLvrPct.toFixed(1)}% vs {lvrSim.finalCpmmLvrPct.toFixed(1)}%
                </div>
              </div>
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">LVR Cut vs Static pm-AMM</div>
                <div className="mt-0.5 text-base font-bold text-violet-300">
                  -{lvrSim.reductionVsStaticPct.toFixed(1)}%
                </div>
                <div className="text-[10px] text-slate-500">
                  Static LVR: {lvrSim.finalStaticLvrPct.toFixed(1)}%
                </div>
              </div>
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">Auto-Sheltered USDC</div>
                <div className="mt-0.5 text-base font-bold text-sky-300">
                  {lvrSim.finalShelteredPct.toFixed(1)}% V₀
                </div>
                <div className="text-[10px] text-slate-500">
                  L(t)/L₀ = {(hoveredLvr.lRatio * 100).toFixed(0)}% @ t/T={(hoveredLvr.progress * 100).toFixed(0)}%
                </div>
              </div>
            </div>

            {/* Dual-Series SVG Chart: Cumulative LVR + L(t) Decay + Sheltered Area */}
            <div className="terminal-inset rounded-md p-2">
              <svg
                viewBox={`0 0 ${W} ${H}`}
                className="h-auto w-full select-none"
                onMouseLeave={() => setHoverLvrIdx(null)}
                onMouseMove={(e) => {
                  const rect = e.currentTarget.getBoundingClientRect();
                  const relX = ((e.clientX - rect.left) / rect.width) * W;
                  const frac = Math.min(1, Math.max(0, (relX - PAD.left) / plotW));
                  setHoverLvrIdx(Math.round(frac * (lvrSim.points.length - 1)));
                }}
              >
                {[0, 0.25, 0.5, 0.75, 1].map((f) => {
                  const y = PAD.top + plotH * (1 - f);
                  const val = maxLvrY * f;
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
                        {Math.round(val)}%
                      </text>
                    </g>
                  );
                })}

                {[0, 0.25, 0.5, 0.75, 1].map((p) => (
                  <text
                    key={p}
                    x={lvrX(p)}
                    y={H - 10}
                    textAnchor="middle"
                    fill="#64748b"
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {p === 0 ? 'Open' : p === 1 ? 'Expiry' : `${Math.round(p * 100)}%`}
                  </text>
                ))}

                {/* Shaded Sheltered USDC Reserve Area */}
                <path d={shelteredAreaPath} fill="rgba(56, 189, 248, 0.14)" stroke="#38bdf8" strokeWidth="1.5" />

                {/* Dynamic L(t)/L_0 Schedule */}
                <path d={lDecayPath} fill="none" stroke="#8b5cf6" strokeWidth="1.75" strokeDasharray="3 3" />

                {/* Static pm-AMM LVR */}
                <path d={staticLvrPath} fill="none" stroke="#f59e0b" strokeWidth="1.75" strokeDasharray="4 3" />

                {/* CPMM LVR */}
                <path d={cpmmLvrPath} fill="none" stroke="#f43f5e" strokeWidth="2" />

                {/* PulsePM Dynamic pm-AMM LVR */}
                <path d={dynLvrPath} fill="none" stroke="#10b981" strokeWidth="2.6" />

                {/* Hover Crosshair */}
                {hoveredLvr && (
                  <g>
                    <line
                      x1={lvrX(hoveredLvr.progress)}
                      x2={lvrX(hoveredLvr.progress)}
                      y1={PAD.top}
                      y2={PAD.top + plotH}
                      stroke="rgba(226,232,240,0.35)"
                    />
                    <circle
                      cx={lvrX(hoveredLvr.progress)}
                      cy={lvrY(hoveredLvr.cumLvrDynamicPct)}
                      r="4.5"
                      fill="#10b981"
                      stroke="#070b11"
                      strokeWidth="1.5"
                    />
                    <circle
                      cx={lvrX(hoveredLvr.progress)}
                      cy={lvrY(hoveredLvr.cumLvrCpmmPct)}
                      r="4"
                      fill="#f43f5e"
                      stroke="#070b11"
                      strokeWidth="1.5"
                    />
                  </g>
                )}

                <text
                  x={PAD.left}
                  y={12}
                  fill="#94a3b8"
                  fontSize="9.5"
                  fontFamily="JetBrains Mono, monospace"
                >
                  % of Initial V₀
                </text>
              </svg>

              <div className="mt-1 flex flex-wrap items-center justify-between gap-2 px-2 font-mono text-[10px] text-slate-400">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="text-emerald-300">━ Dynamic pm-AMM LVR ({hoveredLvr.cumLvrDynamicPct.toFixed(1)}%)</span>
                  <span className="text-rose-300">━ CPMM LVR ({hoveredLvr.cumLvrCpmmPct.toFixed(1)}%)</span>
                  <span className="text-amber-300">╌ Static pm-AMM ({hoveredLvr.cumLvrStaticPct.toFixed(1)}%)</span>
                  <span className="text-violet-300">┈ L(t)/L₀ ({(hoveredLvr.lRatio * 100).toFixed(0)}%)</span>
                  <span className="text-sky-300">▮ Sheltered USDC ({hoveredLvr.shelteredUsdcPct.toFixed(1)}%)</span>
                </div>
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB C: SOLANA ARCHITECTURE & MATH PROOF ================= */}
        {tab === 'proof' && (
          <div className="space-y-3 text-xs">
            <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
              <div className="terminal-inset space-y-2 rounded-md p-3">
                <div className="font-mono text-[11px] font-bold uppercase tracking-wider text-violet-300">
                  1. Paradigm Dynamic pm-AMM Invariant (i128 Fixed-Point)
                </div>
                <div className="rounded bg-[#060a10] p-2.5 font-mono text-[11px] text-emerald-300">
                  f(x, y; L) = (y − x)·Φ((y−x)/L) + L·φ((y−x)/L) − y = 0
                </div>
                <p className="text-[11px] leading-relaxed text-slate-400">
                  With z = (y − x)/L, implied probability is P_YES = Φ(z) and pool value V(P) = L·φ(z). Dynamic scaling L(t) = L₀·√(τ/T) shrinks (x, y) proportionally at constant z (exact zero price impact), banking min(Δx, Δy) into risk-free <span className="font-mono text-slate-200">sheltered_usdc_e6</span>.
                </p>
              </div>

              <div className="terminal-inset space-y-2 rounded-md p-3">
                <div className="font-mono text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                  2. O(1) Closed-Form Sell Proof (34.6k CU Measured on Agave SBF)
                </div>
                <div className="rounded bg-[#060a10] p-2.5 font-mono text-[11px] text-sky-300">
                  z_new = ((y − x) − Δ_YES) / L &nbsp;⇒&nbsp; USDC_out = y − L·(φ(z_new) + z_new·Φ(z_new))
                </div>
                <p className="text-[11px] leading-relaxed text-slate-400">
                  Because selling Δ_YES returns Δ_YES to x while withdrawing complete sets equally from both x and y, the difference (y_new − x_new) is independent of USDC_out — eliminating Newton-Raphson iterations completely on sells (34,572 CU vs 59,892 CU on Q40 Newton buys).
                </p>
              </div>
            </div>

            <div className="terminal-inset rounded-md p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                <div className="flex items-center gap-1.5 font-mono text-[11px] font-bold uppercase tracking-wider text-slate-200">
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                  <span>Solana Devnet Program &amp; Deterministic PDA Inspector</span>
                </div>
                <span
                  className={`rounded px-2 py-0.5 font-mono text-[10px] ${
                    programLive
                      ? 'bg-emerald-500/15 text-emerald-300'
                      : 'bg-amber-500/15 text-amber-300'
                  }`}
                >
                  {programLive ? 'DEPLOYED DEVNET ID' : 'SIMULATION PREVIEW (1-Cmd Devnet Deploy Ready)'}
                </span>
              </div>

              <div className="mt-2.5 grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-2">
                {[
                  { label: 'Program ID', key: programId.toBase58() },
                  { label: 'ProtocolConfig PDA', key: configPda.toBase58() },
                  {
                    label: 'Active Market PDA',
                    key: selectedMarket ? selectedMarket.pubkey.toBase58() : '—',
                  },
                  { label: 'UserAccount PDA', key: userPda ? userPda.toBase58() : 'Connect wallet' },
                  { label: 'SpotPosition PDA', key: spotPda ? spotPda.toBase58() : 'Connect wallet' },
                  { label: 'PerpPosition PDA', key: perpPda ? perpPda.toBase58() : 'Connect wallet' },
                ].map((row) => (
                  <div
                    key={row.label}
                    className="flex items-center justify-between rounded border border-slate-800/80 bg-[#060a10] px-2.5 py-1.5"
                  >
                    <span className="text-slate-500">{row.label}</span>
                    {row.key.length > 20 ? (
                      <a
                        href={explorerAddressUrl(row.key)}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 text-violet-300 hover:text-violet-200"
                      >
                        <span>{shortKey(row.key, 6)}</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    ) : (
                      <span className="text-slate-600">{row.key}</span>
                    )}
                  </div>
                ))}
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
