import React, { useEffect, useState } from 'react';
import { Wallet, X, ExternalLink, Check, Menu } from 'lucide-react';
import { BrandMark } from './BrandMark';
import {
  MARKETS,
  PROTOCOL_FACTS,
  explorerAddressUrl,
  type MarketDefinition,
} from '@/data/frozenSnapshot';
import { fmtPct, shortHash } from '@/lib/formatters';

interface TopBarProps {
  activeMarket: MarketDefinition;
  walletAddress: string | null;
  walletDrawerOpen: boolean;
  onSelectMarket: (marketId: number) => void;
  onToggleWalletDrawer: (open: boolean) => void;
  onConnectDemoWallet: (provider: 'phantom' | 'solflare' | 'devnet-preview') => void;
  onDisconnectWallet: () => void;
}

/**
 * Single-row architectural header (60px desktop, 56px mobile).
 * Holds strictly 4 visible interactive controls on desktop (3 anchor links +
 * 1 wallet/session trigger) and 2 controls on mobile (wallet + restrained menu toggle).
 */
export const TopBar: React.FC<TopBarProps> = ({
  activeMarket,
  walletAddress,
  walletDrawerOpen,
  onSelectMarket,
  onToggleWalletDrawer,
  onConnectDemoWallet,
  onDisconnectWallet,
}) => {
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false);

  useEffect(() => {
    if (!mobileMenuOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setMobileMenuOpen(false);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [mobileMenuOpen]);

  return (
    <>
      <header className="sticky top-0 z-40 h-[56px] md:h-[60px] bg-canvas/95 backdrop-blur-sm border-b border-rule">
        <div className="mx-auto flex h-full max-w-[1380px] items-center justify-between px-4 md:px-7">
          {/* Left: Brand mark + wordmark + quiet network label */}
          <div className="flex items-center gap-3 min-w-0">
            <div
              onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
              className="flex items-center gap-2.5 cursor-pointer select-none"
            >
              <BrandMark size={26} />
              <span className="font-display text-[17px] font-semibold tracking-[-0.025em] text-ink">
                PulsePM
              </span>
            </div>
            <span className="hidden sm:inline-block h-3.5 w-px bg-rule" aria-hidden="true" />
            <span className="hidden sm:inline text-[12px] text-muted tracking-[0.02em]">
              Solana Devnet
            </span>
          </div>

          {/* Center: Quiet inline section navigation (3 visible links on desktop) */}
          <nav
            aria-label="Primary sections"
            className="hidden md:flex items-center gap-7 text-[13px] font-medium text-muted"
          >
            <a
              href="#trade"
              className="hover:text-ink transition-colors duration-150 ease-detent py-1"
            >
              Trade Desk
            </a>
            <a
              href="#lab"
              className="hover:text-ink transition-colors duration-150 ease-detent py-1"
            >
              Gaussian Lab &amp; Perps
            </a>
            <a
              href="#proof"
              className="hover:text-ink transition-colors duration-150 ease-detent py-1"
            >
              Devnet Proof
            </a>
          </nav>

          {/* Right: Quiet active-market readout + Wallet/Session button + Mobile menu button */}
          <div className="flex items-center gap-2 md:gap-3">
            <div className="hidden lg:flex items-center gap-2 bg-surface px-3 h-8 rounded-[2px] text-[12px]">
              <span className="text-muted font-medium">{activeMarket.symbol}</span>
              <span className="h-3 w-px bg-rule" aria-hidden="true" />
              <span className="tabular-nums-mono text-ink font-medium">
                {fmtPct(activeMarket.spotProb, 1)}
              </span>
            </div>

            <button
              type="button"
              data-testid="topbar-wallet-btn"
              onClick={() => {
                setMobileMenuOpen(false);
                onToggleWalletDrawer(true);
              }}
              className="flex items-center gap-2 h-8 md:h-9 px-3 md:px-3.5 rounded-[2px] bg-surface-alt hover:bg-rule text-ink text-[12px] md:text-[13px] font-medium transition-colors duration-150 ease-detent whitespace-nowrap"
            >
              <Wallet className="w-3.5 h-3.5 text-vermilion shrink-0" />
              <span>
                {walletAddress ? shortHash(walletAddress, 4, 4) : 'Connect Wallet'}
              </span>
            </button>

            <button
              type="button"
              data-testid="topbar-mobile-menu-btn"
              aria-label={mobileMenuOpen ? 'Close navigation menu' : 'Open navigation menu'}
              aria-expanded={mobileMenuOpen}
              aria-controls="mobile-nav-drawer"
              onClick={() => {
                onToggleWalletDrawer(false);
                setMobileMenuOpen((prev) => !prev);
              }}
              className="md:hidden inline-flex items-center justify-center w-8 h-8 rounded-[2px] bg-surface-alt hover:bg-rule text-ink transition-colors duration-150 ease-detent shrink-0"
            >
              {mobileMenuOpen ? <X className="w-4 h-4" /> : <Menu className="w-4 h-4" />}
            </button>
          </div>
        </div>
      </header>

      {/* Expandable Mobile Section Navigation Drawer (< md) */}
      {mobileMenuOpen ? (
        <div
          className="fixed inset-0 top-[56px] z-40 md:hidden bg-canvas/70 backdrop-blur-[2px]"
          onClick={() => setMobileMenuOpen(false)}
        >
          <nav
            id="mobile-nav-drawer"
            aria-label="Mobile sections"
            onClick={(e) => e.stopPropagation()}
            className="bg-surface border-b border-rule px-4 py-3 anim-confirm"
          >
            <div className="hairline-grid grid grid-cols-1 p-[1px] rounded-[2px]">
              {[
                { label: 'Trade Desk', href: '#trade', detail: 'Spot Gaussian & 5x perp' },
                { label: 'Gaussian Lab & Perps', href: '#lab', detail: 'LVR decay & EWMA shield' },
                { label: 'Devnet Proof', href: '#proof', detail: 'Pyth settlement & ledger' },
              ].map((item) => (
                <a
                  key={item.href}
                  href={item.href}
                  onClick={() => setMobileMenuOpen(false)}
                  className="flex items-center justify-between bg-canvas hover:bg-surface-alt px-3.5 py-3 text-[13px] font-medium text-ink transition-colors duration-150 ease-detent"
                >
                  <span>{item.label}</span>
                  <span className="text-[12px] text-muted font-normal">{item.detail}</span>
                </a>
              ))}
            </div>
          </nav>
        </div>
      ) : null}

      {/* Slide-over Devnet Wallet & Quick Market Drawer */}
      {walletDrawerOpen ? (
        <div
          className="fixed inset-0 z-50 flex justify-end bg-canvas/75 backdrop-blur-[2px]"
          onClick={() => onToggleWalletDrawer(false)}
        >
          <aside
            role="dialog"
            aria-modal="true"
            aria-label="Solana Devnet Session"
            onClick={(e) => e.stopPropagation()}
            className="w-full max-w-[380px] h-full bg-surface border-l border-rule p-6 flex flex-col justify-between anim-needle overflow-y-auto"
          >
            <div className="space-y-6">
              <div className="flex items-center justify-between">
                <div>
                  <h2 className="font-display text-[18px] font-semibold text-ink tracking-[-0.02em]">
                    Devnet Session
                  </h2>
                  <p className="text-[12px] text-muted mt-0.5">
                    Zero mainnet funds at risk. Test-USDC only.
                  </p>
                </div>
                <button
                  type="button"
                  aria-label="Close session drawer"
                  onClick={() => onToggleWalletDrawer(false)}
                  className="p-1.5 rounded-[2px] bg-surface-alt text-muted hover:text-ink"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>

              <div className="space-y-2">
                <p className="text-[12px] font-medium text-muted">Wallet Signer</p>
                {walletAddress ? (
                  <div className="bg-surface-alt p-3.5 rounded-[2px] space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="text-[12px] text-cobalt font-medium flex items-center gap-1.5">
                        <Check className="w-3.5 h-3.5" /> Connected (Devnet)
                      </span>
                      <span className="tabular-nums-mono text-[12px] text-ink">
                        $10,000.00 test-USDC
                      </span>
                    </div>
                    <p className="tabular-nums-mono text-[12px] text-muted break-all">
                      {walletAddress}
                    </p>
                    <button
                      type="button"
                      onClick={onDisconnectWallet}
                      className="w-full h-8 rounded-[2px] bg-canvas text-ink text-[12px] font-medium hover:bg-rule transition-colors"
                    >
                      Disconnect
                    </button>
                  </div>
                ) : (
                  <div className="hairline-grid grid grid-cols-1 rounded-[2px] overflow-hidden">
                    <button
                      type="button"
                      onClick={() => onConnectDemoWallet('phantom')}
                      className="flex items-center justify-between bg-surface-alt hover:bg-rule px-3.5 py-3 text-left transition-colors"
                    >
                      <span className="text-[13px] font-medium text-ink">Phantom Wallet</span>
                      <span className="text-[12px] text-muted">Devnet</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onConnectDemoWallet('solflare')}
                      className="flex items-center justify-between bg-surface-alt hover:bg-rule px-3.5 py-3 text-left transition-colors"
                    >
                      <span className="text-[13px] font-medium text-ink">Solflare Wallet</span>
                      <span className="text-[12px] text-muted">Devnet</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => onConnectDemoWallet('devnet-preview')}
                      className="flex items-center justify-between bg-surface-alt hover:bg-rule px-3.5 py-3 text-left transition-colors"
                    >
                      <span className="text-[13px] font-medium text-ink">
                        Simulate Devnet Signer
                      </span>
                      <span className="text-[12px] text-vermilion font-medium">Read-only</span>
                    </button>
                  </div>
                )}
              </div>

              <div className="space-y-2">
                <p className="text-[12px] font-medium text-muted">Jump to Market</p>
                <div className="hairline-grid grid grid-cols-1 rounded-[2px] overflow-hidden">
                  {MARKETS.map((m) => {
                    const active = m.marketId === activeMarket.marketId;
                    return (
                      <button
                        key={m.marketId}
                        type="button"
                        onClick={() => {
                          onSelectMarket(m.marketId);
                          onToggleWalletDrawer(false);
                        }}
                        className={`flex items-center justify-between px-3.5 py-2.5 text-left transition-colors ${
                          active
                            ? 'bg-surface-alt text-ink'
                            : 'bg-canvas hover:bg-surface-alt text-muted hover:text-ink'
                        }`}
                      >
                        <div>
                          <div className="text-[13px] font-medium text-ink">{m.symbol}</div>
                          <div className="text-[12px] text-muted">{m.expiryLabel}</div>
                        </div>
                        <span
                          className={`tabular-nums-mono text-[13px] font-medium ${
                            m.status === 'settled_yes' ? 'text-cobalt' : 'text-vermilion'
                          }`}
                        >
                          {fmtPct(m.spotProb, 1)}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              <div className="space-y-2 md:hidden">
                <p className="text-[12px] font-medium text-muted">Sections</p>
                <div className="grid grid-cols-2 gap-2">
                  {[
                    { label: 'Trade Desk', href: '#trade' },
                    { label: 'Gaussian Lab', href: '#lab' },
                    { label: 'Perps Oracle', href: '#perps' },
                    { label: 'Devnet Proof', href: '#proof' },
                  ].map((item) => (
                    <a
                      key={item.href}
                      href={item.href}
                      onClick={() => onToggleWalletDrawer(false)}
                      className="flex items-center justify-center h-9 rounded-[2px] bg-canvas text-[12px] font-medium text-ink"
                    >
                      {item.label}
                    </a>
                  ))}
                </div>
              </div>
            </div>

            <div className="pt-5 space-y-2 text-[12px] text-muted">
              <div className="flex items-center justify-between">
                <span>Program ID</span>
                <a
                  href={explorerAddressUrl(PROTOCOL_FACTS.programId)}
                  target="_blank"
                  rel="noreferrer"
                  className="tabular-nums-mono text-ink hover:text-cobalt inline-flex items-center gap-1"
                >
                  {shortHash(PROTOCOL_FACTS.programId, 5, 5)}
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
              <div className="flex items-center justify-between">
                <span>Snapshot Slot</span>
                <span className="tabular-nums-mono text-ink">
                  {PROTOCOL_FACTS.snapshotSlot.toLocaleString('en-US')}
                </span>
              </div>
            </div>
          </aside>
        </div>
      ) : null}
    </>
  );
};
