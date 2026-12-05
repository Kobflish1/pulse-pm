import { useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  ExternalLink,
  Rocket,
  X,
} from 'lucide-react';
import { explorerTxUrl } from '@pulsepm/sdk';
import type { DemoProgressState, TerminalDataMode } from '../types';
import { shortKey } from '../utils/format';

interface GuidedDemoStripProps {
  mode: TerminalDataMode;
  progress: DemoProgressState;
  needsAtomicOnboarding: boolean;
  onTriggerStep1: () => void;
  onTriggerStep2: () => void;
  onTriggerStep3: () => void;
}

export function GuidedDemoStrip({
  mode,
  progress,
  needsAtomicOnboarding,
  onTriggerStep1,
  onTriggerStep2,
  onTriggerStep3,
}: GuidedDemoStripProps) {
  const [dismissed, setDismissed] = useState(false);
  const [collapsed, setCollapsed] = useState(false);

  if (dismissed) return null;

  const doneCount = [
    progress.step1Faucet.completed,
    progress.step2Trade.completed,
    progress.step3HarvestOrPyth.completed,
  ].filter(Boolean).length;

  const steps = [
    {
      num: '1',
      title: 'Mint $10k Test-USDC',
      sub: needsAtomicOnboarding
        ? 'Or auto-bundled via 1-sig atomic trade'
        : 'InitAndFaucet · zero bridge',
      receipt: progress.step1Faucet,
      actionLabel: progress.step1Faucet.completed ? 'Mint +10k' : 'Mint Now',
      onClick: onTriggerStep1,
    },
    {
      num: '2',
      title: 'Trade Dynamic pm-AMM / 5x Perp',
      sub: 'EWMA flash-shielded + dual-price fill',
      receipt: progress.step2Trade,
      actionLabel: 'Open 5x Ticket',
      onClick: onTriggerStep2,
    },
    {
      num: '3',
      title: 'Harvest LP / Pyth Settle & Share Blink',
      sub: 'Zero-impact harvest · trustless Pyth v2',
      receipt: progress.step3HarvestOrPyth,
      actionLabel: 'Share Blink',
      onClick: onTriggerStep3,
    },
  ];

  return (
    <section className="rounded-lg border border-violet-500/25 bg-gradient-to-r from-[#0e1424] via-[#0c121e] to-[#0a151c] px-3 py-2 sm:px-3.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <Rocket className="h-3.5 w-3.5 shrink-0 text-violet-300" />
          <span className="text-xs font-bold tracking-tight text-white">
            15-Second Guided {mode === 'LIVE_DEVNET' ? 'Live Devnet' : 'Interactive'} Walkthrough
          </span>
          <span
            data-testid="demo-complete-pill"
            className="shrink-0 whitespace-nowrap rounded-full border border-violet-500/35 bg-violet-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-violet-200 tabular-nums"
          >
            {doneCount}/3 Complete
          </span>
        </div>

        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => setCollapsed((c) => !c)}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 font-mono text-[10px] text-slate-400 hover:bg-slate-800/70 hover:text-slate-200"
          >
            <span>{collapsed ? 'Expand' : 'Compact'}</span>
            {collapsed ? <ChevronDown className="h-3 w-3" /> : <ChevronUp className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={() => setDismissed(true)}
            className="rounded p-1 text-slate-500 hover:bg-slate-800/70 hover:text-slate-200"
            aria-label="Dismiss guided walkthrough"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {!collapsed && (
        <div className="mt-2 grid grid-cols-1 gap-2 md:grid-cols-3">
          {steps.map((s) => (
            <div
              key={s.num}
              className={`flex items-center justify-between gap-2 rounded-md border px-2.5 py-2 transition ${
                s.receipt.completed
                  ? 'border-emerald-500/35 bg-emerald-500/[0.07]'
                  : 'border-slate-800/90 bg-[#080d14]/90'
              }`}
            >
              <div className="flex min-w-0 items-start gap-2">
                {s.receipt.completed ? (
                  <CheckCircle2 className="mt-0.5 h-3.5 w-3.5 shrink-0 text-emerald-400" />
                ) : (
                  <Circle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-600" />
                )}
                <div className="min-w-0">
                  <div className="truncate text-[11px] font-semibold text-slate-100">
                    {s.num}. {s.title}
                  </div>
                  <div className="truncate font-mono text-[10px] text-slate-400">
                    {s.receipt.detail ?? s.sub}
                  </div>
                </div>
              </div>

              <div className="flex shrink-0 items-center gap-1.5">
                {s.receipt.signature ? (
                  <a
                    href={explorerTxUrl(s.receipt.signature)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-2 py-1 font-mono text-[10px] font-semibold text-emerald-200 hover:bg-emerald-500/25"
                    title="View confirmed Devnet TX on Solana Explorer"
                  >
                    <span>TX {shortKey(s.receipt.signature, 4)}</span>
                    <ExternalLink className="h-2.5 w-2.5" />
                  </a>
                ) : (
                  <button
                    type="button"
                    onClick={s.onClick}
                    className={`rounded border px-2 py-1 font-mono text-[10px] font-semibold transition ${
                      s.receipt.completed
                        ? 'border-emerald-500/30 bg-emerald-500/10 text-emerald-300 hover:bg-emerald-500/20'
                        : 'border-violet-500/40 bg-violet-500/15 text-violet-200 hover:bg-violet-500/25'
                    }`}
                  >
                    {s.actionLabel}
                  </button>
                )}
              </div>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}
