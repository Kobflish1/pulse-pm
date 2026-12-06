import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Compass,
  Copy,
  ExternalLink,
  Info,
  X,
  Zap,
} from 'lucide-react';
import { buildDeltaHedgeTicket } from '@pulsepm/sdk';
import type { TerminalMarket } from '../types';
import { fmtBps, fmtProb, fmtUsd } from '../utils/format';

interface DeltaHedgeModalProps {
  open: boolean;
  market: TerminalMarket | null;
  defaultNotionalUsd: number;
  busyAction: string | null;
  onClose: () => void;
  onExecuteCompleteSetArb: (args: { amountUsd: number; keepOutcome: 0 | 1 }) => void;
}

export function DeltaHedgeModal({
  open,
  market,
  defaultNotionalUsd,
  busyAction,
  onClose,
  onExecuteCompleteSetArb,
}: DeltaHedgeModalProps) {
  const [notionalStr, setNotionalStr] = useState(
    String(Math.max(250, Math.round(defaultNotionalUsd))),
  );
  const [jupLev, setJupLev] = useState(5);
  const [copied, setCopied] = useState(false);

  useEffect(() => {
    if (open) {
      setNotionalStr(String(Math.max(250, Math.round(defaultNotionalUsd))));
    }
  }, [open, defaultNotionalUsd]);

  const binaryNotionalUsd = Math.max(10, Number(notionalStr) || 0);

  const ticket = useMemo(() => {
    if (!market) return null;
    return buildDeltaHedgeTicket({
      asset: market.asset,
      analysis: market.dislocation,
      binaryNotionalUsd,
      jupLeverageX: jupLev,
    });
  }, [market, binaryNotionalUsd, jupLev]);

  if (!open || !market || !ticket) return null;

  const keepOutcome: 0 | 1 = ticket.pulseLeg.action === 'BUY NO' ? 1 : 0;

  const handleCopyTicket = async () => {
    try {
      await navigator.clipboard.writeText(ticket.copyableTicketText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore clipboard errors
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#16191d]/45 p-3 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Jupiter Perps Delta-Hedge Composer"
    >
      <div className="paper-sheet-raised max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-2xl ring-subtle">
        <div className="flex items-center justify-between px-5 py-3.5 hairline-divider">
          <div className="flex items-center gap-2.5">
            <Compass className="h-4 w-4 text-atelier-cobalt" />
            <div>
              <h2 className="font-display text-base font-semibold text-ink-primary">
                Jupiter Perps Δ-Hedge Composer
              </h2>
              <p className="text-xs text-ink-muted">
                {market.account.symbol} · Cash-or-Nothing Digital Call Δ &amp; Γ Sizing
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-ink-muted hover:bg-linen-folio hover:text-ink-primary"
            aria-label="Close Delta-Hedge Composer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-5">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="folio-tray rounded-xl p-3">
              <label className="block text-xs font-semibold text-ink-muted">
                Binary Leg Notional (USD)
              </label>
              <input
                type="number"
                min="10"
                step="50"
                value={notionalStr}
                onChange={(e) => setNotionalStr(e.target.value)}
                className="ring-focus-emerald mt-1.5 w-full rounded-lg bg-linen-paper px-3 py-2 font-mono text-sm font-bold tabular-nums text-ink-primary shadow-sm"
              />
            </div>

            <div className="folio-tray rounded-xl p-3">
              <div className="flex items-center justify-between text-xs font-semibold text-ink-muted">
                <span>Jupiter Perps Leverage</span>
                <span className="font-mono font-bold text-atelier-cobalt">{jupLev}x</span>
              </div>
              <input
                type="range"
                min={1}
                max={20}
                step={1}
                value={jupLev}
                onChange={(e) => setJupLev(Number(e.target.value))}
                className="atelier-slider mt-4 w-full"
              />
            </div>
          </div>

          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="rounded-xl bg-atelier-emeraldTint p-3.5 text-xs">
              <div className="flex items-center justify-between font-semibold text-atelier-emerald">
                <span>Leg 1 · PulsePM Devnet</span>
                <span>{ticket.pulseLeg.action}</span>
              </div>
              <div className="mt-1 font-mono text-lg font-bold tabular-nums text-ink-primary">
                {fmtUsd(ticket.pulseLeg.notionalUsd, 0)}
              </div>
              <div className="mt-2.5 space-y-1.5 font-mono text-xs tabular-nums text-ink-secondary">
                <div className="flex justify-between">
                  <span className="font-sans text-ink-muted">Fair vs Pool</span>
                  <span>
                    {fmtProb(ticket.pulseLeg.fairProb, 2)} / {fmtProb(ticket.pulseLeg.ammProb, 2)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="font-sans text-ink-muted">Raw Edge</span>
                  <span className="font-semibold text-atelier-emerald">
                    {fmtBps(ticket.pulseLeg.basisEdgeBps, true)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="font-sans text-ink-muted">Fees + 6h Γ Hurdle</span>
                  <span className="text-atelier-ochre">
                    {ticket.pulseLeg.breakevenEdgeBps} bps
                  </span>
                </div>
                <div className="flex justify-between pt-1.5 font-bold hairline-top">
                  <span className="font-sans text-ink-primary">Net Edge</span>
                  <span
                    className={
                      ticket.pulseLeg.netEdgeAfterFeesBps > 0
                        ? 'text-atelier-emerald'
                        : 'text-atelier-vermilion'
                    }
                  >
                    {fmtBps(ticket.pulseLeg.netEdgeAfterFeesBps, true)}
                  </span>
                </div>
              </div>
            </div>

            <div className="rounded-xl bg-atelier-cobaltTint p-3.5 text-xs">
              <div className="flex items-center justify-between font-semibold text-atelier-cobalt">
                <span>Leg 2 · Jupiter Perps</span>
                <span>{ticket.jupiterLeg.side} PERP</span>
              </div>
              <div className="mt-1 font-mono text-lg font-bold tabular-nums text-ink-primary">
                {ticket.jupiterLeg.sizeUnits.toFixed(market.asset === 'BTC' ? 4 : 3)} {market.asset}
              </div>
              <div className="mt-2.5 space-y-1.5 font-mono text-xs tabular-nums text-ink-secondary">
                <div className="flex justify-between">
                  <span className="font-sans text-ink-muted">Hedge Notional</span>
                  <span>{fmtUsd(ticket.jupiterLeg.notionalUsd, 2)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="font-sans text-ink-muted">
                    Margin @ {ticket.jupiterLeg.suggestedLeverageX}x
                  </span>
                  <span>~{fmtUsd(ticket.jupiterLeg.suggestedCollateralUsd, 2)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="font-sans text-ink-muted">Digital Δ / $1</span>
                  <span>{ticket.jupiterLeg.deltaPerDollar.toFixed(6)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="font-sans text-ink-muted">Digital Γ / $1</span>
                  <span>{ticket.jupiterLeg.gammaPerDollar.toExponential(2)}</span>
                </div>
              </div>
            </div>
          </div>

          <div className="folio-tray rounded-xl p-3">
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-semibold text-ink-muted">Copyable Sizing Ticket</span>
              <button
                type="button"
                onClick={handleCopyTicket}
                className="inline-flex items-center gap-1 rounded-md bg-linen-paper px-2.5 py-1 text-xs font-semibold text-ink-primary shadow-sm"
              >
                {copied ? (
                  <Check className="h-3.5 w-3.5 text-atelier-emerald" />
                ) : (
                  <Copy className="h-3.5 w-3.5" />
                )}
                <span>{copied ? 'Copied' : 'Copy Ticket'}</span>
              </button>
            </div>
            <pre className="whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-ink-secondary">
              {ticket.copyableTicketText}
            </pre>
          </div>

          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            <button
              type="button"
              disabled={busyAction === 'arb-bundle' || market.isExpired || market.isResolved}
              onClick={() => {
                onExecuteCompleteSetArb({ amountUsd: binaryNotionalUsd, keepOutcome });
                onClose();
              }}
              className="flex items-center justify-center gap-1.5 rounded-xl bg-atelier-emerald px-3 py-2.5 text-xs font-bold text-linen-paper transition hover:bg-atelier-emeraldDeep disabled:opacity-45"
            >
              <Zap className="h-3.5 w-3.5" />
              <span>Atomic Mint+Sell ({keepOutcome === 0 ? 'Keep YES' : 'Keep NO'})</span>
            </button>
            <a
              href={ticket.jupiterLeg.jupiterPerpsUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-center gap-1.5 rounded-xl bg-atelier-cobaltTint px-3 py-2.5 text-xs font-bold text-atelier-cobalt transition hover:bg-[#dce5f6]"
            >
              <span>Open Jupiter Perps ({ticket.jupiterLeg.side})</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>

          <div className="folio-tray flex items-start gap-2 rounded-xl p-3 text-xs leading-relaxed text-ink-muted">
            <Info className="mt-0.5 h-4 w-4 shrink-0 text-atelier-cobalt" />
            <span>{ticket.honestyNotice}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
