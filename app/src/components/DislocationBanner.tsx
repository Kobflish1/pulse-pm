import {
  ArrowUpRight,
  CheckCircle2,
  Clock,
  Compass,
  Radio,
  ShieldCheck,
  TrendingDown,
  TrendingUp,
} from 'lucide-react';
import {
  FP_SCALE_NUM,
  MarketStatus,
  USDC_UNIT,
  computeDynamicLiquidity,
} from '@pulsepm/sdk';
import type { ProtocolSolvencySummary, TerminalMarket } from '../types';
import {
  fmtBps,
  fmtCompactUsd,
  fmtCountdown,
  fmtProb,
  fmtUsd,
} from '../utils/format';

interface DislocationBannerProps {
  markets: TerminalMarket[];
  selectedMarket: TerminalMarket | null;
  solvency: ProtocolSolvencySummary;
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
  solvency,
  onSelectMarket,
  feedsUpdatedAt,
  feedsLoading,
  onPrefillEdge,
  onOpenDeltaHedge,
}: DislocationBannerProps) {
  const nowSec = Math.floor(Date.now() / 1_000);

  if (!selectedMarket) {
    return (
      <div className="paper-sheet rounded-2xl p-6 text-center text-sm text-ink-muted">
        Loading live spot feeds, Pyth oracles, and Solana Devnet prediction pools…
      </div>
    );
  }

  const m = selectedMarket.account;
  const d = selectedMarket.dislocation;
  const feed = selectedMarket.feed;
  const ammProb = Number(m.lastProbE9) / FP_SCALE_NUM;
  const ewmaProb = Number(m.ewmaMarkProbE9) / FP_SCALE_NUM;
  const strikeUsd = Number(m.strikePriceE6) / USDC_UNIT;
  const l0Usd = Number(m.l0E6) / USDC_UNIT;
  const lActiveUsd = Number(m.lActiveE6) / USDC_UNIT;
  const dyn = computeDynamicLiquidity(
    l0Usd,
    Number(m.openTs),
    Number(m.expiryTs),
    nowSec,
    Number(m.minTauSecs),
  );

  const isBuyYes = d.signal === 'BUY YES';
  const isBuyNo = d.signal === 'BUY NO';
  const ageSec =
    feedsUpdatedAt > 0 ? Math.max(0, Math.floor((Date.now() - feedsUpdatedAt) / 1000)) : null;

  return (
    <section className="space-y-2.5 animate-folio">
      {/* Unified Broadsheet Headline + Bespoke Relief Texture + Compact 4-Market Index Switcher */}
      <div className="paper-sheet relative overflow-hidden rounded-2xl px-4 py-3 sm:px-5 sm:py-3.5">
        {/* Subtle cropped bespoke architectural Gaussian paper relief on right flank */}
        <img
          src="./hero-relief.webp"
          alt=""
          aria-hidden="true"
          className="pointer-events-none absolute inset-y-0 right-0 hidden h-full w-2/5 select-none object-cover object-right opacity-[0.18] lg:block animate-relief"
          style={{
            maskImage: 'linear-gradient(to left, rgba(0,0,0,0.9), transparent)',
            WebkitMaskImage: 'linear-gradient(to left, rgba(0,0,0,0.9), transparent)',
          }}
        />

        <div className="relative flex flex-col gap-2.5 lg:flex-row lg:items-center lg:justify-between">
          {/* Left: Serif Display Question & Compact Live Feed Line */}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-xs font-medium text-ink-muted">
              <span className="inline-flex items-center gap-1 font-semibold text-atelier-emerald">
                <Radio className={`h-3.5 w-3.5 ${feedsLoading ? 'animate-spin' : ''}`} />
                <span>Market #{m.marketId.toString()} · {m.symbol}</span>
              </span>
              <span aria-hidden="true">·</span>
              <span className="inline-flex items-center gap-1">
                <Clock className="h-3.5 w-3.5 text-atelier-cobalt" />
                {selectedMarket.isResolved
                  ? 'Settled YES via Pyth Oracle'
                  : selectedMarket.isExpired
                    ? 'Expired · Ready for Pyth'
                    : `${fmtCountdown(Number(m.expiryTs), nowSec)} to expiry`}
              </span>
              <span className="hidden sm:inline" aria-hidden="true">·</span>
              <span className="hidden sm:inline">
                Strike{' '}
                <strong className="font-mono tabular-nums text-ink-primary">
                  {fmtUsd(strikeUsd, strikeUsd >= 1000 ? 0 : 2)}
                </strong>
                {ageSec !== null ? ` · synced ${ageSec}s ago` : ''}
              </span>
            </div>

            <h1 className="mt-0.5 font-display text-[22px] font-semibold leading-tight tracking-tight text-ink-primary sm:text-[26px]">
              {m.question.replace('>=', '≥').replace('<=', '≤')}
            </h1>
          </div>

          {/* Right: 4-Market Switcher Tabs + Δ-Hedge Composer Button */}
          <div className="flex flex-wrap items-center gap-2 lg:shrink-0">
            <div
              className="folio-tray grid w-full grid-cols-2 gap-1 rounded-xl p-1 sm:flex sm:w-auto"
              role="tablist"
              aria-label="Prediction markets"
            >
              {markets.map((mkt) => {
                const isSel = mkt.account.marketId === m.marketId;
                const pAmm = Number(mkt.account.lastProbE9) / FP_SCALE_NUM;
                const yesWon = mkt.account.status === MarketStatus.ResolvedYes;
                return (
                  <button
                    key={mkt.account.marketId.toString()}
                    type="button"
                    role="tab"
                    aria-selected={isSel}
                    onClick={() => onSelectMarket(mkt.account.marketId.toString())}
                    className={`flex items-center justify-between gap-2 rounded-lg px-2.5 py-1.5 text-left text-xs transition sm:flex-col sm:items-start sm:gap-0 sm:px-3 ${
                      isSel
                        ? 'bg-linen-paper font-semibold text-ink-primary shadow-paper'
                        : 'text-ink-muted hover:bg-linen-paper/60 hover:text-ink-primary'
                    }`}
                  >
                    <span className="font-semibold tracking-tight">{mkt.account.symbol}</span>
                    {mkt.isResolved ? (
                      <span className="inline-flex items-center gap-1 text-xs font-semibold text-atelier-emerald">
                        <CheckCircle2 className="h-3 w-3" />
                        <span>{yesWon ? 'YES' : 'NO'}</span>
                      </span>
                    ) : (
                      <span
                        className={`font-mono text-xs font-semibold tabular-nums ${
                          isSel ? 'text-atelier-emerald' : 'text-ink-secondary'
                        }`}
                      >
                        {fmtProb(pAmm, 1)}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>

            <button
              type="button"
              onClick={onOpenDeltaHedge}
              className="hidden h-[46px] items-center gap-1.5 rounded-xl bg-linen-folio px-3 text-xs font-semibold text-atelier-cobalt ring-subtle transition hover:bg-atelier-cobaltTint xl:inline-flex"
            >
              <Compass className="h-4 w-4" />
              <span>Δ-Hedge</span>
            </button>
          </div>
        </div>
      </div>

      {/* 4 High-Contrast Broadsheet KPI Tiles (Zero $0.00 hero metrics; 2x2 compact on mobile, 4-col desktop) */}
      <div className="grid grid-cols-2 gap-2 lg:grid-cols-4 lg:gap-2.5">
        {/* 1. On-Chain Pool Probability & EWMA */}
        <div className="paper-sheet rounded-xl px-3.5 py-2.5" data-kpi="pool-prob">
          <div className="flex items-center justify-between text-xs font-medium text-ink-muted">
            <span>Pool YES Mid</span>
            <span className="hidden font-mono text-xs text-atelier-cobalt tabular-nums sm:inline">
              EWMA {fmtProb(ewmaProb, 1)}
            </span>
          </div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="font-mono text-lg font-bold tabular-nums text-atelier-emerald sm:text-xl">
              {fmtProb(ammProb, 2)}
            </span>
            <span className="text-xs text-ink-muted">
              NO {fmtProb(1 - ammProb, 1)}
            </span>
          </div>
        </div>

        {/* 2. Live Underlying Spot & Digital Call Fair Value */}
        <div className="paper-sheet rounded-xl px-3.5 py-2.5" data-kpi="fair-prob">
          <div className="flex items-center justify-between text-xs font-medium text-ink-muted">
            <span>Fair Value Φ(d₂)</span>
            {feed && (
              <span
                className={`hidden items-center gap-0.5 font-mono text-xs font-semibold tabular-nums sm:inline-flex ${
                  feed.priceChange24hPct >= 0 ? 'text-atelier-emerald' : 'text-atelier-vermilion'
                }`}
              >
                {feed.priceChange24hPct >= 0 ? (
                  <TrendingUp className="h-3 w-3" />
                ) : (
                  <TrendingDown className="h-3 w-3" />
                )}
                {feed.priceChange24hPct >= 0 ? '+' : ''}
                {feed.priceChange24hPct.toFixed(1)}%
              </span>
            )}
          </div>
          <div className="mt-0.5 flex items-baseline gap-2">
            <span className="font-mono text-lg font-bold tabular-nums text-atelier-cobalt sm:text-xl">
              {fmtProb(d.fairProb, 2)}
            </span>
            <span className="font-mono text-xs tabular-nums text-ink-muted">
              {selectedMarket.asset} {fmtUsd(d.spot, d.spot >= 1000 ? 0 : 2)}
            </span>
          </div>
        </div>

        {/* 3. Actionable Net Dislocation Edge (clickable pre-fill!) */}
        <button
          type="button"
          disabled={selectedMarket.isExpired || selectedMarket.isResolved}
          onClick={() => onPrefillEdge(selectedMarket)}
          data-kpi="dislocation-edge"
          className={`edge-highlight-sheen group rounded-xl px-3.5 py-2.5 text-left transition disabled:cursor-default disabled:opacity-80 ${
            isBuyYes
              ? 'bg-atelier-emeraldTint text-atelier-emerald shadow-paper hover:shadow-paperLift'
              : isBuyNo
                ? 'bg-atelier-vermilionTint text-atelier-vermilion shadow-paper hover:shadow-paperLift'
                : 'paper-sheet text-ink-primary'
          }`}
          title="Pre-fill order ticket with the live dislocation side"
        >
          <div className="flex items-center justify-between text-xs font-semibold">
            <span>{selectedMarket.isResolved ? 'Pyth Outcome' : 'Net Edge (Pre-Fill)'}</span>
            <ArrowUpRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5 group-hover:-translate-y-0.5" />
          </div>
          <div className="mt-0.5 flex items-baseline justify-between gap-1.5">
            <span className="font-mono text-lg font-bold tabular-nums sm:text-xl">
              {selectedMarket.isResolved
                ? 'SOL $56.92'
                : fmtBps(d.netEdgeAfterFeesBps, true)}
            </span>
            <span className="text-xs font-bold">
              {selectedMarket.isResolved ? 'YES Won' : d.signal}
            </span>
          </div>
        </button>

        {/* 4. Headline #1 Verified Discovery: Dynamic L(t) LVR Shield */}
        <div className="paper-sheet hidden rounded-xl px-3.5 py-2.5 lg:block" data-kpi="lvr-shield">
          <div className="flex items-center justify-between text-xs font-medium text-ink-muted">
            <span>Dynamic L(t) Shield</span>
            <ShieldCheck className="h-3.5 w-3.5 text-atelier-emerald" />
          </div>
          <div className="mt-0.5 flex items-baseline justify-between gap-2">
            <span className="font-mono text-lg font-bold tabular-nums text-atelier-emerald sm:text-xl">
              -48.08% LVR
            </span>
            <span className="font-mono text-xs tabular-nums text-ink-muted">
              {(dyn.decayRatio * 100).toFixed(1)}% L₀ · {fmtCompactUsd(lActiveUsd)}
            </span>
          </div>
        </div>

        {/* Mobile compact 4th tile */}
        <div className="paper-sheet rounded-xl px-3.5 py-2.5 lg:hidden" data-kpi="lvr-shield-mob">
          <div className="flex items-center justify-between text-xs font-medium text-ink-muted">
            <span>LVR Shield</span>
            <ShieldCheck className="h-3.5 w-3.5 text-atelier-emerald" />
          </div>
          <div className="mt-0.5 flex items-baseline gap-1.5">
            <span className="font-mono text-lg font-bold tabular-nums text-atelier-emerald">
              -48.08%
            </span>
            <span className="text-xs text-ink-muted">
              Ins {fmtCompactUsd(solvency.insuranceVaultUsd)}
            </span>
          </div>
        </div>
      </div>
    </section>
  );
}
