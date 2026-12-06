import { useState } from 'react';
import { ExternalLink, History } from 'lucide-react';
import { explorerTxUrl, type TradeTapePoint } from '@pulsepm/sdk';
import verifiedHistory from '../data/verified_devnet_history.json';
import { fmtInt, fmtProb, fmtUsd, shortKey } from '../utils/format';

interface VerifiedTapeSectionProps {
  selectedMarketId: number;
  selectedSymbol: string;
  activeMarketTape: TradeTapePoint[];
}

const MARKET_NAMES: Record<number, string> = {
  0: 'SOL-80-DEC15',
  1: 'BTC-60K-DEC15',
  2: 'ETH-2000-DEC15',
  3: 'SOL-LIVE-PYTH',
};

const ALL_VERIFIED_EVENTS: TradeTapePoint[] = (verifiedHistory.events as TradeTapePoint[])
  .slice()
  .sort((a, b) => b.slot - a.slot);

export function VerifiedTapeSection({
  selectedMarketId,
  selectedSymbol,
  activeMarketTape,
}: VerifiedTapeSectionProps) {
  const [scope, setScope] = useState<'all' | 'selected'>('all');

  // Merge any freshly broadcast live session events with verified Devnet history (deduplicated strictly)
  const seen = new Set<string>();
  const merged: TradeTapePoint[] = [];
  for (const row of [...ALL_VERIFIED_EVENTS, ...activeMarketTape.slice().reverse()]) {
    const sigKey = `${row.signature || row.slot}-${row.kind}-${row.marketId}-${row.sideLabel}`;
    const semKey = `${row.marketId}-${row.kind}-${row.sideLabel}-${Math.round(row.notionalUsd * 100)}-${Math.round(row.spotProb * 10000)}-${Math.round(row.ewmaProb * 10000)}`;
    if (seen.has(sigKey) || seen.has(semKey)) continue;
    seen.add(sigKey);
    seen.add(semKey);
    merged.push(row);
  }
  merged.sort((a, b) => b.slot - a.slot || b.ts - a.ts);
  const rows =
    scope === 'selected'
      ? merged.filter((r) => r.marketId === selectedMarketId)
      : merged;

  return (
    <section className="paper-sheet overflow-hidden rounded-2xl">
      <div className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 hairline-divider sm:px-5">
        <div className="flex flex-wrap items-center gap-2.5">
          <History className="h-4 w-4 text-atelier-cobalt" />
          <h2 className="font-display text-base font-semibold tracking-tight text-ink-primary">
            On-Chain Trade &amp; Settlement Tape
          </h2>
          <span className="rounded-full bg-atelier-cobaltTint px-2.5 py-0.5 font-mono text-xs font-semibold tabular-nums text-atelier-cobalt">
            {fmtInt(rows.length)} decoded logs
          </span>
        </div>

        <div className="folio-tray inline-flex items-center gap-1 rounded-lg p-0.5 text-xs">
          <button
            type="button"
            onClick={() => setScope('all')}
            className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
              scope === 'all'
                ? 'bg-linen-paper text-ink-primary shadow-sm'
                : 'text-ink-muted hover:text-ink-primary'
            }`}
          >
            All 4 Markets
          </button>
          <button
            type="button"
            onClick={() => setScope('selected')}
            className={`rounded-md px-2.5 py-1 text-xs font-semibold transition ${
              scope === 'selected'
                ? 'bg-linen-paper text-ink-primary shadow-sm'
                : 'text-ink-muted hover:text-ink-primary'
            }`}
          >
            {selectedSymbol}
          </button>
        </div>
      </div>

      <div className="overflow-x-auto">
        <table className="w-full border-collapse text-left text-xs">
          <thead>
            <tr className="bg-linen-folio text-xs font-semibold text-ink-muted">
              <th className="px-4 py-2.5">Event</th>
              <th className="px-3 py-2.5">Market</th>
              <th className="px-3 py-2.5">Notional / Spot</th>
              <th className="px-3 py-2.5">Pool Fill</th>
              <th className="px-3 py-2.5">EWMA Mark</th>
              <th className="px-3 py-2.5">Shield Δ</th>
              <th className="px-3 py-2.5 text-right">Fee / Bounty</th>
              <th className="px-4 py-2.5 text-right">Explorer Proof</th>
            </tr>
          </thead>
          <tbody>
            {rows.slice(0, 12).map((row, idx) => {
              const isResolve = row.kind === 'resolve';
              const isLiq = row.sideLabel.includes('LIQ') || row.sideLabel.includes('ADL');
              const isBull = row.sideLabel.includes('YES') || row.sideLabel.includes('LONG');
              const shieldBps = Math.round(Math.abs(row.spotProb - row.ewmaProb) * 10_000);

              const badgeCls = isResolve
                ? 'bg-atelier-cobaltTint text-atelier-cobalt'
                : isLiq
                  ? 'bg-atelier-vermilionTint text-atelier-vermilion'
                  : isBull
                    ? 'bg-atelier-emeraldTint text-atelier-emerald'
                    : 'bg-atelier-ochreTint text-atelier-ochre';

              return (
                <tr
                  key={`${row.signature || row.slot}-${idx}`}
                  className="transition hover:bg-linen-folio/60 hairline-top"
                >
                  <td className="whitespace-nowrap px-4 py-2.5">
                    <span className={`rounded-md px-2 py-0.5 font-mono text-xs font-bold ${badgeCls}`}>
                      {row.sideLabel}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 font-semibold text-ink-secondary">
                    {MARKET_NAMES[row.marketId] ?? `#${row.marketId}`}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums text-ink-primary">
                    {isResolve ? `${fmtUsd(row.notionalUsd, 2)} Pyth` : fmtUsd(row.notionalUsd, 2)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 font-mono font-semibold tabular-nums text-atelier-emerald">
                    {fmtProb(row.spotProb, 2)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 font-mono font-semibold tabular-nums text-atelier-cobalt">
                    {fmtProb(row.ewmaProb, 2)}
                  </td>
                  <td className="whitespace-nowrap px-3 py-2.5 font-mono tabular-nums text-ink-muted">
                    {shieldBps > 0 ? `${fmtInt(shieldBps)} bps` : 'Settled'}
                  </td>
                  <td
                    className={`whitespace-nowrap px-3 py-2.5 text-right font-mono tabular-nums ${
                      row.feeOrPnlUsd >= 0 ? 'font-semibold text-atelier-emerald' : 'text-ink-muted'
                    }`}
                  >
                    {row.feeOrPnlUsd >= 0 ? '+' : ''}
                    {fmtUsd(row.feeOrPnlUsd, 2)}
                  </td>
                  <td className="whitespace-nowrap px-4 py-2.5 text-right font-mono tabular-nums">
                    {row.signature ? (
                      <a
                        href={explorerTxUrl(row.signature)}
                        target="_blank"
                        rel="noreferrer"
                        className="inline-flex items-center gap-1 font-semibold text-atelier-cobalt hover:underline"
                      >
                        <span>{shortKey(row.signature, 5)}</span>
                        <ExternalLink className="h-3 w-3" />
                      </a>
                    ) : (
                      <span className="text-ink-muted">#{fmtInt(row.slot)}</span>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </section>
  );
}
