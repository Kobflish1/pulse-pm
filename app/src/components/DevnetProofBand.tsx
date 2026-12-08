import React, { useMemo, useState } from 'react';
import { CheckCircle2, ExternalLink } from 'lucide-react';
import {
  PROTOCOL_FACTS,
  VERIFIED_EVENTS,
  VERIFIED_RECEIPTS,
  explorerAddressUrl,
  explorerTxUrl,
  type VerifiedReceipt,
} from '@/data/frozenSnapshot';
import { fmtInt, fmtPct, fmtUsd, shortHash } from '@/lib/formatters';
import { SegmentedPicker } from './SegmentedPicker';

const TEST_SUITES = [
  { label: 'Rust Program Core', passed: 32, total: 32, note: 'Incl. 10 exploit proofs' },
  { label: 'TypeScript SDK Parity', passed: 47, total: 47, note: 'Exact fixed-point mirror' },
  { label: 'Solana Actions Worker', passed: 9, total: 9, note: 'HTTP 413 guard & tx sizes' },
  { label: 'Keeper Automation', passed: 8, total: 8, note: 'Liquidation & multi-round ADL' },
] as const;

const EXPLOIT_ASSERTIONS = [
  'AdlModeActive (6036)',
  'ProtocolPaused (6034)',
  'MarketExpired (6032)',
  '24h Pyth Lock (6039)',
  'Losers Not Swept (6044)',
] as const;

/**
 * Band 6 (layout signature: "50/50").
 * Live Pyth SOL/USD settlement proof + 96/96 deterministic test breakdown on
 * the left; filterable verified Devnet receipt & binary event ledger on the right.
 */
