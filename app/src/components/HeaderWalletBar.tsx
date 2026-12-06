import { useEffect, useRef, useState } from 'react';
import { WalletReadyState } from '@solana/wallet-adapter-base';
import { useWallet } from '@solana/wallet-adapter-react';
import {
  Check,
  ChevronDown,
  Coins,
  Copy,
  Droplets,
  ExternalLink,
  Flame,
  Lock,
  LogOut,
  RefreshCw,
  Share2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Wallet,
  X,
} from 'lucide-react';
import { explorerAddressUrl } from '@pulsepm/sdk';
import type {
  ActiveWalletKind,
  ProtocolSolvencySummary,
  TerminalDataMode,
} from '../types';
import type { BurnerWalletState } from '../hooks/useBurnerWallet';
import { fmtInt, fmtUsd, shortKey } from '../utils/format';

interface HeaderWalletBarProps {
  mode: TerminalDataMode;
  devnetSlot: number | null;
  solvency: ProtocolSolvencySummary;
  walletKind: ActiveWalletKind;
  activePubkeyStr: string | null;
  activeWalletLabel: string | null;
  burner: BurnerWalletState;
  solBalance: number;
  usdcBalance: number;
  busyAction: string | null;
  airdropNotice: string | null;
  onDismissAirdropNotice: () => void;
  onAirdropSol: () => void;
  onClaimTestUsdc: () => void;
  onOpenBlinkModal: () => void;
  onRefreshAll: () => void;
}

function PulseBrandMark() {
  return (
    <svg
      viewBox="0 0 36 36"
      className="h-8 w-8 shrink-0"
      fill="none"
      aria-hidden="true"
    >
      <rect width="36" height="36" rx="9" fill="#0b6652" />
      <path
        d="M6 25.5H30"
        stroke="#fdfcf9"
        strokeOpacity="0.28"
        strokeWidth="1.2"
        strokeLinecap="round"
      />
      <path
        d="M6 24.5C10.5 24.5 12.2 22.8 14.3 17.4C15.7 13.7 16.9 10.8 18 10.8C19.1 10.8 20.3 13.7 21.7 17.4C23.8 22.8 25.5 24.5 30 24.5"
        stroke="#fdfcf9"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <circle cx="18" cy="10.8" r="2.7" fill="#b83525" stroke="#fdfcf9" strokeWidth="1.1" />
    </svg>
  );
}

