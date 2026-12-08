import React from 'react';
import { ArrowDownRight, ShieldCheck } from 'lucide-react';
import { PROTOCOL_FACTS } from '@/data/frozenSnapshot';

interface HeroBandProps {
  onFocusTrade: () => void;
}

const PROOF_METRICS = [
  { value: '297 KB', label: 'Rust Binary' },
  { value: `${PROTOCOL_FACTS.totalVerifiedDevnetTxs}`, label: 'Devnet Txs' },
  { value: `${PROTOCOL_FACTS.tests.total}/${PROTOCOL_FACTS.tests.total}`, label: 'Tests Passed' },
  { value: '0 USDC', label: 'Vault Drift' },
] as const;

/**
 * Band 1 (layout signature: "100").
 * Tuned vertically so TopBar + HeroBand + the full primary WorkspaceBand
 * probability desk fit cleanly above the 1440x900 desktop fold.
 */
export const HeroBand: React.FC<HeroBandProps> = ({ onFocusTrade }) => {
  return (
    <section
      aria-label="Protocol overview"
      data-band-signature="100"
      className="bg-canvas anim-reveal"
    >
      <div className="mx-auto max-w-[1380px] px-4 md:px-7 pt-2.5 pb-2.5 md:pt-5 md:pb-5">
        <div className="flex flex-col xl:flex-row xl:items-end xl:justify-between gap-2.5 xl:gap-8">
          {/* Left: Commanding display headline + concise subtitle */}
          <div className="max-w-[820px] space-y-1.5 md:space-y-2">
            <h1
              style={{ textWrap: 'balance' }}
              className="font-display text-[24px] sm:text-[42px] lg:text-[52px] font-semibold leading-[1.07] lg:leading-[1.04] tracking-[-0.032em] text-ink"
            >
              Gaussian prediction markets and 5x perps, in native Solana Rust
            </h1>
            <p className="text-[12px] sm:text-[13px] md:text-[15px] text-muted leading-[1.38] md:leading-[1.45] max-w-[660px]">
              Dynamic liquidity curves shelter matched reserves before expiry while a damped oracle shields leveraged positions from brief flash spikes.
            </p>
          </div>

          {/* Right: Two crisp CTAs + monumental tabular proof strip separated by hairlines */}
          <div className="flex flex-col items-start xl:items-end gap-2 md:gap-3.5 shrink-0">
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                data-primary-cta="true"
                data-testid="hero-cta-trade"
                onClick={onFocusTrade}
                className="inline-flex items-center gap-2 h-9 md:h-10 px-4 rounded-[2px] bg-vermilion text-canvas text-[13px] font-semibold tracking-[-0.005em] hover:brightness-110 transition-all duration-150 ease-detent"
              >
                <span>Open Trade Desk</span>
                <ArrowDownRight className="w-4 h-4" />
              </button>
              <a
                href="#proof"
                data-testid="hero-cta-proof"
                className="inline-flex items-center gap-2 h-9 md:h-10 px-4 rounded-[2px] bg-surface-alt hover:bg-rule text-ink text-[13px] font-medium transition-colors duration-150 ease-detent"
              >
                <ShieldCheck className="w-4 h-4 text-cobalt" />
                <span>Verify Devnet Proof</span>
              </a>
            </div>

            <div className="grid grid-cols-4 gap-x-2 sm:gap-x-5 pt-0.5 w-full sm:w-auto">
              {PROOF_METRICS.map((item, i) => (
                <div
                  key={item.label}
                  data-kpi="true"
                  className={`flex flex-col ${
                    i > 0 ? 'pl-2 sm:pl-5 border-l border-rule' : ''
                  }`}
                >
                  <span className="tabular-nums-mono mono-unit-tight text-[13px] sm:text-[15px] md:text-[16px] font-semibold text-ink leading-tight whitespace-nowrap">
                    {item.value}
                  </span>
                  <span className="text-[12px] text-muted leading-tight mt-0.5 truncate">
                    {item.label}
                  </span>
                </div>
              ))}
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
