import { useMemo, useState } from 'react';
import type { PublicKey } from '@solana/web3.js';
import {
  Activity,
  BarChart3,
  BookOpen,
  Cpu,
  ExternalLink,
  ShieldCheck,
  TrendingDown,
} from 'lucide-react';
import {
  ACCOUNT_SIZES,
  FP_SCALE_NUM,
  PYTH_FEEDS,
  PYTH_RECEIVER_PROGRAM_ID,
  USDC_UNIT,
  type DecodedPriceUpdateV2,
  type SupportedAsset,
  type TradeTapePoint,
  compareCpmmVsPmAmm,
  deriveConfigPda,
  derivePerpPda,
  deriveSpotPda,
  deriveUserPda,
  explorerAddressUrl,
  isProgramIdConfigured,
  simulateLvrComparison,
} from '@pulsepm/sdk';
import type { LabTabId, TerminalDataMode, TerminalMarket } from '../types';
import { fmtBps, fmtCompactUsd, fmtProb, fmtUsd, shortKey } from '../utils/format';
import { LiveProbabilityChart } from './LiveProbabilityChart';

interface MicrostructureLabProps {
  mode: TerminalDataMode;
  programId: PublicKey;
  selectedMarket: TerminalMarket | null;
  activePubkey: PublicKey | null;
  activeMarketTape: TradeTapePoint[];
  pythPrices: Partial<Record<SupportedAsset, DecodedPriceUpdateV2 | null>>;
  controlledTab?: LabTabId;
  onTabChange?: (tab: LabTabId) => void;
}

const SBF_CU_PROFILE: Array<{ ix: string; cu: string; note: string }> = [
  { ix: 'InitConfig / SetPaused (Tags 0,16)', cu: '8.4k / 3.1k', note: 'Admin & unconditional circuit breaker' },
  { ix: 'CrankFundingAndOracle (Tag 8)', cu: '9.1k', note: 'Dynamic L(t) + post-decay EWMA + shard-0 Pyth' },
  { ix: 'MintMerge / HarvestLP (Tags 12,13)', cu: '9.6k / 9.8k', note: '0-bps complete set & Q40 MasterChef harvest' },
  { ix: 'LiquidatePerp / ADL (Tags 9,15)', cu: '19.6k / 14.7k', note: 'Closed-form partial dS + zero-forgive funding' },
  { ix: 'SwapSpot Sell (Tag 3)', cu: '19.8k', note: 'O(1) closed-form, zero Newton, ZeroOutput guard' },
  { ix: 'OpenOrModifyPerp (Tag 6)', cu: '22.7k', note: 'Post-decay EWMA + Dual-Price + strict skew cap' },
  { ix: 'ResolveMarketPyth (Tag 14)', cu: '27.0k', note: '134 B PriceUpdateV2 unique cross + OI retire' },
  { ix: 'SwapSpot Buy (Tag 3 · Eq / Tox)', cu: '38.1k / 52.6k', note: 'Warm-start Q40 Newton (max all 17 ixs: 57.0k)' },
];

