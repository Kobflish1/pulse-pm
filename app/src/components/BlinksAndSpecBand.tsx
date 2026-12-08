import React, { useState } from 'react';
import { Check, Code2, Copy, ExternalLink, X } from 'lucide-react';
import {
  ACCOUNT_LAYOUT,
  BLINK_CHECKS,
  PROTOCOL_FACTS,
  SAMPLE_BLINK_RESPONSE,
} from '@/data/frozenSnapshot';

/**
 * Band 5 (layout signature: "25/25/25/25").
 * Four quiet architectural specification columns paired with an interactive
 * Solana Actions / Blinks unsigned transaction inspector.
 */
export const BlinksAndSpecBand: React.FC = () => {
  const [copied, setCopied] = useState(false);
  const [inspectorOpen, setInspectorOpen] = useState(false);

  const actionTradeUrl = `${PROTOCOL_FACTS.actionsPublicUrl}/api/actions/trade?market=0&mode=spot&outcome=yes&usd=100`;

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(PROTOCOL_FACTS.actionsPublicUrl);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    } catch {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1800);
    }
  };

  return (
    <section
      id="blinks"
      aria-label="Solana Blinks and Protocol Specification"
      data-band-signature="25/25/25/25"
      className="bg-canvas pt-14 md:pt-16"
    >
      <div className="mx-auto max-w-[1380px] px-4 md:px-7 space-y-5">
        <div className="flex flex-col lg:flex-row lg:items-end lg:justify-between gap-4">
          <div className="max-w-[660px] space-y-1.5">
            <span className="text-[13px] font-medium text-vermilion">
              Solana Blinks &amp; architecture
            </span>
            <h2 className="font-display text-[28px] md:text-[34px] font-semibold tracking-[-0.025em] text-ink leading-[1.12]">
              One-signature Solana Blinks &amp; fixed-point core
            </h2>
            <p className="text-[14px] text-muted leading-relaxed">
              Share any active market directly across wallets and feeds via Solana Actions v2.2.1. Each request builds a compact unsigned Devnet transaction guarded by a 16 KB payload ceiling.
            </p>
          </div>

          {/* Interactive Actions URL Controls */}
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              data-testid="blinks-copy-btn"
              onClick={handleCopy}
              className="inline-flex items-center gap-2 h-9 px-3.5 rounded-[2px] bg-surface-alt hover:bg-rule text-ink text-[12px] font-medium transition-colors duration-150 ease-detent"
            >
              {copied ? (
                <>
                  <Check className="w-3.5 h-3.5 text-cobalt" />
                  <span>Endpoint Copied</span>
                </>
              ) : (
                <>
                  <Copy className="w-3.5 h-3.5 text-muted" />
                  <span>Copy Action URL</span>
                </>
              )}
            </button>
            <button
              type="button"
              data-testid="blinks-inspect-btn"
              onClick={() => setInspectorOpen((prev) => !prev)}
              className={`inline-flex items-center gap-2 h-9 px-3.5 rounded-[2px] text-[12px] font-semibold transition-all duration-150 ease-detent ${
                inspectorOpen
                  ? 'bg-cobalt text-canvas'
                  : 'bg-vermilion text-canvas hover:brightness-110'
              }`}
            >
              <Code2 className="w-3.5 h-3.5" />
              <span>{inspectorOpen ? 'Hide Payload' : 'Inspect Action JSON'}</span>
            </button>
          </div>
        </div>

        {/* Live Actions Endpoint Readout Strip */}
        <div className="hairline-grid grid grid-cols-1 p-[1px] rounded-[2px]">
          <div className="bg-surface px-4 py-3.5 md:px-6 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-3">
            <div className="min-w-0 space-y-0.5">
              <div className="text-[12px] text-muted">
                Live HTTPS Actions Worker (v{PROTOCOL_FACTS.actionsVersion}, 8/8 checks passed)
              </div>
              <a
                href={PROTOCOL_FACTS.actionsPublicUrl}
                target="_blank"
                rel="noreferrer"
                className="tabular-nums-mono text-[13px] text-ink hover:text-cobalt inline-flex items-center gap-1.5 break-all transition-colors"
              >
                <span>{PROTOCOL_FACTS.actionsPublicUrl}</span>
                <ExternalLink className="w-3.5 h-3.5 shrink-0" />
              </a>
            </div>

            <div className="flex flex-wrap items-center gap-5 text-[12px] shrink-0">
              <div>
                <div className="text-muted">Atomic Spot Tx</div>
                <div className="tabular-nums-mono text-[15px] font-semibold text-ink">369 B</div>
              </div>
              <span className="h-6 w-px bg-rule hidden sm:inline-block" aria-hidden="true" />
              <div>
                <div className="text-muted">5x Perp Tx</div>
                <div className="tabular-nums-mono text-[15px] font-semibold text-ink">357 B</div>
              </div>
              <span className="h-6 w-px bg-rule hidden sm:inline-block" aria-hidden="true" />
              <div>
                <div className="text-muted">Body Limit</div>
                <div className="tabular-nums-mono text-[15px] font-semibold text-cobalt">
                  16 KB (413)
                </div>
              </div>
            </div>
          </div>

          {/* Expandable Action JSON & Verified HTTP Checks */}
          {inspectorOpen ? (
            <div
              data-testid="blinks-inspector-panel"
              className="bg-canvas p-4 md:p-6 grid grid-cols-1 lg:grid-cols-2 gap-6 anim-confirm"
            >
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h3 className="font-display text-[14px] font-semibold text-ink">
                    Verified Worker Checks
                  </h3>
                  <button
                    type="button"
                    aria-label="Close inspector"
                    onClick={() => setInspectorOpen(false)}
                    className="text-muted hover:text-ink p-1 lg:hidden"
                  >
                    <X className="w-4 h-4" />
                  </button>
                </div>
                <div className="space-y-2">
                  {BLINK_CHECKS.map((row) => (
                    <div
                      key={`${row.method}-${row.endpoint}`}
                      className="bg-surface px-3.5 py-2.5 rounded-[2px] flex flex-col gap-1"
                    >
                      <div className="flex items-center justify-between gap-2 text-[12px]">
                        <span className="font-medium text-ink break-all">
                          <span className="text-vermilion mr-1.5">{row.method}</span>
                          {row.endpoint}
                        </span>
                        <span className="tabular-nums-mono text-cobalt shrink-0">
                          {row.status}
                        </span>
                      </div>
                      <p className="text-[12px] text-muted">{row.payloadNote}</p>
                    </div>
                  ))}
                </div>
              </div>

              <div className="space-y-3 min-w-0">
                <div className="flex items-center justify-between gap-2">
                  <h3 className="font-display text-[14px] font-semibold text-ink">
                    GET /api/actions/trade Response
                  </h3>
                  <a
                    href={actionTradeUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="text-[12px] text-cobalt hover:underline inline-flex items-center gap-1"
                  >
                    <span>Open live URL</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
                <pre className="bg-surface p-3.5 rounded-[2px] text-[12px] text-ink/90 overflow-x-auto leading-relaxed font-mono max-h-[300px]">
                  {JSON.stringify(SAMPLE_BLINK_RESPONSE, null, 2)}
                </pre>
              </div>
            </div>
          ) : null}

          {/* Subtle full-bleed architectural 3D hardware plate (uncropped bell apex) */}
          <figure className="relative overflow-hidden">
            <div
              className="w-full flex items-center justify-center"
              style={{
                background:
                  'linear-gradient(to bottom, #020202 0%, #050506 66%, #1D1D1E 100%)',
              }}
            >
              <img
                src="./brand/gaussian-instrument.webp"
                alt="Machined Gaussian liquidity instrument illustrating active reserve plates, vermilion implied probability meridian, and cobalt equilibrium rail"
                width={1600}
                height={900}
                loading="eager"
                decoding="async"
                className="aspect-video h-[200px] sm:h-[290px] lg:h-[400px] w-auto max-w-full object-cover object-center block"
                style={{
                  maskImage:
                    'linear-gradient(to right, transparent 0%, #000 12%, #000 88%, transparent 100%)',
                  WebkitMaskImage:
                    'linear-gradient(to right, transparent 0%, #000 12%, #000 88%, transparent 100%)',
                }}
              />
            </div>
            <figcaption className="bg-surface px-4 py-2.5 md:px-6 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1 text-[12px]">
              <span className="font-medium text-ink">Gaussian liquidity instrument</span>
              <span className="text-muted">
                Active reserve plates withdraw toward the axial vault before expiry while the vermilion meridian tracks live spot probability.
              </span>
            </figcaption>
          </figure>

          {/* 4 Quiet Architectural Columns (25 / 25 / 25 / 25) */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 hairline-grid">
            {/* Column 1: Binary & Accounts */}
            <div className="bg-surface p-5 md:p-6 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <span className="text-[12px] text-muted font-medium">Binary &amp; accounts</span>
                <div className="tabular-nums-mono text-[26px] font-semibold text-ink tracking-[-0.025em] leading-none">
                  297,096 B
                </div>
                <p className="text-[13px] text-muted leading-relaxed">
                  Native Solana program compiled without Anchor under a 327,680 B ceiling. Five fixed accounts total 905 bytes across 17 instructions.
                </p>
              </div>
              <dl className="space-y-1.5 text-[12px]">
                {ACCOUNT_LAYOUT.map((acc) => (
                  <div key={acc.name} className="flex items-center justify-between gap-2">
                    <dt className="text-muted">{acc.name}</dt>
                    <dd className="tabular-nums-mono text-ink">{acc.bytes} B</dd>
                  </div>
                ))}
              </dl>
            </div>

            {/* Column 2: Pure Rust Safety */}
            <div className="bg-surface p-5 md:p-6 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <span className="text-[12px] text-muted font-medium">Pure Rust safety</span>
                <div className="tabular-nums-mono text-[26px] font-semibold text-ink tracking-[-0.025em] leading-none">
                  0 Floats
                </div>
                <p className="text-[13px] text-muted leading-relaxed">
                  Exact binary fixed-point arithmetic using checked integer division throughout. Static hygiene scans verify zero unsafe shortcuts.
                </p>
              </div>
              <dl className="space-y-1.5 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Floating-point ops</dt>
                  <dd className="tabular-nums-mono text-cobalt">0</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Panics / unwraps</dt>
                  <dd className="tabular-nums-mono text-cobalt">0</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Unsafe Rust blocks</dt>
                  <dd className="tabular-nums-mono text-cobalt">0</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Decode errors (SBF)</dt>
                  <dd className="tabular-nums-mono text-cobalt">0 / 24</dd>
                </div>
              </dl>
            </div>

            {/* Column 3: Dynamic Fees */}
            <div className="bg-surface p-5 md:p-6 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <span className="text-[12px] text-muted font-medium">Dynamic fees</span>
                <div className="tabular-nums-mono text-[26px] font-semibold text-vermilion tracking-[-0.025em] leading-none">
                  20 to 150 bps
                </div>
                <p className="text-[13px] text-muted leading-relaxed">
                  Spot pools charge a calm 20 bps base fee at equilibrium and automatically raise fees when informed flow diverges from the damped oracle.
                </p>
              </div>
              <dl className="space-y-1.5 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Toxicity surcharge</dt>
                  <dd className="tabular-nums-mono text-ink">0 to 100 bps</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Expiry gamma fee</dt>
                  <dd className="tabular-nums-mono text-ink">0 to 30 bps</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">LP / Insurance split</dt>
                  <dd className="tabular-nums-mono text-ink">80% / 20%</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Perp skew rebate</dt>
                  <dd className="tabular-nums-mono text-cobalt">5 bps vs 10 bps</dd>
                </div>
              </dl>
            </div>

            {/* Column 4: Solvency & ADL */}
            <div className="bg-surface p-5 md:p-6 flex flex-col justify-between gap-5">
              <div className="space-y-2">
                <span className="text-[12px] text-muted font-medium">Solvency &amp; ADL</span>
                <div className="tabular-nums-mono text-[26px] font-semibold text-cobalt tracking-[-0.025em] leading-none">
                  0 USDC Drift
                </div>
                <p className="text-[13px] text-muted leading-relaxed">
                  Isolated spot collateral and perpetual margin ledgers reconcile exactly after every trade, keeper liquidation, settlement, and payout claim.
                </p>
              </div>
              <dl className="space-y-1.5 text-[12px]">
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Insurance reserve</dt>
                  <dd className="tabular-nums-mono text-ink">$100,000</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Auto-deleverage floor</dt>
                  <dd className="tabular-nums-mono text-ink">$20,000</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Funding rate cap</dt>
                  <dd className="tabular-nums-mono text-ink">+/-50 bps/hr</dd>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <dt className="text-muted">Post-claim M3 vault</dt>
                  <dd className="tabular-nums-mono text-cobalt">$0.00</dd>
                </div>
              </dl>
            </div>
          </div>
        </div>
      </div>
    </section>
  );
};
