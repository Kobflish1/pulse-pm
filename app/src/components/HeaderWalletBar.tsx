import { useEffect, useRef, useState } from 'react';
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
  LogOut,
  RefreshCw,
  ShieldCheck,
  Wallet,
  X,
} from 'lucide-react';
import { explorerAddressUrl } from '@pulsepm/sdk';
import type { ActiveWalletKind, TerminalDataMode } from '../types';
import type { BurnerWalletState } from '../hooks/useBurnerWallet';
import { fmtUsd, shortKey } from '../utils/format';

interface HeaderWalletBarProps {
  mode: TerminalDataMode;
  devnetSlot: number | null;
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
  onRefreshAll: () => void;
}

export function HeaderWalletBar({
  mode,
  devnetSlot,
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
  onRefreshAll,
}: HeaderWalletBarProps) {
  const { wallets, select, connect, disconnect, connected, connecting } = useWallet();
  const [menuOpen, setMenuOpen] = useState(false);
  const [copied, setCopied] = useState(false);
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

  const handleSelectAdapter = async (walletName: string) => {
    setWalletErr(null);
    burner.deactivate();
    try {
      const target = wallets.find((w) => w.adapter.name === walletName);
      if (!target) return;
      select(target.adapter.name);
      // Small tick lets WalletProvider bind selected adapter before connect()
      setTimeout(() => {
        connect().catch((err) => {
          setWalletErr((err as Error).message || `Open ${walletName} extension to approve.`);
        });
      }, 60);
      setMenuOpen(false);
    } catch (err) {
      setWalletErr((err as Error).message);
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
      <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-2.5 lg:px-6">
        {/* Left: Brand + Network & Mode Status */}
        <div className="flex items-center gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-8 w-8 items-center justify-center rounded-md border border-violet-500/40 bg-gradient-to-br from-violet-600/30 via-indigo-500/20 to-emerald-500/25 shadow-[0_0_18px_rgba(139,92,246,0.22)]">
              <Activity className="h-4 w-4 text-violet-300" />
            </div>
            <div>
              <div className="flex items-center gap-2">
                <span className="text-sm font-bold tracking-tight text-white">PulsePM</span>
                <span className="rounded border border-violet-500/35 bg-violet-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase tracking-wider text-violet-300">
                  Solana Devnet
                </span>
              </div>
              <p className="hidden text-[11px] text-slate-400 sm:block">
                Dynamic pm-AMM × 5x Prediction Perps
              </p>
            </div>
          </div>

          <div className="hidden h-5 w-px bg-slate-800 md:block" />

          {/* Honest Live Devnet vs Simulation Preview Indicator */}
          {mode === 'LIVE_DEVNET' ? (
            <div className="flex items-center gap-1.5 rounded-full border border-emerald-500/35 bg-emerald-500/10 px-2.5 py-1 text-[11px] font-medium text-emerald-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-400" />
              <span>LIVE DEVNET ON-CHAIN</span>
              {devnetSlot !== null && (
                <span className="hidden font-mono text-[10px] text-emerald-400/75 xl:inline">
                  · slot {devnetSlot.toLocaleString()}
                </span>
              )}
            </div>
          ) : (
            <div
              className="flex items-center gap-1.5 rounded-full border border-amber-500/35 bg-amber-500/10 px-2.5 py-1 text-[11px] font-medium text-amber-300"
              title="Live mainnet Jupiter/Binance/Coinbase feeds active. Update DEVNET_PROGRAM_ID in sdk/src/config.ts to switch transactions to live on-chain Devnet execution."
            >
              <span className="h-1.5 w-1.5 rounded-full bg-amber-400" />
              <span>SIMULATION PREVIEW</span>
              <span className="hidden text-amber-200/70 xl:inline">· Live Mainnet Feeds</span>
            </div>
          )}
        </div>

        {/* Right: Faucets, Balances & Wallet Controls */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onRefreshAll}
            className="flex h-8 w-8 items-center justify-center rounded border border-slate-800 bg-[#0c121c] text-slate-400 transition hover:border-slate-700 hover:text-slate-200"
            title="Refresh live mainnet feeds & Devnet state"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>

          {/* 1-Click Devnet SOL Airdrop */}
          <button
            type="button"
            onClick={onAirdropSol}
            disabled={busyAction === 'airdrop'}
            className="flex h-8 items-center gap-1.5 rounded border border-slate-700/80 bg-[#0c121c] px-2.5 text-xs font-medium text-slate-200 transition hover:border-violet-500/50 hover:bg-[#121a28] disabled:opacity-50"
          >
            <Droplets className="h-3.5 w-3.5 text-sky-400" />
            <span>{busyAction === 'airdrop' ? 'Requesting…' : 'Airdrop SOL'}</span>
          </button>

          {/* 1-Click Mint 10,000 Test-USDC (InitAndFaucet) */}
          <button
            type="button"
            onClick={onClaimTestUsdc}
            disabled={busyAction === 'faucet'}
            className="flex h-8 items-center gap-1.5 rounded border border-emerald-500/35 bg-emerald-500/10 px-2.5 text-xs font-medium text-emerald-300 transition hover:border-emerald-400/60 hover:bg-emerald-500/15 disabled:opacity-50"
          >
            <Coins className="h-3.5 w-3.5 text-emerald-400" />
            <span>{busyAction === 'faucet' ? 'Minting…' : '+10k Test-USDC'}</span>
          </button>

          {/* Live Test-USDC & SOL Balance Pill */}
          <div className="flex h-8 items-center gap-2 rounded border border-slate-800 bg-[#090e16] px-2.5 font-mono text-xs tabular-nums">
            <span className="text-emerald-300">{fmtUsd(usdcBalance, 2)}</span>
            <span className="text-[10px] text-slate-500">tUSDC</span>
            {activePubkeyStr && (
              <>
                <span className="text-slate-700">|</span>
                <span className="text-slate-300">{solBalance.toFixed(3)}</span>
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
                className="flex h-8 items-center gap-2 rounded border border-violet-500/45 bg-violet-500/15 px-2.5 text-xs font-medium text-violet-100 transition hover:bg-violet-500/20"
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
                  title="Zero-friction ephemeral Devnet keypair stored locally in your browser"
                >
                  <Flame className="h-3.5 w-3.5 text-amber-400" />
                  <span>Guest Burner</span>
                </button>
                <button
                  type="button"
                  onClick={() => setMenuOpen((o) => !o)}
                  disabled={connecting}
                  className="flex h-8 items-center gap-1.5 rounded border border-violet-500/50 bg-violet-600 px-3 text-xs font-semibold text-white shadow-[0_0_16px_rgba(139,92,246,0.3)] transition hover:bg-violet-500"
                >
                  <Wallet className="h-3.5 w-3.5" />
                  <span>{connecting ? 'Connecting…' : 'Connect Wallet'}</span>
                  <ChevronDown className="h-3.5 w-3.5" />
                </button>
              </div>
            )}

            {menuOpen && (
              <div className="absolute right-0 mt-2 w-72 rounded-lg border border-slate-700/80 bg-[#0d1420] p-2 shadow-2xl">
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
                          {copied ? <Check className="h-3.5 w-3.5 text-emerald-400" /> : <Copy className="h-3.5 w-3.5" />}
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

      {/* Graceful Devnet Airdrop Rate-Limit Guidance Banner */}
      {airdropNotice && (
        <div className="border-t border-amber-500/25 bg-amber-500/10 px-4 py-2 text-xs text-amber-200">
          <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <span>{airdropNotice}</span>
              <a
                href="https://faucet.solana.com/"
                target="_blank"
                rel="noreferrer"
                className="inline-flex items-center gap-1 rounded border border-amber-400/40 bg-amber-400/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-100 hover:bg-amber-400/25"
              >
                <span>Open faucet.solana.com</span>
                <ExternalLink className="h-3 w-3" />
              </a>
              {activePubkeyStr && (
                <button
                  type="button"
                  onClick={handleCopy}
                  className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900/80 px-2 py-0.5 font-mono text-[11px] text-slate-200 hover:border-slate-500"
                >
                  <Copy className="h-3 w-3" />
                  <span>{copied ? 'Copied!' : `Copy ${shortKey(activePubkeyStr, 5)}`}</span>
                </button>
              )}
            </div>
            <button
              type="button"
              onClick={onDismissAirdropNotice}
              className="text-amber-300/70 hover:text-amber-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </header>
  );
}
