import { ArrowUpRight, Clock, Radio, Shield, TrendingDown, TrendingUp } from 'lucide-react';
import { FP_SCALE_NUM, USDC_UNIT, computeDynamicLiquidity } from '@pulsepm/sdk';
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
}

export function DislocationBanner({
  markets,
  selectedMarket,
  onSelectMarket,
  feedsUpdatedAt,
  feedsLoading,
  referenceNotionalUsd,
}: DislocationBannerProps) {
  const nowSec = Math.floor(Date.now() / 1_000);

  if (!selectedMarket) {
    return (
      <div className="terminal-panel rounded-lg p-6 text-center text-sm text-slate-400">
        Loading live Jupiter Perps, Binance Perps, and Solana Devnet markets…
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

  const ageSec = feedsUpdatedAt > 0 ? Math.max(0, Math.floor((Date.now() - feedsUpdatedAt) / 1000)) : null;

  return (
    <section className="space-y-3">
      {/* Row 1: Market Selector Strip */}
      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-3">
        {markets.map((mkt) => {
          const isSelected = mkt.account.marketId === m.marketId;
          const pAmm = Number(mkt.account.lastProbE9) / FP_SCALE_NUM;
          const edge = mkt.dislocation.basisEdgeBps;
          const badgeCls =
            mkt.dislocation.signal === 'BUY YES'
              ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/35'
              : mkt.dislocation.signal === 'BUY NO'
                ? 'bg-rose-500/15 text-rose-300 border-rose-500/35'
                : 'bg-slate-800 text-slate-400 border-slate-700';

          return (
            <button
              key={mkt.account.marketId.toString()}
              type="button"
              onClick={() => onSelectMarket(mkt.account.marketId.toString())}
              className={`group flex flex-col justify-between rounded-lg border px-3 py-2.5 text-left transition ${
                isSelected
                  ? 'border-violet-500/65 bg-[#111928] shadow-[0_0_0_1px_rgba(139,92,246,0.28)]'
                  : 'border-slate-800/90 bg-[#0b1019] hover:border-slate-700 hover:bg-[#0f1623]'
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="rounded bg-slate-800/90 px-1.5 py-0.5 font-mono text-[11px] font-bold text-white">
                    {mkt.asset}
                  </span>
                  <span className="font-mono text-xs font-semibold text-slate-200">
                    {mkt.account.symbol}
                  </span>
                </div>
                <span className={`rounded border px-1.5 py-0.5 font-mono text-[10px] font-semibold ${badgeCls}`}>
                  {fmtBps(edge, true)} · {mkt.dislocation.signal}
                </span>
              </div>

              <div className="mt-2 flex items-end justify-between font-mono tabular-nums">
                <div>
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    pm-AMM YES
                  </div>
                  <div className="text-lg font-bold text-white">{fmtProb(pAmm, 2)}</div>
                </div>
                <div className="text-center">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    BS Fair <span className="normal-case">Φ(d₂)</span>
                  </div>
                  <div className="text-sm font-semibold text-violet-300">
                    {fmtProb(mkt.dislocation.fairProb, 2)}
                  </div>
                </div>
                <div className="text-right">
                  <div className="text-[10px] uppercase tracking-wider text-slate-500">
                    Mainnet Spot
                  </div>
                  <div className="text-sm font-semibold text-slate-200">
                    {fmtUsd(mkt.dislocation.spot, mkt.dislocation.spot >= 1000 ? 0 : 2)}
                  </div>
                </div>
              </div>
            </button>
          );
        })}
      </div>

      {/* Row 2: Active Market Live Mainnet Jupiter Perps Dislocation Banner */}
      <div className="terminal-panel rounded-lg p-3.5">
        <div className="flex flex-wrap items-start justify-between gap-3 border-b border-slate-800/80 pb-3">
          <div>
            <div className="flex flex-wrap items-center gap-2">
              <h1 className="text-base font-semibold tracking-tight text-white">
                {m.question}
              </h1>
              <span className="rounded border border-slate-700 bg-slate-800/80 px-2 py-0.5 font-mono text-[11px] text-slate-300">
                Strike {fmtUsd(strikeUsd, strikeUsd >= 1000 ? 0 : 2)}
              </span>
              <span className="inline-flex items-center gap-1 rounded border border-slate-800 bg-[#080d14] px-2 py-0.5 font-mono text-[11px] text-slate-400">
                <Clock className="h-3 w-3 text-violet-400" />
                <span>{fmtCountdown(Number(m.expiryTs), nowSec)} left</span>
              </span>
            </div>
            <div className="mt-1.5 flex flex-wrap items-center gap-3 text-[11px] text-slate-400">
              <span className="inline-flex items-center gap-1.5">
                <Radio className={`h-3 w-3 ${feedsLoading ? 'animate-spin text-amber-400' : 'text-emerald-400'}`} />
                <span>Live Mainnet Oracles:</span>
              </span>
              {(['jupiter', 'binance', 'coinbase'] as const).map((src) => {
                const online = feed?.sourcesOnline.includes(src) ?? false;
                return (
                  <span
                    key={src}
                    className={`inline-flex items-center gap-1 rounded px-1.5 py-0.5 font-mono text-[10px] uppercase ${
                      online
                        ? 'bg-emerald-500/10 text-emerald-300 border border-emerald-500/25'
                        : 'bg-slate-800/60 text-slate-500 border border-slate-800'
                    }`}
                  >
                    <span className={`h-1.5 w-1.5 rounded-full ${online ? 'bg-emerald-400' : 'bg-slate-600'}`} />
                    {src === 'jupiter' ? 'Jupiter Perps' : src === 'binance' ? 'Binance Perps' : 'Coinbase'}
                  </span>
                );
              })}
              {ageSec !== null && (
                <span className="font-mono text-[10px] text-slate-500">
                  synced {ageSec}s ago
                </span>
              )}
            </div>
          </div>

          <div className="flex items-center gap-2 font-mono text-xs tabular-nums">
            <span className="text-slate-500">Vol:</span>
            <span className="text-slate-200">{fmtCompactUsd(Number(m.cumulativeVolumeE6) / USDC_UNIT)}</span>
            <span className="text-slate-700">|</span>
            <span className="text-slate-500">Perp OI:</span>
            <span className="text-emerald-300">L {fmtCompactUsd(Number(m.longOiE6) / USDC_UNIT)}</span>
            <span className="text-rose-300">S {fmtCompactUsd(Number(m.shortOiE6) / USDC_UNIT)}</span>
          </div>
        </div>

        {/* 6 Institutional Quant Telemetry Cells */}
        <div className="mt-3 grid grid-cols-2 gap-2.5 lg:grid-cols-6">
          {/* 1. Mainnet Jupiter Perps Spot */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500">
              <span>Jupiter Perps Spot</span>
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
            <div className="mt-1 font-mono text-base font-bold tabular-nums text-white">
              {fmtUsd(d.spot, d.spot >= 1000 ? 2 : 2)}
            </div>
            <div className="mt-1 flex items-center justify-between font-mono text-[10px] text-slate-400 tabular-nums">
              <span>CB: {feed?.coinbaseSpot ? fmtUsd(feed.coinbaseSpot, 2) : '—'}</span>
              {feed?.jupiter?.longUtilizationPct !== undefined && (
                <span className="text-violet-300">
                  Util {feed.jupiter.longUtilizationPct.toFixed(0)}%/{(feed.jupiter.shortUtilizationPct ?? 0).toFixed(0)}%
                </span>
              )}
            </div>
          </div>

          {/* 2. Perp Funding APR & Realized Volatility */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              Funding APR &amp; Realized <span className="normal-case">σ</span>
            </div>
            <div className="mt-1 flex items-baseline gap-2 font-mono tabular-nums">
              <span
                className={`text-base font-bold ${
                  d.fundingApr >= 0 ? 'text-emerald-300' : 'text-rose-300'
                }`}
              >
                {fmtSignedPct(d.fundingApr, 2)}
              </span>
              <span className="text-[11px] text-slate-400">APR</span>
            </div>
            <div className="mt-1 font-mono text-[10px] text-slate-400 tabular-nums">
              σ(7d/30d): {feed ? `${(feed.realizedVol7d * 100).toFixed(1)}% / ${(feed.realizedVol30d * 100).toFixed(1)}%` : `${(d.volatility * 100).toFixed(1)}%`}
            </div>
          </div>

          {/* 3. Black-Scholes Digital Fair Prob vs On-Chain pm-AMM */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="text-[10px] uppercase tracking-wider text-slate-500">
              BS Fair <span className="normal-case">Φ(d₂)</span> vs pm-AMM
            </div>
            <div className="mt-1 flex items-baseline gap-1.5 font-mono tabular-nums">
              <span className="text-base font-bold text-violet-300">{fmtProb(d.fairProb, 2)}</span>
              <span className="text-xs text-slate-500">vs</span>
              <span className="text-sm font-semibold text-white">{fmtProb(ammProb, 2)}</span>
            </div>
            <div className="mt-1 font-mono text-[10px] text-slate-400 tabular-nums">
              d₂ = {d.d2 >= 0 ? '+' : ''}
              {d.d2.toFixed(3)} · τ = {d.tauDays.toFixed(1)}d
            </div>
          </div>

          {/* 4. Basis Edge & Signal */}
          <div className={`rounded-md border p-2.5 ${signalStyles}`}>
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider opacity-80">
              <span>Dislocation Edge</span>
              <ArrowUpRight className="h-3 w-3" />
            </div>
            <div className="mt-1 flex items-baseline justify-between font-mono tabular-nums">
              <span className="text-base font-bold">{fmtBps(d.basisEdgeBps, true)}</span>
              <span className="text-xs font-bold tracking-wide">{d.signal}</span>
            </div>
            <div className="mt-1 font-mono text-[10px] opacity-75">
              P_BS − P_AMM threshold ±50 bps
            </div>
          </div>

          {/* 5. Jupiter Perps Delta-Hedge Ratio */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500">
              <span>Jup Perps Δ-Hedge</span>
              <span className={`font-mono font-semibold ${hedgeStyles}`}>
                {d.jupPerpHedgeSide}
              </span>
            </div>
            <div className="mt-1 font-mono text-base font-bold tabular-nums text-white">
              {d.jupPerpHedgeUnits.toFixed(selectedMarket.asset === 'BTC' ? 4 : 2)}{' '}
              <span className="text-xs font-normal text-slate-400">{selectedMarket.asset}</span>
            </div>
            <div className="mt-1 font-mono text-[10px] text-slate-400 tabular-nums">
              {fmtUsd(d.jupPerpHedgeNotionalUsd, 0)} hedge / {fmtCompactUsd(referenceNotionalUsd)} YES
            </div>
          </div>

          {/* 6. Dynamic L(t) & Sheltered USDC */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="flex items-center justify-between text-[10px] uppercase tracking-wider text-slate-500">
              <span>Dynamic <span className="normal-case">L(t)</span></span>
              <Shield className="h-3 w-3 text-emerald-400" />
            </div>
            <div className="mt-1 flex items-baseline gap-1.5 font-mono tabular-nums">
              <span className="text-base font-bold text-emerald-300">
                {(dyn.decayRatio * 100).toFixed(1)}%
              </span>
              <span className="text-[11px] text-slate-400">of L₀</span>
            </div>
            <div className="mt-1 font-mono text-[10px] text-slate-400 tabular-nums">
              L={fmtCompactUsd(lActiveUsd)} · Sheltered {fmtCompactUsd(shelteredUsd)}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
}