export function HeaderWalletBar({
  mode,
  devnetSlot,
  solvency,
  walletKind,
  activePubkeyStr,
  activeWalletLabel,
  burner,
  solBalance,
  usdcBalance,
  busyAction,
  airdropNotice,
  onDismissAirdropNotice,
  onAirdropSol,
  onClaimTestUsdc,
  onOpenBlinkModal,
  onRefreshAll,
}: HeaderWalletBarProps) {
  const { wallet, wallets, select, connect, disconnect, connected, connecting } = useWallet();
  const [walletMenuOpen, setWalletMenuOpen] = useState(false);
  const [toolsOpen, setToolsOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedCli, setCopiedCli] = useState(false);
  const [walletErr, setWalletErr] = useState<string | null>(null);
  const walletRef = useRef<HTMLDivElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      const target = e.target as Node;
      if (walletRef.current && !walletRef.current.contains(target)) {
        setWalletMenuOpen(false);
      }
      if (toolsRef.current && !toolsRef.current.contains(target)) {
        setToolsOpen(false);
      }
    };
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, []);

  const handleCopy = async () => {
    if (!activePubkeyStr) return;
    try {
      await navigator.clipboard.writeText(activePubkeyStr);
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    } catch {
      // ignore clipboard restrictions
    }
  };

  const handleCopyCli = async () => {
    if (!activePubkeyStr) return;
    try {
      await navigator.clipboard.writeText(
        `solana airdrop 2 ${activePubkeyStr} --url https://api.devnet.solana.com`,
      );
      setCopiedCli(true);
      setTimeout(() => setCopiedCli(false), 1600);
    } catch {
      // ignore
    }
  };

  const handleSelectAdapter = async (walletName: string) => {
    setWalletErr(null);
    burner.deactivate();
    try {
      const target = wallets.find((w) => w.adapter.name === walletName);
      if (!target) return;
      const isReady =
        target.readyState === WalletReadyState.Installed ||
        target.readyState === WalletReadyState.Loadable;

      if (!isReady) {
        if (typeof window !== 'undefined' && target.adapter.url) {
          window.open(target.adapter.url, '_blank', 'noopener,noreferrer');
        }
        setWalletErr(
          `${walletName} extension not detected. Install ${walletName} or try the 1-Click Guest Burner.`,
        );
        return;
      }

      if (wallet?.adapter.name === target.adapter.name) {
        if (!connected && !connecting) {
          await connect();
        }
        setWalletMenuOpen(false);
        return;
      }

      select(target.adapter.name);
      setWalletMenuOpen(false);
    } catch (err) {
      setWalletErr(
        (err as Error).message || `Open ${walletName} extension to approve connection.`,
      );
    }
  };

  const handleActivateBurner = async () => {
    setWalletErr(null);
    if (connected) {
      await disconnect().catch(() => {});
    }
    burner.activate();
    setWalletMenuOpen(false);
  };

  const handleDisconnect = async () => {
    if (walletKind === 'adapter') {
      await disconnect().catch(() => {});
    } else if (walletKind === 'burner') {
      burner.deactivate();
    }
    setWalletMenuOpen(false);
  };

  const orderedWallets = [...wallets].sort((a, b) => {
    const rank = (name: string) => {
      const n = name.toLowerCase();
      if (n.includes('solflare')) return 0;
      if (n.includes('phantom')) return 1;
      return 2;
    };
    return rank(a.adapter.name) - rank(b.adapter.name);
  });

  return (
    <header className="sticky top-0 z-40 bg-[#fdfcf9]/95 shadow-headerDrop backdrop-blur-md hairline-divider">
      <div className="mx-auto flex h-14 max-w-[1440px] items-center justify-between gap-2 px-3 sm:px-5 lg:px-6">
        {/* Left: Editorial Masthead Wordmark + Live Mode Status */}
        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <PulseBrandMark />
          <div className="flex min-w-0 items-baseline gap-2">
            <span className="font-display text-lg font-bold tracking-tight text-ink-primary sm:text-xl">
              PulsePM
            </span>
            <span className="hidden text-xs font-semibold uppercase tracking-[0.08em] text-atelier-emerald sm:inline">
              v2
            </span>
          </div>

          <span className="hidden h-4 w-px bg-linen-rule md:inline-block" aria-hidden="true" />

          {mode === 'LIVE_DEVNET' ? (
            <span className="hidden items-center gap-1.5 rounded-full bg-atelier-emeraldTint px-2.5 py-1 text-xs font-semibold text-atelier-emerald md:inline-flex">
              <span className="h-2 w-2 rounded-full bg-atelier-emerald animate-beacon" />
              <span>LIVE DEVNET</span>
              {devnetSlot !== null && (
                <span className="hidden font-mono text-xs font-medium tabular-nums text-atelier-emeraldDeep lg:inline">
                  · #{fmtInt(devnetSlot)}
                </span>
              )}
            </span>
          ) : (
            <span
              className="hidden items-center gap-1.5 rounded-full bg-atelier-ochreTint px-2.5 py-1 text-xs font-semibold text-atelier-ochre md:inline-flex"
              title="Live mainnet spot feeds active. Devnet fallback sandbox active."
            >
              <span className="h-2 w-2 rounded-full bg-atelier-ochre" />
              <span>PREVIEW SANDBOX</span>
            </span>
          )}

          {/* Compact solvency & tagline meta (wide desktop only, pure text, zero extra buttons) */}
          <span className="hidden items-center gap-1.5 text-xs text-ink-muted xl:inline-flex">
            <ShieldCheck className="h-3.5 w-3.5 text-atelier-emerald" />
            <span>
              Isolated Vault · Insurance{' '}
              <strong className="font-mono font-semibold tabular-nums text-ink-primary">
                {fmtUsd(solvency.insuranceVaultUsd, 0)}
              </strong>
            </span>
          </span>
        </div>

        {/* Right: Maximum 3-4 clean controls on desktop (<= 5 cap), 2 on mobile (1 row!) */}
        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {/* Desktop Share Blink Trigger */}
          <button
            type="button"
            onClick={onOpenBlinkModal}
            className="hidden h-9 items-center gap-1.5 rounded-lg bg-atelier-cobaltTint px-3 text-xs font-semibold text-atelier-cobalt transition hover:bg-[#dce5f6] sm:inline-flex"
          >
            <Share2 className="h-3.5 w-3.5" />
            <span>Share Blink</span>
          </button>

          {/* Tools & Faucet Popover Drawer (folds Airdrop SOL, +10k tUSDC, Refresh, Solvency, Mobile Blink) */}
          <div className="relative" ref={toolsRef}>
            <button
              type="button"
              onClick={() => {
                setToolsOpen((o) => !o);
                setWalletMenuOpen(false);
              }}
              className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-linen-folio px-2.5 text-xs font-semibold text-ink-primary ring-subtle transition hover:bg-linen-well sm:px-3"
              aria-expanded={toolsOpen}
              aria-label="Faucet and terminal tools"
            >
              <SlidersHorizontal className="h-3.5 w-3.5 text-ink-muted" />
              <span className="hidden sm:inline">Faucet &amp; Tools</span>
              <span className="sm:hidden">Tools</span>
              {activePubkeyStr && (
                <span className="hidden rounded bg-atelier-emeraldTint px-1.5 py-0.5 font-mono text-xs font-semibold tabular-nums text-atelier-emerald lg:inline">
                  {fmtUsd(usdcBalance, 0)}
                </span>
              )}
              <ChevronDown className="h-3.5 w-3.5 text-ink-muted" />
            </button>

            {toolsOpen && (
              <div className="paper-sheet-raised absolute right-0 mt-2 w-72 max-w-[calc(100vw-1.5rem)] rounded-xl p-3 ring-subtle">
                <div className="mb-2 flex items-center justify-between text-xs font-semibold text-ink-muted">
                  <span>Devnet Faucet &amp; Utilities</span>
                  <span className="font-mono text-xs text-atelier-emerald">
                    {mode === 'LIVE_DEVNET' ? 'LIVE DEVNET' : 'SANDBOX'}
                  </span>
                </div>

                {/* Live Wallet Balances */}
                <div className="folio-tray mb-2.5 flex items-center justify-between rounded-lg px-3 py-2 font-mono text-xs tabular-nums">
                  <div>
                    <div className="font-sans text-xs text-ink-muted">Test-USDC</div>
                    <div className="font-semibold text-atelier-emerald">
                      {fmtUsd(usdcBalance, 0)}
                    </div>
                  </div>
                  <div className="text-right">
                    <div className="font-sans text-xs text-ink-muted">Devnet SOL</div>
                    <div className="font-semibold text-ink-primary">{solBalance.toFixed(2)}</div>
                  </div>
                </div>

                <div className="space-y-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      onClaimTestUsdc();
                      setToolsOpen(false);
                    }}
                    disabled={busyAction === 'faucet'}
                    className="flex w-full items-center justify-between rounded-lg bg-atelier-emeraldTint px-3 py-2 text-xs font-semibold text-atelier-emerald transition hover:bg-[#d7eae4] disabled:opacity-50"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Coins className="h-4 w-4" />
                      <span>{busyAction === 'faucet' ? 'Minting…' : 'Mint +10k Test-USDC'}</span>
                    </span>
                    <span className="font-mono text-xs">Free</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      onAirdropSol();
                      setToolsOpen(false);
                    }}
                    disabled={busyAction === 'airdrop'}
                    className="flex w-full items-center justify-between rounded-lg bg-linen-folio px-3 py-2 text-xs font-semibold text-ink-primary transition hover:bg-linen-well disabled:opacity-50"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Droplets className="h-4 w-4 text-atelier-cobalt" />
                      <span>{busyAction === 'airdrop' ? 'Requesting…' : 'Airdrop Devnet SOL'}</span>
                    </span>
                    <span className="font-mono text-xs text-ink-muted">+2 SOL</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      onOpenBlinkModal();
                      setToolsOpen(false);
                    }}
                    className="flex w-full items-center justify-between rounded-lg bg-atelier-cobaltTint px-3 py-2 text-xs font-semibold text-atelier-cobalt transition hover:bg-[#dce5f6] sm:hidden"
                  >
                    <span className="inline-flex items-center gap-2">
                      <Share2 className="h-4 w-4" />
                      <span>Share Solana Action Blink</span>
                    </span>
                    <ExternalLink className="h-3.5 w-3.5" />
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      onRefreshAll();
                      setToolsOpen(false);
                    }}
                    className="flex w-full items-center justify-between rounded-lg bg-linen-folio px-3 py-2 text-xs font-medium text-ink-secondary transition hover:bg-linen-well"
                  >
                    <span className="inline-flex items-center gap-2">
                      <RefreshCw className="h-3.5 w-3.5 text-ink-muted" />
                      <span>Refresh Feeds &amp; Devnet</span>
                    </span>
                    {devnetSlot !== null && (
                      <span className="font-mono text-xs text-ink-muted tabular-nums">
                        #{fmtInt(devnetSlot)}
                      </span>
                    )}
                  </button>
                </div>

                {/* Solvency Summary inside drawer */}
                <div className="mt-3 space-y-1.5 pt-2.5 text-xs text-ink-muted hairline-top">
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5">
                      <Lock className="h-3.5 w-3.5 text-atelier-emerald" />
                      <span>Spot Vault Isolation</span>
                    </span>
                    <strong className="text-atelier-emerald">100%</strong>
                  </div>
                  <div className="flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5">
                      <Sparkles className="h-3.5 w-3.5 text-atelier-cobalt" />
                      <span>Pyth Settlement</span>
                    </span>
                    <strong className="text-ink-primary">Full Proof</strong>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Insurance Fund</span>
                    <strong className="font-mono tabular-nums text-ink-primary">
                      {fmtUsd(solvency.insuranceVaultUsd, 0)}
                    </strong>
                  </div>
                  <div className="flex items-center justify-between">
                    <span>Bad Debt Ledger</span>
                    <strong className="font-mono tabular-nums text-atelier-emerald">
                      {fmtUsd(solvency.badDebtUsd, 2)}
                    </strong>
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Primary Wallet / Guest Burner Menu */}
          <div className="relative" ref={walletRef}>
            {activePubkeyStr ? (
              <button
                type="button"
                onClick={() => {
                  setWalletMenuOpen((o) => !o);
                  setToolsOpen(false);
                }}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-atelier-emerald px-3 text-xs font-semibold text-linen-paper shadow-sm transition hover:bg-atelier-emeraldDeep"
              >
                {walletKind === 'burner' ? (
                  <Flame className="h-3.5 w-3.5 text-[#f6d38b]" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5" />
                )}
                <span className="font-mono tabular-nums">{shortKey(activePubkeyStr, 4)}</span>
                <ChevronDown className="h-3.5 w-3.5 opacity-80" />
              </button>
            ) : (
              <button
                type="button"
                onClick={() => {
                  setWalletMenuOpen((o) => !o);
                  setToolsOpen(false);
                }}
                disabled={connecting}
                className="inline-flex h-9 items-center gap-1.5 rounded-lg bg-ink-primary px-3 text-xs font-semibold text-linen-paper shadow-sm transition hover:bg-ink-secondary sm:px-3.5"
              >
                <Wallet className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">
                  {connecting ? 'Connecting…' : 'Solflare / Phantom'}
                </span>
                <span className="sm:hidden">{connecting ? '…' : 'Connect'}</span>
                <ChevronDown className="h-3.5 w-3.5 opacity-75" />
              </button>
            )}

            {walletMenuOpen && (
              <div className="paper-sheet-raised absolute right-0 mt-2 w-72 max-w-[calc(100vw-1.5rem)] rounded-xl p-2.5 ring-subtle">
                {activePubkeyStr && (
                  <div className="folio-tray mb-2 rounded-lg p-2.5">
                    <div className="flex items-center justify-between text-xs text-ink-muted">
                      <span>{activeWalletLabel}</span>
                      <span className="font-mono font-semibold text-atelier-emerald">Devnet</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="font-mono text-xs font-medium text-ink-primary">
                        {shortKey(activePubkeyStr, 7)}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={handleCopy}
                          className="rounded p-1 text-ink-muted hover:bg-linen-well hover:text-ink-primary"
                          title="Copy address"
                        >
                          {copied ? (
                            <Check className="h-3.5 w-3.5 text-atelier-emerald" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <a
                          href={explorerAddressUrl(activePubkeyStr)}
                          target="_blank"
                          rel="noreferrer"
                          className="rounded p-1 text-ink-muted hover:bg-linen-well hover:text-atelier-cobalt"
                          title="View on Solana Explorer (Devnet)"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      </div>
                    </div>
                  </div>
                )}

                <div className="px-2 py-1 text-xs font-semibold text-ink-muted">
                  Solana Wallets (Devnet)
                </div>
                <div className="space-y-1">
                  {orderedWallets.map((w) => {
                    const installed = w.readyState === 'Installed' || w.readyState === 'Loadable';
                    return (
                      <button
                        key={w.adapter.name}
                        type="button"
                        onClick={() => handleSelectAdapter(w.adapter.name)}
                        className="flex w-full items-center justify-between rounded-lg px-2.5 py-2 text-left text-xs font-semibold text-ink-primary transition hover:bg-linen-folio"
                      >
                        <span className="flex items-center gap-2">
                          {w.adapter.icon && (
                            <img src={w.adapter.icon} alt="" className="h-4 w-4 rounded-sm" />
                          )}
                          <span>{w.adapter.name}</span>
                        </span>
                        <span
                          className={`text-xs font-medium ${
                            installed ? 'text-atelier-emerald' : 'text-ink-subtle'
                          }`}
                        >
                          {installed ? 'Detected' : 'Install'}
                        </span>
                      </button>
                    );
                  })}

                  <button
                    type="button"
                    onClick={handleActivateBurner}
                    className="flex w-full items-center justify-between rounded-lg bg-atelier-ochreTint px-2.5 py-2 text-left text-xs font-semibold text-atelier-ochre transition hover:bg-[#f2e5cb]"
                  >
                    <span className="flex items-center gap-2">
                      <Flame className="h-4 w-4" />
                      <span>1-Click Guest Burner</span>
                    </span>
                    <span className="text-xs font-bold">Instant</span>
                  </button>
                </div>

                {activePubkeyStr && (
                  <div className="mt-2 flex items-center justify-between pt-2 hairline-top">
                    {walletKind === 'burner' ? (
                      <button
                        type="button"
                        onClick={() => burner.reset()}
                        className="rounded px-2 py-1 text-xs font-medium text-ink-muted hover:bg-linen-folio hover:text-atelier-ochre"
                      >
                        Rotate Key
                      </button>
                    ) : (
                      <span />
                    )}
                    <button
                      type="button"
                      onClick={handleDisconnect}
                      className="flex items-center gap-1 rounded px-2 py-1 text-xs font-semibold text-atelier-vermilion hover:bg-atelier-vermilionTint"
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      <span>Disconnect</span>
                    </button>
                  </div>
                )}

                {walletErr && (
                  <p className="mt-2 rounded-lg bg-atelier-vermilionTint px-2.5 py-1.5 text-xs text-atelier-vermilion">
                    {walletErr}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Devnet SOL Faucet 429 Guidance Notice Banner (shown only on faucet rate limit) */}
      {airdropNotice && (
        <div className="bg-atelier-ochreTint px-3 py-2 text-xs text-ink-primary sm:px-5 lg:px-6 hairline-top">
          <div className="mx-auto flex max-w-[1440px] flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-atelier-ochre px-2 py-0.5 text-xs font-bold text-linen-paper">
                Faucet Limit
              </span>
              <span>{airdropNotice}</span>
              <a
                href="https://faucet.solana.com/"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded bg-linen-paper px-2 py-0.5 text-xs font-semibold text-atelier-cobalt ring-subtle hover:bg-linen-folio"
              >
                <span>Open faucet.solana.com</span>
                <ExternalLink className="h-3 w-3" />
              </a>
              {activePubkeyStr && (
                <>
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="inline-flex items-center gap-1 rounded bg-linen-paper px-2 py-0.5 font-mono text-xs text-ink-primary ring-subtle"
                  >
                    <Copy className="h-3 w-3" />
                    <span>{copied ? 'Copied' : shortKey(activePubkeyStr, 4)}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyCli}
                    className="inline-flex items-center gap-1 rounded bg-linen-paper px-2 py-0.5 text-xs text-ink-primary ring-subtle"
                  >
                    <Copy className="h-3 w-3" />
                    <span>{copiedCli ? 'CLI Copied' : 'Copy CLI'}</span>
                  </button>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={onDismissAirdropNotice}
              className="rounded p-1 text-ink-muted hover:text-ink-primary"
              aria-label="Dismiss faucet notice"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </header>
  );
}
