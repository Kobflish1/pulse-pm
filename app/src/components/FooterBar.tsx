import React from 'react';
import { ExternalLink } from 'lucide-react';
import { BrandMark } from './BrandMark';
import { PROTOCOL_FACTS, explorerAddressUrl } from '@/data/frozenSnapshot';

export const FooterBar: React.FC = () => {
  return (
    <footer className="bg-canvas border-t border-rule mt-12">
      <div className="mx-auto max-w-[1380px] px-4 md:px-7 py-8">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
          <div className="space-y-2 max-w-[540px]">
            <div className="flex items-center gap-2.5">
              <BrandMark size={20} />
              <span className="font-display text-[15px] font-semibold text-ink tracking-[-0.02em]">
                PulsePM
              </span>
              <span className="h-3 w-px bg-rule" aria-hidden="true" />
              <span className="text-[12px] text-muted">{PROTOCOL_FACTS.versionLabel}</span>
            </div>
            <p className="text-[12px] text-muted leading-relaxed">
              Running exclusively on Solana Devnet with simulated test-USDC ($0 mainnet funds at risk). Quotes execute against the deterministic fixed-point invariant matching the on-chain Rust program.
            </p>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 lg:flex lg:items-center gap-4 lg:gap-7 text-[12px]">
            <div className="flex flex-col gap-0.5">
              <span className="text-muted">Devnet Program ID</span>
              <a
                href={explorerAddressUrl(PROTOCOL_FACTS.programId)}
                target="_blank"
                rel="noreferrer"
                className="tabular-nums-mono text-ink hover:text-cobalt inline-flex items-center gap-1 transition-colors break-all"
              >
                <span>{PROTOCOL_FACTS.programId}</span>
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
            </div>

            <span className="hidden lg:inline-block h-7 w-px bg-rule" aria-hidden="true" />

            <div className="flex flex-col gap-0.5">
              <span className="text-muted">Verified Snapshot Slot</span>
              <span className="tabular-nums-mono text-ink">
                {PROTOCOL_FACTS.snapshotSlot.toLocaleString('en-US')}
              </span>
            </div>

            <span className="hidden lg:inline-block h-7 w-px bg-rule" aria-hidden="true" />

            <div className="flex flex-col gap-0.5">
              <span className="text-muted">Quick Links</span>
              <div className="flex items-center gap-3 text-ink">
                <a href="#trade" className="hover:text-vermilion transition-colors">
                  Trade
                </a>
                <a href="#lab" className="hover:text-vermilion transition-colors">
                  Lab
                </a>
                <a href="#perps" className="hover:text-vermilion transition-colors">
                  Perps
                </a>
                <a href="#blinks" className="hover:text-vermilion transition-colors">
                  Blinks
                </a>
                <a href="#proof" className="hover:text-vermilion transition-colors">
                  Proof
                </a>
              </div>
            </div>
          </div>
        </div>

        <div className="mt-6 pt-5 border-t border-rule flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 text-[12px] text-muted">
          <span>
            Open-source protocol specification. Local OFL typography: Space Grotesk, DM Sans, IBM Plex Mono.
          </span>
          <span>Spot candle source: Coinbase Exchange 96h public 1h series.</span>
        </div>
      </div>
    </footer>
  );
};
