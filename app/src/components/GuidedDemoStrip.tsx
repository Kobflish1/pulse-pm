import { useState } from 'react';
import {
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Circle,
  Compass,
  ExternalLink,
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
  const [collapsed, setCollapsed] = useState(false);

  const doneCount = [
    progress.step1Faucet.completed,
    progress.step2Trade.completed,
    progress.step3HarvestOrPyth.completed,
  ].filter(Boolean).length;

  const steps = [
    {
      num: '01',
      title: 'Mint $10k Test-USDC',
      sub: needsAtomicOnboarding
        ? 'Or bundled automatically on your first trade'
        : 'Instant Devnet faucet with zero bridging',
      receipt: progress.step1Faucet,
      actionLabel: progress.step1Faucet.completed ? 'Mint +10k' : 'Mint Now',
      onClick: onTriggerStep1,
    },
    {
      num: '02',
      title: 'Trade Dynamic Pool or 5x Perp',
      sub: 'EWMA flash-shielded mark and dual-price fill',
      receipt: progress.step2Trade,
      actionLabel: 'Open 5x Ticket',
      onClick: onTriggerStep2,
    },
    {
      num: '03',
      title: 'Share Blink or Harvest Yield',
      sub: 'Zero-impact LP cash stream and Actions link',
      receipt: progress.step3HarvestOrPyth,
      actionLabel: 'Share Blink',
      onClick: onTriggerStep3,
    },
  ];

  return (
    <section className="paper-sheet rounded-2xl px-4 py-3 sm:px-5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex flex-wrap items-center gap-2.5">
          <Compass className="h-4 w-4 shrink-0 text-atelier-emerald" />
          <h2 className="font-display text-base font-semibold tracking-tight text-ink-primary">
            15-Second {mode === 'LIVE_DEVNET' ? 'Live Devnet' : 'Interactive'} Walkthrough
          </h2>
          <span
            data-testid="demo-complete-pill"
            className="shrink-0 whitespace-nowrap rounded-full bg-atelier-emeraldTint px-2.5 py-0.5 font-mono text-xs font-semibold tabular-nums text-atelier-emerald"
          >
            {doneCount}/3 Complete
          </span>
        </div>

        <button
          type="button"
          onClick={() => setCollapsed((c) => !c)}
          className="inline-flex items-center gap-1 rounded-lg bg-linen-folio px-2.5 py-1 text-xs font-medium text-ink-muted transition hover:bg-linen-well hover:text-ink-primary"
        >
          <span>{collapsed ? 'Show Steps' : 'Hide Steps'}</span>
          {collapsed ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronUp className="h-3.5 w-3.5" />}
        </button>
      </div>

      {!collapsed && (
        <div className="mt-3 grid grid-cols-1 gap-2.5 md:grid-cols-3">
          {steps.map((s) => (
            <div
              key={s.num}
              className={`flex flex-wrap items-center justify-between gap-3 rounded-xl px-3.5 py-3 transition ${
                s.receipt.completed ? 'bg-atelier-emeraldTint' : 'folio-tray'
              }`}
            >
              <div className="flex min-w-0 flex-1 items-start gap-2.5">
                {s.receipt.completed ? (
                  <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-atelier-emerald" />
                ) : (
                  <Circle className="mt-0.5 h-4 w-4 shrink-0 text-ink-subtle" />
                )}
                <div className="min-w-0">
                  <div
                    data-step-title="true"
                    className="text-sm font-semibold leading-snug text-ink-primary"
                  >
                    <span className="mr-1.5 font-mono text-xs text-atelier-emerald">{s.num}</span>
                    {s.title}
                  </div>
                  <div className="mt-0.5 text-xs leading-snug text-ink-muted">
                    {s.receipt.detail ?? s.sub}
                  </div>
                </div>
              </div>

              <div className="shrink-0">
                {s.receipt.signature ? (
                  <a
                    href={explorerTxUrl(s.receipt.signature)}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 rounded-lg bg-atelier-emerald px-2.5 py-1.5 font-mono text-xs font-semibold text-linen-paper hover:bg-atelier-emeraldDeep"
                  >
                    <span>{shortKey(s.receipt.signature, 4)}</span>
                    <ExternalLink className="h-3 w-3" />
                  </a>
                ) : (
                  <button
                    type="button"
                    onClick={s.onClick}
                    className="rounded-lg bg-linen-paper px-3 py-1.5 text-xs font-semibold text-ink-primary shadow-sm ring-subtle transition hover:bg-atelier-emerald hover:text-linen-paper"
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