export const DevnetProofBand: React.FC = () => {
  const [ledgerView, setLedgerView] = useState<'receipts' | 'events'>('receipts');
  const [categoryFilter, setCategoryFilter] = useState<'all' | VerifiedReceipt['category']>('all');

  const filteredReceipts = useMemo(() => {
    if (categoryFilter === 'all') return VERIFIED_RECEIPTS;
    return VERIFIED_RECEIPTS.filter((r) => r.category === categoryFilter);
  }, [categoryFilter]);

  const proof = PROTOCOL_FACTS.pythProof;

  return (
    <section
      id="proof"
      aria-label="Live Pyth Settlement and Verified Devnet Ledger"
      data-band-signature="50/50"
      className="bg-canvas pt-14 md:pt-16"
    >
      <div className="mx-auto max-w-[1380px] px-4 md:px-7 space-y-5">
        <div className="max-w-[700px] space-y-1.5">
          <span className="text-[13px] font-medium text-cobalt">
            On-chain verification
          </span>
          <h2 className="font-display text-[28px] md:text-[34px] font-semibold tracking-[-0.025em] text-ink leading-[1.12]">
            Live Pyth settlement &amp; verified Devnet ledger
          </h2>
          <p className="text-[14px] text-muted leading-relaxed">
            Every transaction signature, slot number, compute cost, and structured binary event below is recorded from the live Solana Devnet deployment (29 total transactions including program deploy).
          </p>
        </div>

        {/* 50 / 50 Split */}
        <div className="hairline-grid grid grid-cols-1 lg:grid-cols-2 p-[1px] rounded-[2px]">
          {/* LEFT 50%: Pyth Settlement Proof + 96/96 Test Suite Breakdown */}
          <div className="hairline-grid grid grid-cols-1">
            {/* Pyth Proof Block */}
            <div className="bg-surface p-5 md:p-6 space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                  <div className="inline-flex items-center gap-1.5 text-[12px] font-medium text-cobalt">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    <span>Verified Pyth Settlement — Market 3</span>
                  </div>
                  <h3 className="font-display text-[22px] font-semibold text-ink tracking-[-0.02em]">
                    {proof.symbol} Resolved YES
                  </h3>
                </div>
                <div className="bg-surface-alt px-3 py-1.5 rounded-[2px] text-right">
                  <div className="text-[12px] text-muted">Pyth SOL/USD</div>
                  <div className="tabular-nums-mono text-[18px] font-semibold text-ink">
                    $56.92
                  </div>
                </div>
              </div>

              <p className="text-[13px] text-muted leading-relaxed">
                Settled at exact feed price{' '}
                <span className="tabular-nums-mono text-ink">$56.920352</span> against the{' '}
                <span className="tabular-nums-mono text-ink">$51.00</span> binary strike. Winning YES claims emptied the market vault to exactly $0.00.
              </p>

              <div className="grid grid-cols-2 sm:grid-cols-4 gap-3 bg-canvas p-3.5 rounded-[2px] text-[12px]">
                <div>
                  <div className="text-muted">Pyth Slot</div>
                  <div className="tabular-nums-mono text-ink font-medium mt-0.5">
                    {fmtInt(proof.pythPostedSlot)}
                  </div>
                </div>
                <div>
                  <div className="text-muted">Settled Slot</div>
                  <div className="tabular-nums-mono text-ink font-medium mt-0.5">
                    {fmtInt(proof.settlementSlot)}
                  </div>
                </div>
                <div>
                  <div className="text-muted">Resolve CU</div>
                  <div className="tabular-nums-mono text-vermilion font-medium mt-0.5">
                    {fmtInt(proof.settlementCu)}
                  </div>
                </div>
                <div>
                  <div className="text-muted">Claim CU</div>
                  <div className="tabular-nums-mono text-ink font-medium mt-0.5">
                    {fmtInt(proof.claimCu)}
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12px]">
                <a
                  href={explorerTxUrl(proof.signature)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-cobalt hover:underline inline-flex items-center gap-1 font-medium"
                >
                  <span>Settlement Tx ({shortHash(proof.signature, 5, 4)})</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
                <a
                  href={explorerTxUrl(proof.claimSignature)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-ink hover:text-cobalt inline-flex items-center gap-1 transition-colors"
                >
                  <span>Payout Claim Tx</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
                <a
                  href={explorerAddressUrl(proof.marketPda)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-muted hover:text-ink inline-flex items-center gap-1 transition-colors"
                >
                  <span>Market Account</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
                <a
                  href={explorerAddressUrl(proof.pythPda)}
                  target="_blank"
                  rel="noreferrer"
                  className="text-muted hover:text-ink inline-flex items-center gap-1 transition-colors"
                >
                  <span>Pyth SOL Feed</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>

            {/* 96/96 Deterministic Test Suite Breakdown */}
            <div className="bg-surface p-5 md:p-6 space-y-4">
              <div className="flex items-baseline justify-between gap-2">
                <h3 className="font-display text-[17px] font-semibold text-ink tracking-[-0.015em]">
                  Deterministic Test Verification
                </h3>
                <span className="tabular-nums-mono text-[14px] font-semibold text-cobalt">
                  96 / 96 PASS
                </span>
              </div>

              <div className="space-y-3">
                {TEST_SUITES.map((s) => (
                  <div key={s.label} className="space-y-1">
                    <div className="flex items-baseline justify-between gap-2 text-[12px]">
                      <span className="text-ink font-medium">{s.label}</span>
                      <div className="flex items-baseline gap-2.5">
                        <span className="hidden sm:inline text-muted">{s.note}</span>
                        <span className="tabular-nums-mono text-ink font-medium">
                          {s.passed}/{s.total}
                        </span>
                      </div>
                    </div>
                    <div className="h-[4px] w-full bg-canvas rounded-[1px] overflow-hidden">
                      <div
                        className="h-full bg-cobalt anim-bar"
                        style={{ width: `${(s.passed / s.total) * 100}%` }}
                      />
                    </div>
                  </div>
                ))}
              </div>

              <div className="bg-canvas rounded-[2px] p-3.5 space-y-2">
                <div className="flex items-center justify-between text-[12px]">
                  <span className="text-muted font-medium">
                    Agave SBF Negative Exploit Assertions
                  </span>
                  <span className="tabular-nums-mono text-vermilion font-medium">
                    5 / 5 Rejected
                  </span>
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {EXPLOIT_ASSERTIONS.map((label) => (
                    <span
                      key={label}
                      className="bg-surface-alt text-muted text-[12px] px-2 py-0.5 rounded-[2px]"
                    >
                      {label}
                    </span>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* RIGHT 50%: Scrollable Filterable Verified Devnet Receipt Ledger */}
          <div className="bg-surface p-5 md:p-6 flex flex-col gap-4 min-w-0">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
              <div>
                <h3 className="font-display text-[17px] font-semibold text-ink tracking-[-0.015em]">
                  Devnet Transaction Ledger
                </h3>
                <p className="text-[12px] text-muted mt-0.5">
                  28 confirmed receipts + program deploy (8 decoded binary events)
                </p>
              </div>
              <div className="w-full sm:w-[215px] shrink-0">
                <SegmentedPicker
                  ariaLabel="Ledger view mode"
                  size="sm"
                  value={ledgerView}
                  onChange={setLedgerView}
                  testId="ledger-view-picker"
                  options={[
                    { value: 'receipts', label: 'Receipts (28)', accent: 'ink' },
                    { value: 'events', label: 'Events (8)', accent: 'vermilion' },
                  ]}
                />
              </div>
            </div>

            {ledgerView === 'receipts' ? (
              <>
                <div className="flex flex-wrap gap-1.5">
                  {(
                    [
                      { key: 'all', label: 'All (28)' },
                      { key: 'trade', label: 'Trades' },
                      { key: 'settlement', label: 'Settlement' },
                      { key: 'keeper', label: 'Keeper Cranks' },
                      { key: 'setup', label: 'Market Setup' },
                    ] as const
                  ).map((f) => {
                    const active = categoryFilter === f.key;
                    return (
                      <button
                        key={f.key}
                        type="button"
                        onClick={() => setCategoryFilter(f.key)}
                        className={`h-7 px-2.5 rounded-[2px] text-[12px] font-medium transition-colors duration-150 ease-detent ${
                          active
                            ? 'bg-surface-alt text-ink'
                            : 'bg-canvas text-muted hover:text-ink'
                        }`}
                      >
                        {f.label}
                      </button>
                    );
                  })}
                </div>

                <div
                  data-fade-mask="true"
                  className="ledger-scroll-mask max-h-[430px] overflow-y-auto pr-1 space-y-1.5 pb-10"
                >
                  {filteredReceipts.map((r) => (
                    <a
                      key={r.id}
                      href={r.explorerUrl}
                      target="_blank"
                      rel="noreferrer"
                      className="group flex items-start justify-between gap-3 bg-canvas hover:bg-surface-alt px-3.5 py-2.5 rounded-[2px] transition-colors duration-150 ease-detent"
                    >
                      <div className="min-w-0 space-y-0.5">
                        <div className="flex flex-wrap items-center gap-2 text-[13px]">
                          <span className="font-medium text-ink group-hover:text-vermilion transition-colors">
                            {r.action}
                          </span>
                          <span className="text-[12px] text-cobalt font-medium">
                            {r.marketLabel}
                          </span>
                        </div>
                        <p className="text-[12px] text-muted truncate">{r.detail}</p>
                        <div className="sm:hidden tabular-nums-mono text-[12px] text-muted">
                          Slot {fmtInt(r.slot)}
                        </div>
                      </div>
                      <div className="text-right shrink-0 space-y-0.5">
                        <div className="tabular-nums-mono text-[12px] text-ink inline-flex items-center gap-1">
                          <span>{fmtInt(r.computeUnits)} CU</span>
                          <ExternalLink className="w-3 h-3 text-muted group-hover:text-cobalt" />
                        </div>
                        <div className="tabular-nums-mono text-[12px] text-muted flex items-center justify-end gap-2">
                          <span className="hidden sm:inline">Slot {fmtInt(r.slot)}</span>
                          <span
                            className="hidden sm:inline-block h-2.5 w-px bg-rule"
                            aria-hidden="true"
                          />
                          <span>{shortHash(r.signature, 4, 4)}</span>
                        </div>
                      </div>
                    </a>
                  ))}
                </div>
              </>
            ) : (
              <div
                data-fade-mask="true"
                className="ledger-scroll-mask max-h-[468px] overflow-y-auto pr-1 space-y-1.5 pb-10"
              >
                {VERIFIED_EVENTS.map((ev) => (
                  <a
                    key={ev.signature}
                    href={explorerTxUrl(ev.signature)}
                    target="_blank"
                    rel="noreferrer"
                    className="group flex items-center justify-between gap-3 bg-canvas hover:bg-surface-alt px-3.5 py-3 rounded-[2px] transition-colors duration-150 ease-detent"
                  >
                    <div className="min-w-0 space-y-0.5">
                      <div className="flex items-center gap-2 text-[13px]">
                        <span
                          className={`font-semibold ${
                            ev.kind === 'resolve'
                              ? 'text-cobalt'
                              : ev.kind === 'perp'
                                ? 'text-ink'
                                : 'text-vermilion'
                          }`}
                        >
                          {ev.sideLabel}
                        </span>
                        <span className="text-[12px] text-muted">Market #{ev.marketId}</span>
                      </div>
                      <div className="text-[12px] text-muted">
                        Spot{' '}
                        <span className="tabular-nums-mono text-ink">
                          {fmtPct(ev.spotProb, 2)}
                        </span>{' '}
                        / Oracle{' '}
                        <span className="tabular-nums-mono text-cobalt">
                          {fmtPct(ev.ewmaProb, 2)}
                        </span>
                      </div>
                    </div>
                    <div className="text-right shrink-0 space-y-0.5">
                      <div className="tabular-nums-mono text-[13px] text-ink font-medium inline-flex items-center gap-1">
                        <span>{fmtUsd(ev.notionalUsd, 2)}</span>
                        <ExternalLink className="w-3 h-3 text-muted group-hover:text-cobalt" />
                      </div>
                      <div className="tabular-nums-mono text-[12px] text-muted">
                        Slot {fmtInt(ev.slot)}
                      </div>
                    </div>
                  </a>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
};