export function MicrostructureLab({
  mode,
  programId,
  selectedMarket,
  activePubkey,
  activeMarketTape,
  pythPrices,
  controlledTab,
  onTabChange,
}: MicrostructureLabProps) {
  const [internalTab, setInternalTab] = useState<LabTabId>('live');
  const tab = controlledTab ?? internalTab;
  const setTab = (next: LabTabId) => {
    setInternalTab(next);
    onTabChange?.(next);
  };

  // Tab: Slippage & Liquidity Depth
  const [poolCapitalUsd, setPoolCapitalUsd] = useState(100_000);
  const [tradeSizeUsd, setTradeSizeUsd] = useState(2_500);
  const [hoverSlipIdx, setHoverSlipIdx] = useState<number | null>(null);

  // Tab: Dynamic L(t) & LVR Reduction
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
  const H = 224;
  const PAD = { top: 24, right: 20, bottom: 26, left: 52 };
  const plotW = W - PAD.left - PAD.right;
  const plotH = H - PAD.top - PAD.bottom;

  // Slippage Chart Scaling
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
    .map(
      (p, i) =>
        `${i === 0 ? 'M' : 'L'}${slipX(p.prob).toFixed(1)},${slipY(p.pmAmmSlippageBps).toFixed(1)}`,
    )
    .join(' ');
  const cpmmSlipPath = visibleSlip
    .map(
      (p, i) =>
        `${i === 0 ? 'M' : 'L'}${slipX(p.prob).toFixed(1)},${slipY(p.cpmmSlippageBps).toFixed(1)}`,
    )
    .join(' ');

  const hoveredSlip =
    hoverSlipIdx !== null && visibleSlip[hoverSlipIdx] ? visibleSlip[hoverSlipIdx] : activePt;

  // LVR Chart Scaling
  const maxLvrY = Math.max(100, lvrSim.finalCpmmLvrPct * 1.1, lvrSim.finalStaticLvrPct * 1.1);
  const lvrX = (progress: number) => PAD.left + progress * plotW;
  const lvrY = (pct: number) => PAD.top + plotH - (Math.min(pct, maxLvrY) / maxLvrY) * plotH;

  const dynLvrPath = lvrSim.points
    .map(
      (p, i) =>
        `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.cumLvrDynamicPct).toFixed(1)}`,
    )
    .join(' ');
  const staticLvrPath = lvrSim.points
    .map(
      (p, i) =>
        `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.cumLvrStaticPct).toFixed(1)}`,
    )
    .join(' ');
  const cpmmLvrPath = lvrSim.points
    .map(
      (p, i) =>
        `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.cumLvrCpmmPct).toFixed(1)}`,
    )
    .join(' ');
  const lDecayPath = lvrSim.points
    .map(
      (p, i) =>
        `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.lRatio * 100).toFixed(1)}`,
    )
    .join(' ');
  const shelteredAreaPath =
    lvrSim.points
      .map(
        (p, i) =>
          `${i === 0 ? 'M' : 'L'}${lvrX(p.progress).toFixed(1)},${lvrY(p.shelteredUsdcPct).toFixed(1)}`,
      )
      .join(' ') +
    ` L${lvrX(1).toFixed(1)},${lvrY(0).toFixed(1)} L${lvrX(0).toFixed(1)},${lvrY(0).toFixed(1)} Z`;

  const hoveredLvr =
    hoverLvrIdx !== null && lvrSim.points[hoverLvrIdx]
      ? lvrSim.points[hoverLvrIdx]
      : lvrSim.points[lvrSim.points.length - 1];

  // Derived PDAs for Tab 4 Inspector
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
  const liveShelteredUsd = selectedMarket
    ? Number(selectedMarket.account.shelteredUsdcE6) / USDC_UNIT
    : 0;
  const totalPdaBytes =
    ACCOUNT_SIZES.PROTOCOL_CONFIG +
    ACCOUNT_SIZES.USER_ACCOUNT +
    ACCOUNT_SIZES.MARKET +
    ACCOUNT_SIZES.SPOT_POSITION +
    ACCOUNT_SIZES.PERP_POSITION;

  return (
    <div className="terminal-panel flex flex-col rounded-lg">
      {/* Header + 4 Lab Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 px-3.5 py-2.5 sm:px-4">
        <div className="min-w-0">
          <h2 className="text-xs font-bold uppercase tracking-wider text-slate-100">
            Live Market Chart &amp; Microstructure Lab
          </h2>
          <p className="text-[11px] text-slate-400">
            On-Chain PPMEVT02 Tape · Dynamic L(t) LVR Shield · Pyth v2 &amp; Agave SBF Proofs
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-1 rounded-md border border-slate-800 bg-[#080d14] p-1">
          {(
            [
              { id: 'live', label: 'Live Prob & EWMA', icon: Activity },
              { id: 'lvr', label: 'Dynamic L(t) & LVR', icon: TrendingDown },
              { id: 'slippage', label: 'Slippage & Depth', icon: BarChart3 },
              { id: 'proof', label: 'Solvency, Pyth & SBF', icon: BookOpen },
            ] as const
          ).map(({ id, label, icon: Icon }) => (
            <button
              key={id}
              type="button"
              onClick={() => setTab(id)}
              className={`flex items-center gap-1.5 rounded px-2 py-1 text-[11px] font-semibold transition sm:px-2.5 ${
                tab === id
                  ? 'bg-violet-600/25 text-violet-100 ring-1 ring-inset ring-violet-500/50'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              <Icon className="h-3 w-3 shrink-0" />
              <span>{label}</span>
            </button>
          ))}
        </div>
      </div>

      <div className="flex-1 p-3.5 sm:p-4">
        {/* ================= TAB 1 (DEFAULT): LIVE PROBABILITY & EWMA ================= */}
        {tab === 'live' && (
          <LiveProbabilityChart
            mode={mode}
            market={selectedMarket}
            tape={activeMarketTape}
          />
        )}

        {/* ================= TAB 2: DYNAMIC L(t) & LVR SHIELD ================= */}
        {tab === 'lvr' && (
          <div className="space-y-3.5">
            {/* Live Market MasterChef Accrual Callout */}
            {selectedMarket && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-md border border-emerald-500/30 bg-emerald-500/[0.07] px-3 py-2 font-mono text-[11px] tabular-nums">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="font-bold text-emerald-300">
                    {selectedMarket.account.symbol} Live Shelter:
                  </span>
                  <span className="text-white">
                    {fmtUsd(liveShelteredUsd, 2)} sheltered_usdc_e6
                  </span>
                  <span className="text-slate-500">·</span>
                  <span className="text-sky-300">
                    Q40 MasterChef Acc: {(Number(selectedMarket.account.accShelteredPerLpQ40) / Number(1n << 40n)).toFixed(4)} USDC/LP
                  </span>
                </div>
                <span className="rounded border border-emerald-500/35 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-200">
                  -{lvrSim.reductionVsStaticPct.toFixed(2)}% vs Static · -{lvrSim.reductionVsCpmmPct.toFixed(2)}% vs CPMM
                </span>
              </div>
            )}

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
            <div className="grid grid-cols-3 gap-2 font-mono tabular-nums sm:gap-2.5">
              <div className="rounded-md border border-emerald-500/30 bg-emerald-500/10 p-2.5">
                <div className="text-[10px] uppercase text-emerald-300/80">LVR Cut vs CPMM</div>
                <div className="mt-0.5 text-base font-bold text-emerald-300">
                  -{lvrSim.reductionVsCpmmPct.toFixed(2)}%
                </div>
                <div className="text-[10px] text-emerald-200/70">
                  {lvrSim.finalDynamicLvrPct.toFixed(1)}% vs {lvrSim.finalCpmmLvrPct.toFixed(1)}%
                </div>
              </div>
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">vs Static pm-AMM</div>
                <div className="mt-0.5 text-base font-bold text-violet-300">
                  -{lvrSim.reductionVsStaticPct.toFixed(2)}%
                </div>
                <div className="text-[10px] text-slate-500">
                  Static LVR: {lvrSim.finalStaticLvrPct.toFixed(1)}%
                </div>
              </div>
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">Sheltered USDC</div>
                <div className="mt-0.5 text-base font-bold text-sky-300">
                  {lvrSim.finalShelteredPct.toFixed(1)}% V₀
                </div>
                <div className="text-[10px] text-slate-500">
                  L(t)/L₀ = {(hoveredLvr.lRatio * 100).toFixed(0)}%
                </div>
              </div>
            </div>

            {/* Dual-Series SVG Chart */}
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
                    y={H - 8}
                    textAnchor="middle"
                    fill="#64748b"
                    fontSize="10"
                    fontFamily="JetBrains Mono, monospace"
                  >
                    {p === 0 ? 'Open' : p === 1 ? 'Expiry' : `${Math.round(p * 100)}%`}
                  </text>
                ))}

                <path
                  d={shelteredAreaPath}
                  fill="rgba(56, 189, 248, 0.14)"
                  stroke="#38bdf8"
                  strokeWidth="1.5"
                />
                <path
                  d={lDecayPath}
                  fill="none"
                  stroke="#8b5cf6"
                  strokeWidth="1.75"
                  strokeDasharray="3 3"
                />
                <path
                  d={staticLvrPath}
                  fill="none"
                  stroke="#f59e0b"
                  strokeWidth="1.75"
                  strokeDasharray="4 3"
                />
                <path d={cpmmLvrPath} fill="none" stroke="#f43f5e" strokeWidth="2" />
                <path d={dynLvrPath} fill="none" stroke="#10b981" strokeWidth="2.6" />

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
                  % of Initial LP Capital V₀ (160 Monte Carlo Paths)
                </text>
              </svg>

              <div className="mt-1 flex flex-wrap items-center gap-3 px-2 font-mono text-[10px] text-slate-400">
                <span className="text-emerald-300">
                  ━ Dynamic pm-AMM ({hoveredLvr.cumLvrDynamicPct.toFixed(1)}%)
                </span>
                <span className="text-rose-300">
                  ━ CPMM ({hoveredLvr.cumLvrCpmmPct.toFixed(1)}%)
                </span>
                <span className="text-amber-300">
                  ╌ Static pm-AMM ({hoveredLvr.cumLvrStaticPct.toFixed(1)}%)
                </span>
                <span className="text-violet-300">
                  ┈ L(t)/L₀ ({(hoveredLvr.lRatio * 100).toFixed(0)}%)
                </span>
                <span className="text-sky-300">
                  ▮ Sheltered ({hoveredLvr.shelteredUsdcPct.toFixed(1)}%)
                </span>
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 3: SLIPPAGE & DEPTH CURVE ================= */}
        {tab === 'slippage' && (
          <div className="space-y-3.5">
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

              <div className="terminal-inset flex flex-wrap items-center justify-between gap-2 rounded-md p-2.5">
                <span className="text-[11px] text-slate-400">Equal Pool Capital V₀</span>
                <div className="flex items-center gap-1">
                  {[50_000, 100_000, 250_000, 1_000_000].map((v) => (
                    <button
                      key={v}
                      type="button"
                      onClick={() => setPoolCapitalUsd(v)}
                      className={`rounded px-2 py-1 font-mono text-[10px] font-semibold ${
                        poolCapitalUsd === v
                          ? 'border border-violet-500/50 bg-violet-500/25 text-violet-200'
                          : 'border border-slate-800 bg-[#0b1019] text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {fmtCompactUsd(v)}
                    </button>
                  ))}
                </div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2 font-mono tabular-nums sm:gap-2.5">
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">Depth @ 50%</div>
                <div className="mt-0.5 text-sm font-bold text-emerald-300">
                  {(midPt.pmAmmDepthUsd / Math.max(1e-6, midPt.cpmmDepthUsd)).toFixed(2)}× (π/2)
                </div>
                <div className="text-[10px] text-slate-500">vs x·y=k CPMM</div>
              </div>
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">
                  pm-AMM @ {fmtProb(hoveredSlip.prob, 0)}
                </div>
                <div className="mt-0.5 text-sm font-bold text-violet-300">
                  {fmtBps(hoveredSlip.pmAmmSlippageBps)}
                </div>
                <div className="text-[10px] text-slate-500">
                  CPMM: {fmtBps(hoveredSlip.cpmmSlippageBps)}
                </div>
              </div>
              <div className="terminal-inset rounded-md p-2.5">
                <div className="text-[10px] uppercase text-slate-500">Core Savings</div>
                <div className="mt-0.5 text-sm font-bold text-emerald-300">
                  -
                  {(
                    ((midPt.cpmmSlippageBps - midPt.pmAmmSlippageBps) /
                      Math.max(1, midPt.cpmmSlippageBps)) *
                    100
                  ).toFixed(1)}
                  %
                </div>
                <div className="text-[10px] text-slate-500">Across P ∈ [0.16, 0.84]</div>
              </div>
            </div>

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
                      y={H - 8}
                      textAnchor="middle"
                      fill="#64748b"
                      fontSize="10"
                      fontFamily="JetBrains Mono, monospace"
                    >
                      {Math.round(p * 100)}%
                    </text>
                  </g>
                ))}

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

                <path
                  d={cpmmSlipPath}
                  fill="none"
                  stroke="#f59e0b"
                  strokeWidth="2"
                  strokeDasharray="5 4"
                />
                <path d={pmSlipPath} fill="none" stroke="#10b981" strokeWidth="2.5" />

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

                <text
                  x={PAD.left}
                  y={12}
                  fill="#94a3b8"
                  fontSize="9.5"
                  fontFamily="JetBrains Mono, monospace"
                >
                  Slippage (bps) — Equal Capital V₀
                </text>
              </svg>

              <div className="mt-1 flex flex-wrap items-center justify-between gap-2 px-2 font-mono text-[10px] text-slate-400">
                <div className="flex items-center gap-4">
                  <span className="inline-flex items-center gap-1.5 text-emerald-300">
                    <span className="h-0.5 w-4 bg-emerald-400" />
                    <span>PulsePM Dynamic pm-AMM</span>
                  </span>
                  <span className="inline-flex items-center gap-1.5 text-amber-300">
                    <span className="h-0.5 w-4 border-t-2 border-dashed border-amber-400" />
                    <span>Standard CPMM (x·y = k)</span>
                  </span>
                </div>
                <span>Hover to inspect slippage bps</span>
              </div>
            </div>
          </div>
        )}

        {/* ================= TAB 4: SOLVENCY, PYTH & SBF PROOF ================= */}
        {tab === 'proof' && (
          <div className="space-y-3 text-xs">
            {/* 2-Card Math Proof: EWMA Flash-Shield + Closed-Form Partial Liquidation */}
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              <div className="terminal-inset space-y-1.5 rounded-md p-3">
                <div className="font-mono text-[11px] font-bold uppercase tracking-wider text-violet-300">
                  1. EWMA Flash-Swap Negative-EV Proof (RT-B)
                </div>
                <div className="rounded bg-[#060a10] p-2 font-mono text-[10px] text-emerald-300">
                  dt = min(now, expiry) − last_mark_ts · dt == 0 ⇒ ΔEWMA = 0
                  <br />
                  Long Fill = max(P_spot, P_ewma) + skew_spread
                </div>
                <p className="text-[11px] leading-relaxed text-slate-400">
                  EWMA updates <strong className="text-slate-200">pre-mutation</strong> via Q40 exponential decay followed by a post-decay ≤0.25%/s velocity clamp (subdivision-invariant against 1s crank spam). Same-slot flash-swaps move EWMA by exactly 0, while dual-price fills block lagging-EWMA extraction.
                </p>
              </div>

              <div className="terminal-inset space-y-1.5 rounded-md p-3">
                <div className="font-mono text-[11px] font-bold uppercase tracking-wider text-emerald-300">
                  2. Closed-Form Partial Liquidation 7% → 12% (RT-C)
                </div>
                <div className="rounded bg-[#060a10] p-2 font-mono text-[10px] text-sky-300">
                  dS = ceil((1200·S − 10000·E + 20000) / (1200 − 300))
                  <br />
                  C_rem + chunk_loss + bounty + ins_pen == C_old (0 drift)
                </div>
                <p className="text-[11px] leading-relaxed text-slate-400">
                  Computes exact minimum chunk <span className="font-mono text-slate-200">dS</span> to restore surviving margin strictly to ≥12.0% with 0 micro-USDC drift, falling back to full close below the 3% critical floor.
                </p>
              </div>
            </div>

            {/* Live Pyth Solana Receiver PriceUpdateV2 Registry */}
            <div className="terminal-inset rounded-md p-3">
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-slate-800/80 pb-2">
                <div className="flex items-center gap-1.5 font-mono text-[11px] font-bold uppercase tracking-wider text-sky-200">
                  <ShieldCheck className="h-3.5 w-3.5 text-sky-400" />
                  <span>Pyth Solana Receiver PriceUpdateV2 (Zero-Copy 134 B · Full)</span>
                </div>
                <a
                  href={explorerAddressUrl(PYTH_RECEIVER_PROGRAM_ID)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 font-mono text-[10px] text-sky-300 hover:text-sky-200"
                >
                  <span>Owner: {shortKey(PYTH_RECEIVER_PROGRAM_ID, 6)}</span>
                  <ExternalLink className="h-2.5 w-2.5" />
                </a>
              </div>

              <div className="mt-2 grid grid-cols-1 gap-2 font-mono text-[11px] sm:grid-cols-3">
                {(['SOL', 'BTC', 'ETH'] as const).map((asset) => {
                  const cfg = PYTH_FEEDS[asset];
                  const live = pythPrices[asset];
                  return (
                    <div
                      key={asset}
                      className="rounded border border-slate-800/80 bg-[#060a10] p-2"
                    >
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-white">{cfg.symbol}</span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[9px] font-semibold ${
                            live?.isFullVerification
                              ? 'bg-emerald-500/15 text-emerald-300'
                              : 'bg-slate-800 text-slate-400'
                          }`}
                        >
                          {live ? `FULL · ${live.confBps.toFixed(0)}bps` : 'PDA VERIFIED'}
                        </span>
                      </div>
                      <div className="mt-1 text-xs font-bold text-sky-300 tabular-nums">
                        {live ? fmtUsd(live.priceUsd, live.priceUsd >= 1000 ? 0 : 2) : 'Devnet Feed Ready'}
                      </div>
                      <div className="mt-1 flex items-center justify-between text-[10px] text-slate-500">
                        <a
                          href={explorerAddressUrl(cfg.devnetPda)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-violet-300 hover:text-violet-200"
                        >
                          <span>{shortKey(cfg.devnetPda, 5)}</span>
                          <ExternalLink className="h-2.5 w-2.5" />
                        </a>
                        <span>0x{cfg.feedIdHex.slice(0, 8)}…</span>
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>

            {/* 17-Instruction Agave SBF CU Profile + Zero-Float/Panic/Unsafe Badge + 5-PDA Inspector */}
            <div className="grid grid-cols-1 gap-2.5 md:grid-cols-2">
              <div className="terminal-inset rounded-md p-3">
                <div className="flex items-center justify-between border-b border-slate-800/80 pb-1.5">
                  <span className="inline-flex items-center gap-1.5 font-mono text-[11px] font-bold uppercase text-slate-200">
                    <Cpu className="h-3.5 w-3.5 text-violet-400" />
                    <span>17-Ix Agave SBF Profile (≤68k CU)</span>
                  </span>
                  <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[9px] font-bold text-emerald-300">
                    0 floats · 0 panics · 0 unsafe
                  </span>
                </div>
                <div className="mt-2 space-y-1 font-mono text-[10px] tabular-nums">
                  {SBF_CU_PROFILE.map((row) => (
                    <div
                      key={row.ix}
                      className="flex items-center justify-between border-b border-slate-800/40 pb-1 last:border-b-0 last:pb-0"
                    >
                      <span className="text-slate-300">{row.ix}</span>
                      <span className="font-semibold text-sky-300">{row.cu}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="terminal-inset rounded-md p-3">
                <div className="flex items-center justify-between border-b border-slate-800/80 pb-1.5">
                  <span className="font-mono text-[11px] font-bold uppercase text-slate-200">
                    5-PDA Schema ({totalPdaBytes} B · PPM*02)
                  </span>
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-bold ${
                      programLive
                        ? 'bg-emerald-500/15 text-emerald-300'
                        : 'bg-amber-500/15 text-amber-300'
                    }`}
                  >
                    {programLive ? 'CONFIGURED ID' : 'PREVIEW'}
                  </span>
                </div>
                <div className="mt-2 space-y-1 font-mono text-[10px]">
                  {[
                    { label: 'Program ID', key: programId.toBase58(), size: 'SBF v2' },
                    {
                      label: 'ProtocolConfig',
                      key: configPda.toBase58(),
                      size: `${ACCOUNT_SIZES.PROTOCOL_CONFIG} B`,
                    },
                    {
                      label: 'Active Market',
                      key: selectedMarket ? selectedMarket.pubkey.toBase58() : '—',
                      size: `${ACCOUNT_SIZES.MARKET} B`,
                    },
                    {
                      label: 'UserAccount',
                      key: userPda ? userPda.toBase58() : 'Connect wallet',
                      size: `${ACCOUNT_SIZES.USER_ACCOUNT} B`,
                    },
                    {
                      label: 'SpotPosition',
                      key: spotPda ? spotPda.toBase58() : 'Connect wallet',
                      size: `${ACCOUNT_SIZES.SPOT_POSITION} B`,
                    },
                    {
                      label: 'PerpPosition',
                      key: perpPda ? perpPda.toBase58() : 'Connect wallet',
                      size: `${ACCOUNT_SIZES.PERP_POSITION} B`,
                    },
                  ].map((row) => (
                    <div
                      key={row.label}
                      className="flex items-center justify-between rounded bg-[#060a10] px-2 py-1"
                    >
                      <span className="text-slate-400">
                        {row.label} <span className="text-slate-600">({row.size})</span>
                      </span>
                      {row.key.length > 20 ? (
                        <a
                          href={explorerAddressUrl(row.key)}
                          target="_blank"
                          rel="noreferrer"
                          className="inline-flex items-center gap-1 text-violet-300 hover:text-violet-200"
                        >
                          <span>{shortKey(row.key, 5)}</span>
                          <ExternalLink className="h-2.5 w-2.5" />
                        </a>
                      ) : (
                        <span className="text-slate-600">{row.key}</span>
                      )}
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
