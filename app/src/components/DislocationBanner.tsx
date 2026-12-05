import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Compass,
  Radio,
  Shield,
  Sparkles,
  TrendingDown,
  TrendingUp,
  Zap,
} from 'lucide-react';
import {
  FP_SCALE_NUM,
  MarketStatus,
  USDC_UNIT,
  computeDynamicLiquidity,
} from '@pulsepm/sdk';
import type { TerminalMarket } from '../types';
import {
  fmtBps,
  fmtCompactUsd,
  fmtCountdown,
  fmtProb,
  fmtSignedPct,
  fmtUsd,
} from '../utils/format';

interface DislocationBannerProps {
  markets: TerminalMarket[];
  selectedMarket: TerminalMarket | null;
  onSelectMarket: (marketId: string) => void;
  feedsUpdatedAt: number;
  feedsLoading: boolean;
  referenceNotionalUsd: number;
  onPrefillEdge: (market: TerminalMarket) => void;
  onOpenDeltaHedge: () => void;
}

export function DislocationBanner({
  markets,
  selectedMarket,
  onSelectMarket,
  feedsUpdatedAt,
  feedsLoading,
  referenceNotionalUsd,
  onPrefillEdge,
  onOpenDeltaHedge,
}: DislocationBannerProps) {
  const nowSec = Math.floor(Date.now() / 1_000);

  if (!selectedMarket) {
    return (
      <div className="terminal-panel rounded-lg p-6 text-center text-sm text-slate-400">
        Loading live Jupiter Perps, Binance Perps, Devnet Pyth, and PulsePM v2 markets…
      </div>
    );
  }

  const m = selectedMarket.account;
  const d = selectedMarket.dislocation;
  const feed = selectedMarket.feed;
  const ammProb = Number(m.lastProbE9) / FP_SCALE_NUM;
  const strikeUsd = Number(m.strikePriceE6) / USDC_UNIT;
  const l0Usd = Number(m.l0E6) / USDC_UNIT;
  const lActiveUsd = Number(m.lActiveE6) / USDC_UNIT;
  const shelteredUsd = Number(m.shelteredUsdcE6) / USDC_UNIT;
  const dyn = computeDynamicLiquidity(
    l0Usd,
    Number(m.openTs),
    Number(m.expiryTs),
    nowSec,
    Number(m.minTauSecs),
  );

  const signalStyles =
    d.signal === 'BUY YES'
      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
      : d.signal === 'BUY NO'
        ? 'border-rose-500/40 bg-rose-500/10 text-rose-300'
        : 'border-slate-700 bg-slate-800/60 text-slate-300';

  const hedgeStyles =
    d.jupPerpHedgeSide === 'SHORT PERP'
      ? 'text-rose-300'
      : d.jupPerpHedgeSide === 'LONG PERP'
        ? 'text-emerald-300'
        : 'text-slate-400';

  const ageSec =
    feedsUpdatedAt > 0 ? Math.max(0, Math.floor((Date.now() - feedsUpdatedAt) / 1000)) : null;

  return (
    <section className="space-y-3">
      {/* Row 1: 4-Market Selector Strip (incl. Market #3 Pyth Proof) */}
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 xl:grid-cols-4">
        {markets.map((mkt) => {
          const isSelected = mkt.account.marketId === m.marketId;
          const pAmm = Number(mkt.account.lastProbE9) / FP_SCALE_NUM;
          const edge = mkt.dislocation.basisEdgeBps;

          let badgeEl;
          if (mkt.isResolved) {
            const yesWon = mkt.account.status === MarketStatus.ResolvedYes;
            badgeEl = (
              <span className="inline-flex items-center gap-1 rounded border border-emerald-400/50 bg-emerald-500/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-emerald-200">
                <CheckCircle2 className="h-2.5 w-2.5" />
                <span>PYTH SETTLED · {yesWon ? 'YES' : 'NO'}</span>
              </span>
            );
          } else if (mkt.isExpired && mkt.isPythBacked) {
            badgeEl = (
              <span className="inline-flex items-center gap-1 rounded border border-sky-400/50 bg-sky-500/15 px-1.5 py-0.5 font-mono text-[10px] font-bold text-sky-200">
                <Sparkles className="h-2.5 w-2.5" />
                <span>PYTH SETTLE READY</span>
              </span>
            );
          } else {
            const badgeCls =
              mkt.dislocation.signal === 'BUY YES'
                ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
                : mkt.dislocation.signal === 'BUY NO'
                  ? 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                  : 'bg-slate-800 text-slate-400 border-slate-700';
            badgeEl = (
              <span
                className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${badgeCls}`}
              >
                {fmtBps(edge, true)} · {mkt.dislocation.signal}
              </span>
            );
          }

          return (
            <button
              key={mkt.account.marketId.toString()}
              type="button"
              onClick={() => onSelectMarket(mkt.account.marketId.toString())}
              className={`group flex flex-col justify-between rounded-lg border px-3 py-2 text-left transition ${
                isSelected
                  ? 'border-violet-500/65 bg-[#111928] shadow-[0_0_0_1px_rgba(139,92,246,0.28)]'
                  : 'border-slate-800/90 bg-[#0b1019] hover:border-slate-700 hover:bg-[#0f1623]'
              }`}
            >
              <div className="flex flex-wrap items-center justify-between gap-1.5">
                <div className="flex items-center gap-1.5">
                  <span className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                    #{mkt.account.marketId.toString()} {mkt.asset}
                  </span>
                  <span className="truncate font-mono text-[11px] font-semibold text-slate-200">
                    {mkt.account.symbol}
                  </span>
                </div>
                {badgeEl}
              </div>

              <div className="mt-2 flex items-end justify-between font-mono tabular-nums">
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    pm-AMM YES
                  </div>
                  <div className="text-base font-bold text-white">{fmtProb(pAmm, 2)}</div>
                </div>
                <div className="text-center">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    EWMA Mark
                  </div>
                  <div className="text-xs font-semibold text-violet-300">
                    {fmtProb(Number(mkt.account.ewmaMarkProbE9) / FP_SCALE_NUM, 2)}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    Spot / Pyth
                  </div>
                  <div className="text-xs font-semibold text-slate-200">
                    {fmtUsd(mkt.dislocation.spot, mkt.dislocation.spot >= 1000 ? 0 : 2)}
                  </div>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {/* Row 2: Active Market Telemetry + Actionable Pre-Fill & Δ-Hedge Composer CTA */}
      <div className="terminal-panel rounded-lg p-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-3">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-sm font-semibold tracking-tight text-white sm:text-base">
                {m.question}
              </h1>
              <span className="rounded border border-slate-700 bg-slate-800/80 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                Strike {fmtUsd(strikeUsd, strikeUsd >= 1000 ? 0 : 2)}
              </span>
              <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-[#080d14] px-2 py-0.5 font-mono text-[11px] text-slate-400">
                <Clock className="h-3 w-3 text-violet-400" />
                <span>
                  {selectedMarket.isResolved
                    ? 'Settled via Pyth'
                    : selectedMarket.isExpired
                      ? 'Expired (Awaiting Pyth)'
                      : `${fmtCountdown(Number(m.expiryTs), nowSec)} left`}
                </span>
              </span>
            </div>

            <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1">
                <Radio
                  className={`h-3 w-3 ${feedsLoading ? 'animate-spin text-amber-400' : 'text-emerald-400'}`}
                />
                <span>Live Telemetry:</span>
              </span>
              {(['jupiter', 'binance', 'coinbase'] as const).map((src) => {
                const online = feed?.sourcesOnline.includes(src) ?? false;
                return (
                  <span
                    key={src}
                    className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase ${
                      online
                        ? 'border-emerald-500/25 bg-emerald-500/10 text-emerald-300'
                        : 'border-slate-800 bg-slate-800/60 text-slate-500'
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${online ? 'bg-emerald-400' : 'bg-slate-600'}`}
                    />
                    {src === 'jupiter' ? 'Jupiter Perps' : src === 'binance' ? 'Binance' : 'Coinbase'}
                  </span>
                );
              })}
              <span
                className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[10px] uppercase ${
                  selectedMarket.pythPrice?.isFullVerification
                    ? 'border-sky-500/35 bg-sky-500/10 text-sky-300'
                    : 'border-slate-800 bg-slate-800/60 text-slate-400'
                }`}
              >
                <span
                  className={`h-1.5 w-1.5 rounded-full ${
                    selectedMarket.pythPrice?.isFullVerification ? 'bg-sky-400' : 'bg-slate-500'
                  }`}
                />
                Pyth v2 {selectedMarket.pythPrice ? 'Full' : 'Devnet'}
              </span>
              {ageSec !== null && (
                <span className="font-mono text-[10px] text-slate-500">synced {ageSec}s ago</span>
              )}
            </div>
          </div>

          {/* Actionable Dislocation Buttons */}
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={selectedMarket.isExpired || selectedMarket.isResolved}
              onClick={() => onPrefillEdge(selectedMarket)}
              className="inline-flex items-center gap-1.5 rounded-md border border-emerald-500/45 bg-emerald-500/15 px-3 py-1.5 text-xs font-bold text-emerald-200 transition hover:bg-emerald-500/25 disabled:opacity-45"
            >
              <Zap className="h-3.5 w-3.5 text-emerald-300" />
              <span>Pre-Fill PulsePM Edge</span>
            </button>
            <button
              type="button"
              onClick={onOpenDeltaHedge}
              className="inline-flex items-center gap-1.5 rounded-md border border-violet-500/50 bg-violet-600/20 px-3 py-1.5 text-xs font-bold text-violet-100 transition hover:bg-violet-600/35"
            >
              <Compass className="h-3.5 w-3.5 text-violet-300" />
              <span>Δ-Hedge Composer</span>
            </button>
          </div>
        </div>

        {/* 6 Institutional Quant Telemetry Cells */}
        <div className="mt-3 grid grid-cols-2 gap-2 lg:grid-cols-6">
          {/* 1. Mainnet Jupiter Perps Spot */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500">
              <span>Jupiter Spot</span>
              {feed && (
                <span
                  className={`inline-flex items-center font-mono ${
                    feed.priceChange24hPct >= 0 ? 'text-emerald-400' : 'text-rose-400'
                  }`}
                >
                  {feed.priceChange24hPct >= 0 ? (
                    <TrendingUp className="mr-0.5 h-3 w-3" />
                  ) : (
                    <TrendingDown className="mr-0.5 h-3 w-3" />
                  )}
                  {feed.priceChange24hPct >= 0 ? '+' : ''}
                  {feed.priceChange24hPct.toFixed(2)}%
                </span>
              )}
            </div>
            <div className="mt-1 font-mono text-sm font-bold tabular-nums text-white sm:text-base">
              {fmtUsd(d.spot, 2)}
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400 tabular-nums">
              {selectedMarket.pythPrice
                ? `Pyth: ${fmtUsd(selectedMarket.pythPrice.priceUsd, 2)}`
                : `CB: ${feed?.coinbaseSpot ? fmtUsd(feed.coinbaseSpot, 2) : '—'}`}
            </div>
          </div>

          {/* 2. Perp Funding APR & Realized Volatility */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Funding APR &amp; <span className="normal-case">σ</span>
            </div>
            <div className="mt-1 flex items-baseline gap-1.5 font-mono tabular-nums">
              <span
                className={`text-sm font-bold sm:text-base ${
                  d.fundingApr >= 0 ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                {fmtSignedPct(d.fundingApr, 2)}
              </span>
              <span className="text-[10px] text-slate-400">APR</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400 tabular-nums">
              σ: {(d.volatility * 100).toFixed(1)}% · Vol {fmtCompactUsd(Number(m.cumulativeVolumeE6) / USDC_UNIT)}
            </div>
          </div>

          {/* 3. Black-Scholes Digital Fair Prob vs On-Chain pm-AMM */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              BS <span className="normal-case">Φ(d₂)</span> vs pm-AMM
            </div>
            <div className="mt-1 flex items-baseline gap-1.5 font-mono tabular-nums">
              <span className="text-sm font-bold text-violet-300 sm:text-base">
                {fmtProb(d.fairProb, 2)}
              </span>
              <span className="text-[10px] text-slate-500">vs</span>
              <span className="text-xs font-semibold text-white">{fmtProb(ammProb, 2)}</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400 tabular-nums">
              Γ_BS {(d.digitalGammaPerDollar * d.spot * d.spot).toFixed(2)} · d₂ {d.d2 >= 0 ? '+' : ''}
              {d.d2.toFixed(2)}
            </div>
          </div>

          {/* 4. Fee- & Gamma-Adjusted Dislocation Edge */}
          <div className={`rounded-md border p-2.5 ${signalStyles}`}>
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider opacity-85">
              <span>Net Edge (After Γ)</span>
              <ArrowUpRight className="h-3 w-3" />
            </div>
            <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
              <span className="text-sm font-bold sm:text-base">
                {fmtBps(d.netEdgeAfterFeesBps, true)}
              </span>
              <span className="text-[11px] font-bold">{d.signal}</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] opacity-80">
              Raw {fmtBps(d.basisEdgeBps, true)} · Hurdle {d.breakevenEdgeBps} bps
            </div>
          </div>

          {/* 5. Jupiter Perps Delta-Hedge Ratio */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500">
              <span>Jup Δ-Hedge</span>
              <span className={`font-mono font-semibold ${hedgeStyles}`}>
                {d.jupPerpHedgeSide}
              </span>
            </div>
            <div className="mt-1 font-mono text-sm font-bold tabular-nums text-white sm:text-base">
              {d.jupPerpHedgeUnits.toFixed(selectedMarket.asset === 'BTC' ? 4 : 2)}{' '}
              <span className="text-xs font-normal text-slate-400">{selectedMarket.asset}</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400 tabular-nums">
              {fmtUsd(d.jupPerpHedgeNotionalUsd, 0)} / {fmtCompactUsd(referenceNotionalUsd)} YES
            </div>
          </div>

          {/* 6. Dynamic L(t) & Sheltered USDC */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500">
              <span>
                Dynamic <span className="normal-case">L(t)</span>
              </span>
              <Shield className="h-3 w-3 text-emerald-400" />
            </div>
            <div className="mt-1 flex items-baseline gap-1.5 font-mono tabular-nums">
              <span className="text-sm font-bold text-emerald-300 sm:text-base">
                {(dyn.decayRatio * 100).toFixed(1)}%
              </span>
              <span className="text-[10px] text-slate-400">L₀</span>
            </div>
            <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400 tabular-nums">
              L={fmtCompactUsd(lActiveUsd)} · Sh {fmtCompactUsd(shelteredUsd)}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
