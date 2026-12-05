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
  const [notionalStr, setNotionalStr] = useState(String(Math.max(250, Math.round(defaultNotionalUsd))));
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
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Jupiter Perps Delta-Hedge Composer"
    >
      <div className="terminal-panel max-h-[92vh] w-full max-w-xl overflow-y-auto rounded-xl border border-violet-500/40 bg-[#0b111c] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2">
            <Compass className="h-4 w-4 text-violet-300" />
            <div>
              <h2 className="text-sm font-bold text-white">
                Jupiter Perps Δ-Hedge Composer
              </h2>
              <p className="font-mono text-[10px] text-slate-400">
                {market.account.symbol} · Exact Cash-or-Nothing Digital Call Δ &amp; Γ Sizing
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
            aria-label="Close Delta-Hedge Composer"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-3.5 p-4">
          {/* Controls */}
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="terminal-inset rounded-md p-2.5">
              <label className="block text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                PulsePM Binary Leg Notional (USD)
              </label>
              <input
                type="number"
                min="10"
                step="50"
                value={notionalStr}
                onChange={(e) => setNotionalStr(e.target.value)}
                className="mt-1.5 w-full rounded border border-slate-700 bg-[#060a10] px-2.5 py-1.5 font-mono text-sm font-bold text-white outline-none focus:border-violet-500"
              />
            </div>

            <div className="terminal-inset rounded-md p-2.5">
              <div className="flex items-center justify-between text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                <span>Jupiter Perps Hedge Lev</span>
                <span className="font-mono text-xs font-bold text-violet-300">{jupLev}x</span>
              </div>
              <input
                type="range"
                min={1}
                max={20}
                step={1}
                value={jupLev}
                onChange={(e) => setJupLev(Number(e.target.value))}
                className="quant-slider mt-3 w-full"
              />
            </div>
          </div>

          {/* 2-Leg Breakdown */}
          <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
            {/* Leg 1: PulsePM Devnet */}
            <div className="rounded-lg border border-emerald-500/35 bg-emerald-500/[0.06] p-3 font-mono text-xs tabular-nums">
              <div className="flex items-center justify-between text-[10px] uppercase text-emerald-300">
                <span>Leg 1 · PulsePM Devnet</span>
                <span className="font-bold">{ticket.pulseLeg.action}</span>
              </div>
              <div className="mt-1.5 text-base font-bold text-white">
                {fmtUsd(ticket.pulseLeg.notionalUsd, 0)} Binary Leg
              </div>
              <div className="mt-2 space-y-1 text-[11px] text-slate-300">
                <div className="flex justify-between">
                  <span className="text-slate-400">BS Fair vs AMM</span>
                  <span>
                    {fmtProb(ticket.pulseLeg.fairProb, 2)} / {fmtProb(ticket.pulseLeg.ammProb, 2)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Raw Basis Edge</span>
                  <span className="text-emerald-300">
                    {fmtBps(ticket.pulseLeg.basisEdgeBps, true)}
                  </span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Fees + 6h Γ Hurdle</span>
                  <span className="text-amber-300">
                    {ticket.pulseLeg.breakevenEdgeBps} bps ({ticket.pulseLeg.totalFeeCostBps}+
                    {ticket.pulseLeg.gammaRiskBps})
                  </span>
                </div>
                <div className="flex justify-between border-t border-slate-800/80 pt-1 font-bold">
                  <span className="text-slate-300">Net Edge After Fees</span>
                  <span
                    className={
                      ticket.pulseLeg.netEdgeAfterFeesBps > 0 ? 'text-emerald-300' : 'text-rose-300'
                    }
                  >
                    {fmtBps(ticket.pulseLeg.netEdgeAfterFeesBps, true)}
                  </span>
                </div>
              </div>
            </div>

            {/* Leg 2: Jupiter Perps Manual Hedge */}
            <div className="rounded-lg border border-violet-500/35 bg-violet-500/[0.06] p-3 font-mono text-xs tabular-nums">
              <div className="flex items-center justify-between text-[10px] uppercase text-violet-300">
                <span>Leg 2 · Jupiter Perps</span>
                <span className="font-bold">{ticket.jupiterLeg.side} PERP</span>
              </div>
              <div className="mt-1.5 text-base font-bold text-white">
                {ticket.jupiterLeg.sizeUnits.toFixed(market.asset === 'BTC' ? 4 : 3)} {market.asset}
              </div>
              <div className="mt-2 space-y-1 text-[11px] text-slate-300">
                <div className="flex justify-between">
                  <span className="text-slate-400">Hedge Notional</span>
                  <span>{fmtUsd(ticket.jupiterLeg.notionalUsd, 2)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Margin @ {ticket.jupiterLeg.suggestedLeverageX}x</span>
                  <span>~{fmtUsd(ticket.jupiterLeg.suggestedCollateralUsd, 2)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Digital Δ / $1</span>
                  <span>{ticket.jupiterLeg.deltaPerDollar.toFixed(6)}</span>
                </div>
                <div className="flex justify-between">
                  <span className="text-slate-400">Digital Γ / $1</span>
                  <span>{ticket.jupiterLeg.gammaPerDollar.toExponential(2)}</span>
                </div>
              </div>
            </div>
          </div>

          {/* Copyable Ticket Preview */}
          <div className="terminal-inset rounded-md p-2.5">
            <div className="mb-1 flex items-center justify-between">
              <span className="font-mono text-[10px] uppercase tracking-wider text-slate-400">
                Copyable Sizing Ticket
              </span>
              <button
                type="button"
                onClick={handleCopyTicket}
                className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-200 hover:border-violet-400"
              >
                {copied ? (
                  <Check className="h-3 w-3 text-emerald-400" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                <span>{copied ? 'Ticket Copied!' : 'Copy Ticket'}</span>
              </button>
            </div>
            <pre className="whitespace-pre-wrap break-words font-mono text-[10px] leading-relaxed text-slate-300">
              {ticket.copyableTicketText}
            </pre>
          </div>

          {/* Action Buttons */}
          <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
            <button
              type="button"
              disabled={busyAction === 'arb-bundle' || market.isExpired || market.isResolved}
              onClick={() => {
                onExecuteCompleteSetArb({ amountUsd: binaryNotionalUsd, keepOutcome });
                onClose();
              }}
              className="flex items-center justify-center gap-1.5 rounded-md bg-emerald-600 px-3 py-2.5 text-xs font-bold text-white transition hover:bg-emerald-500 disabled:opacity-45"
            >
              <Zap className="h-3.5 w-3.5" />
              <span>
                1-Click Atomic Mint+Sell ({keepOutcome === 0 ? 'Keep YES' : 'Keep NO'})
              </span>
            </button>
            <a
              href={ticket.jupiterLeg.jupiterPerpsUrl}
              target="_blank"
              rel="noreferrer"
              className="flex items-center justify-center gap-1.5 rounded-md border border-violet-500/50 bg-violet-600/20 px-3 py-2.5 text-xs font-bold text-violet-100 transition hover:bg-violet-600/35"
            >
              <span>Open Jupiter Perps ({ticket.jupiterLeg.side} {market.asset})</span>
              <ExternalLink className="h-3.5 w-3.5" />
            </a>
          </div>

          {/* Honest Scope Disclosure (RULING-07) */}
          <div className="flex items-start gap-2 rounded-md border border-slate-800 bg-[#070b11] p-2.5 text-[10px] leading-relaxed text-slate-400">
            <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-sky-400" />
            <span>{ticket.honestyNotice}</span>
          </div>
        </div>
      </div>
    </div>
  );
}
