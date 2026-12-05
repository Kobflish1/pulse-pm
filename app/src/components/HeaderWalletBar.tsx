import { useEffect, useRef, useState } from 'react';
import { WalletReadyState } from '@solana/wallet-adapter-base';
import { useWallet } from '@solana/wallet-adapter-react';
import {
  Activity,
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
import { fmtUsd, shortKey } from '../utils/format';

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
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedCli, setCopiedCli] = useState(false);
  const [walletErr, setWalletErr] = useState<string | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const onDocClick = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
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
          `${walletName} extension was not detected. Install ${walletName} or use the 1-Click Guest Devnet Burner.`,
        );
        return;
      }

      if (wallet?.adapter.name === target.adapter.name) {
        if (!connected && !connecting) {
          await connect();
        }
        setMenuOpen(false);
        return;
      }

      // Delegate connect strictly to WalletProvider's autoConnect lifecycle so adapter
      // event listeners attach before adapter.connect() with zero effect-order inversion.
      select(target.adapter.name);
      setMenuOpen(false);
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
    setMenuOpen(false);
  };

  const handleDisconnect = async () => {
    if (walletKind === 'adapter') {
      await disconnect().catch(() => {});
    } else if (walletKind === 'burner') {
      burner.deactivate();
    }
    setMenuOpen(false);
  };

  // Prioritize Solflare & Phantom at the top of the wallet list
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
    <header className="sticky top-0 z-40 border-b border-slate-800/80 bg-[#070b11]/95 backdrop-blur-md">
      {/* Main Bar */}
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2.5 px-3 py-2.5 sm:px-4 lg:px-6">
        {/* Left: Brand + Wedge + Mode */}
        <div className="flex min-w-0 flex-wrap items-center gap-2.5">
          <div className="flex min-w-0 items-center gap-2.5">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-violet-500/45 bg-gradient-to-br from-violet-600/35 via-indigo-500/20 to-emerald-500/25 shadow-[0_0_18px_rgba(139,92,246,0.25)]">
              <Activity className="h-4 w-4 text-violet-200" />
            </div>
            <div className="min-w-0">
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-sm font-bold tracking-tight text-white">PulsePM</span>
                <span className="rounded border border-violet-500/40 bg-violet-500/15 px-1.5 py-0.5 font-mono text-[10px] font-bold uppercase tracking-wider text-violet-200">
                  v2 Devnet
                </span>
                {mode === 'LIVE_DEVNET' ? (
                  <span className="inline-flex items-center gap-1 rounded-full border border-emerald-500/40 bg-emerald-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-300">
                    <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
                    <span>LIVE DEVNET</span>
                    {devnetSlot !== null && (
                      <span className="hidden text-emerald-400/75 xl:inline">
                        · #{devnetSlot.toLocaleString()}
                      </span>
                    )}
                  </span>
                ) : (
                  <span
                    className="inline-flex items-center gap-1 rounded-full border border-amber-500/35 bg-amber-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-amber-300"
                    title="Live Mainnet Jupiter/Binance/Coinbase + Devnet Pyth feeds active. Deploy v2 program to switch transactions to live on-chain execution."
                  >
                    <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
                    <span>PREVIEW SANDBOX</span>
                  </span>
                )}
              </div>
              <p className="mt-0.5 text-[11px] leading-snug text-slate-300">
                Manipulation-Proof 5x Binary Perps &amp; Dynamic pm-AMM, Settled Trustlessly by Pyth.
              </p>
            </div>
          </div>
        </div>

        {/* Right: Share Blink, Faucets, Balances & Solflare/Phantom/Burner Controls */}
        <div className="flex flex-wrap items-center gap-1.5 sm:gap-2">
          <button
            type="button"
            onClick={onRefreshAll}
            className="flex h-8 w-8 items-center justify-center rounded border border-slate-800 bg-[#0c121c] text-slate-400 transition hover:border-slate-700 hover:text-slate-200"
            title="Refresh live feeds, Pyth oracles & Devnet state"
            aria-label="Refresh telemetry"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          {/* Share Solana Action / Blink Trigger */}
          <button
            type="button"
            onClick={onOpenBlinkModal}
            className="flex h-8 items-center gap-1.5 rounded border border-sky-500/40 bg-sky-500/10 px-2.5 text-xs font-semibold text-sky-200 transition hover:border-sky-400/70 hover:bg-sky-500/20"
          >
            <Share2 className="h-3.5 w-3.5 text-sky-300" />
            <span>Share Blink</span>
          </button>

          {/* 1-Click Devnet SOL Airdrop */}
          <button
            type="button"
            onClick={onAirdropSol}
            disabled={busyAction === 'airdrop'}
            className="flex h-8 items-center gap-1.5 rounded border border-slate-700/80 bg-[#0c121c] px-2.5 text-xs font-medium text-slate-200 transition hover:border-violet-500/50 hover:bg-[#121a28] disabled:opacity-50"
          >
            <Droplets className="h-3.5 w-3.5 text-sky-400" />
            <span className="hidden sm:inline">
              {busyAction === 'airdrop' ? 'Requesting…' : 'Airdrop SOL'}
            </span>
            <span className="sm:hidden">SOL</span>
          </button>

          {/* 1-Click Mint 10,000 Test-USDC (InitAndFaucet) */}
          <button
            type="button"
            onClick={onClaimTestUsdc}
            disabled={busyAction === 'faucet'}
            className="flex h-8 items-center gap-1.5 rounded border border-emerald-500/40 bg-emerald-500/10 px-2.5 text-xs font-semibold text-emerald-300 transition hover:border-emerald-400/70 hover:bg-emerald-500/15 disabled:opacity-50"
          >
            <Coins className="h-3.5 w-3.5 text-emerald-400" />
            <span>{busyAction === 'faucet' ? 'Minting…' : '+10k tUSDC'}</span>
          </button>

          {/* Live Test-USDC & SOL Balance Pill */}
          <div className="flex h-8 items-center gap-1.5 rounded border border-slate-800 bg-[#090e16] px-2.5 font-mono text-xs tabular-nums">
            <span className="text-emerald-300">{fmtUsd(usdcBalance, 0)}</span>
            <span className="text-[10px] text-slate-500">tUSDC</span>
            {activePubkeyStr && (
              <>
                <span className="text-slate-700">|</span>
                <span className="text-slate-300">{solBalance.toFixed(2)}</span>
                <span className="text-[10px] text-slate-500">SOL</span>
              </>
            )}
          </div>

          {/* Wallet Selector / Connected Dropdown */}
          <div className="relative" ref={menuRef}>
            {activePubkeyStr ? (
              <button
                type="button"
                onClick={() => setMenuOpen((o) => !o)}
                className="flex h-8 items-center gap-1.5 rounded border border-violet-500/45 bg-violet-500/15 px-2.5 text-xs font-medium text-violet-100 transition hover:bg-violet-500/20"
              >
                {walletKind === 'burner' ? (
                  <Flame className="h-3.5 w-3.5 text-amber-400" />
                ) : (
                  <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
                )}
                <span className="font-mono">{shortKey(activePubkeyStr, 4)}</span>
                <ChevronDown className="h-3.5 w-3.5 text-violet-300" />
              </button>
            ) : (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={handleActivateBurner}
                  className="flex h-8 items-center gap-1.5 rounded border border-amber-500/40 bg-amber-500/10 px-2.5 text-xs font-semibold text-amber-200 transition hover:bg-amber-500/20"
                  title="1-Click ephemeral Devnet burner stored locally in your browser"
                >
                  <Flame className="h-3.5 w-3.5 text-amber-400" />
                  <span>Guest Burner</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMenuOpen((o) => !o)}
                  disabled={connecting}
                  className="flex h-8 items-center gap-1.5 rounded border border-violet-500/55 bg-violet-600 px-2.5 text-xs font-semibold text-white shadow-[0_0_16px_rgba(139,92,246,0.3)] transition hover:bg-violet-500 sm:px-3"
                >
                  <Wallet className="h-3.5 w-3.5" />
                  <span>{connecting ? 'Connecting…' : 'Solflare / Phantom'}</span>
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {menuOpen && (
              <div className="absolute right-0 mt-2 w-72 max-w-[calc(100vw-1.5rem)] rounded-lg border border-slate-700/80 bg-[#0d1420] p-2 shadow-2xl">
                {activePubkeyStr && (
                  <div className="mb-2 rounded-md border border-slate-800 bg-[#080d14] p-2.5">
                    <div className="flex items-center justify-between text-[11px] text-slate-400">
                      <span>{activeWalletLabel}</span>
                      <span className="font-mono text-emerald-400">Devnet</span>
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2">
                      <span className="truncate font-mono text-xs text-slate-200">
                        {shortKey(activePubkeyStr, 8)}
                      </span>
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={handleCopy}
                          className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
                          title="Copy address"
                        >
                          {copied ? (
                            <Check className="h-3.5 w-3.5 text-emerald-400" />
                          ) : (
                            <Copy className="h-3.5 w-3.5" />
                          )}
                        </button>
                        <a
                          href={explorerAddressUrl(activePubkeyStr)}
                          target="_blank"
                          rel="noreferrer"
                          className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-violet-300"
                          title="View on Solana Explorer (Devnet)"
                        >
                          <ExternalLink className="h-3.5 w-3.5" />
                        </a>
                      </div>
                    </div>
                  </div>
                )}

                <div className="px-1.5 py-1 text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                  Wallet Standard (Devnet)
                </div>
                <div className="space-y-1">
                  {orderedWallets.map((w) => {
                    const installed = w.readyState === 'Installed' || w.readyState === 'Loadable';
                    return (
                      <button
                        key={w.adapter.name}
                        type="button"
                        onClick={() => handleSelectAdapter(w.adapter.name)}
                        className="flex w-full items-center justify-between rounded-md px-2.5 py-2 text-left text-xs font-medium text-slate-200 transition hover:bg-slate-800/80"
                      >
                        <span className="flex items-center gap-2">
                          {w.adapter.icon && (
                            <img src={w.adapter.icon} alt="" className="h-4 w-4 rounded-sm" />
                          )}
                          <span>{w.adapter.name}</span>
                        </span>
                        <span
                          className={`font-mono text-[10px] ${
                            installed ? 'text-emerald-400' : 'text-slate-500'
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
                    className="flex w-full items-center justify-between rounded-md border border-amber-500/25 bg-amber-500/5 px-2.5 py-2 text-left text-xs font-medium text-amber-200 transition hover:bg-amber-500/15"
                  >
                    <span className="flex items-center gap-2">
                      <Flame className="h-4 w-4 text-amber-400" />
                      <span>1-Click Guest Devnet Burner</span>
                    </span>
                    <span className="font-mono text-[10px] text-amber-400">Instant</span>
                  </button>
                </div>

                {activePubkeyStr && (
                  <div className="mt-2 flex items-center justify-between border-t border-slate-800 pt-2">
                    {walletKind === 'burner' ? (
                      <button
                        type="button"
                        onClick={() => burner.reset()}
                        className="rounded px-2 py-1 text-[11px] text-slate-400 hover:bg-slate-800 hover:text-amber-300"
                      >
                        Rotate Burner Key
                      </button>
                    ) : (
                      <span />
                    )}
                    <button
                      type="button"
                      onClick={handleDisconnect}
                      className="flex items-center gap-1 rounded px-2 py-1 text-[11px] text-rose-400 hover:bg-rose-500/10"
                    >
                      <LogOut className="h-3 w-3" />
                      <span>Disconnect</span>
                    </button>
                  </div>
                )}

                {walletErr && (
                  <p className="mt-2 rounded border border-rose-500/30 bg-rose-500/10 px-2 py-1.5 text-[11px] text-rose-300">
                    {walletErr}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* Plain-English Solvency & Protection Status Strip */}
      <div className="border-t border-slate-800/70 bg-[#090e16]/95">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-x-4 gap-y-1 px-3 py-1.5 font-mono text-[10px] sm:px-4 lg:px-6">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="inline-flex items-center gap-1 text-emerald-300">
              <Lock className="h-3 w-3 shrink-0 text-emerald-400" />
              <span>Spot Vault: 100% Isolated</span>
            </span>
            <span className="hidden text-slate-700 sm:inline">·</span>
            <span className="inline-flex items-center gap-1 text-violet-300">
              <ShieldCheck className="h-3 w-3 shrink-0 text-violet-400" />
              <span>EWMA Flash-Shield: Active</span>
            </span>
            <span className="hidden text-slate-700 sm:inline">·</span>
            <span className="inline-flex items-center gap-1 text-sky-300">
              <Sparkles className="h-3 w-3 shrink-0 text-sky-400" />
              <span>Pyth Settlement: Trustless Full</span>
            </span>
            <span className="hidden text-slate-700 sm:inline">·</span>
            <span
              className={`inline-flex items-center gap-1 font-semibold ${
                solvency.badDebtUsd === 0 ? 'text-emerald-300' : 'text-rose-300'
              }`}
            >
              <span>Bad Debt: {fmtUsd(solvency.badDebtUsd, 2)}</span>
            </span>
          </div>

          <div className="hidden items-center gap-2 text-slate-400 lg:flex">
            <span>
              Insurance: <strong className="text-slate-200">{fmtUsd(solvency.insuranceVaultUsd, 0)}</strong>
            </span>
            <span className="text-slate-700">|</span>
            <span className={solvency.adlActive ? 'font-bold text-rose-300' : 'text-emerald-400'}>
              {solvency.paused
                ? 'PROTOCOL PAUSED'
                : solvency.adlActive
                  ? 'ADL GUARD ACTIVE'
                  : 'SOLVENCY HEALTHY'}
            </span>
          </div>
        </div>
      </div>

      {/* Devnet SOL Faucet 429 Guidance Notice Banner */}
      {airdropNotice && (
        <div className="border-t border-amber-500/35 bg-amber-500/10 px-3 py-2.5 text-xs text-amber-100 sm:px-4 lg:px-6">
          <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span className="rounded bg-amber-500/20 px-1.5 py-0.5 font-mono text-[10px] font-bold text-amber-200">
                DEVNET FAUCET 429
              </span>
              <span>{airdropNotice}</span>
              <a
                href="https://faucet.solana.com/"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded border border-amber-400/50 bg-amber-400/20 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-100 hover:bg-amber-400/30"
              >
                <span>Open faucet.solana.com</span>
                <ExternalLink className="h-3 w-3" />
              </a>
              {activePubkeyStr && (
                <>
                  <button
                    type="button"
                    onClick={handleCopy}
                    className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900/90 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-slate-500"
                  >
                    <Copy className="h-3 w-3" />
                    <span>{copied ? 'Copied!' : `Copy ${shortKey(activePubkeyStr, 5)}`}</span>
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyCli}
                    className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900/90 px-2 py-0.5 font-mono text-[11px] text-sky-200 hover:border-sky-500/50"
                  >
                    <Copy className="h-3 w-3" />
                    <span>{copiedCli ? 'CLI Copied!' : 'Copy CLI Airdrop'}</span>
                  </button>
                </>
              )}
            </div>
            <button
              type="button"
              onClick={onDismissAirdropNotice}
              className="rounded p-1 text-amber-300/80 hover:bg-amber-500/20 hover:text-amber-100"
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
