import { useEffect, useMemo, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Link2,
  Share2,
  Sparkles,
  X,
} from 'lucide-react';
import {
  SOLANA_ACTIONS_VERSION,
  SOLANA_DEVNET_CAIP2,
} from '@pulsepm/sdk';
import type { OrderPrefillIntent, TerminalMarket } from '../types';

interface BlinkShareModalProps {
  open: boolean;
  markets: TerminalMarket[];
  selectedMarket: TerminalMarket | null;
  onClose: () => void;
  onApplyDeepLink: (intent: Omit<OrderPrefillIntent, 'nonce'>) => void;
  onBlinkCopied: () => void;
}

const LOCAL_ACTIONS_ORIGIN = 'http://127.0.0.1:8787';
const LIVE_TERMINAL_FALLBACK_URL = 'https://kobflish1.github.io/pulse-pm/';

function resolveConfiguredActionsOrigin(): { origin: string; isPublicConfigured: boolean } {
  try {
    const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env;
    if (env?.VITE_ACTIONS_BASE_URL && env.VITE_ACTIONS_BASE_URL.trim().length > 0) {
      const clean = env.VITE_ACTIONS_BASE_URL.trim().replace(/\/+$/, '');
      return {
        origin: clean,
        isPublicConfigured: clean.startsWith('https://'),
      };
    }
  } catch {
    // ignore
  }
  return { origin: LOCAL_ACTIONS_ORIGIN, isPublicConfigured: false };
}

export function BlinkShareModal({
  open,
  markets,
  selectedMarket,
  onClose,
  onApplyDeepLink,
  onBlinkCopied,
}: BlinkShareModalProps) {
  const initialActions = useMemo(() => resolveConfiguredActionsOrigin(), []);
  const [actionsOrigin, setActionsOrigin] = useState<string>(initialActions.origin);
  const [marketId, setMarketId] = useState<string>(
    selectedMarket?.account.marketId.toString() ?? '0',
  );
  const [mode, setMode] = useState<'perp' | 'spot'>('perp');
  const [dir, setDir] = useState<'long' | 'short'>('long');
  const [outcome, setOutcome] = useState<'yes' | 'no'>('yes');
  const [lev, setLev] = useState<number>(5);
  const [usd, setUsd] = useState<number>(200);
  const [copiedField, setCopiedField] = useState<'blink' | 'dial' | 'deeplink' | null>(null);

  useEffect(() => {
    if (open && selectedMarket) {
      setMarketId(selectedMarket.account.marketId.toString());
    }
  }, [open, selectedMarket]);

  const targetMarket = useMemo(
    () => markets.find((m) => m.account.marketId.toString() === marketId) ?? selectedMarket ?? markets[0] ?? null,
    [marketId, markets, selectedMarket],
  );

  const urls = useMemo(() => {
    const cleanOrigin = actionsOrigin.trim().replace(/\/+$/, '') || LOCAL_ACTIONS_ORIGIN;
    const isPublicHttps = cleanOrigin.startsWith('https://');
    const qs =
      mode === 'perp'
        ? `market=${marketId}&mode=perp&dir=${dir}&lev=${lev}&usd=${usd}`
        : `market=${marketId}&mode=spot&outcome=${outcome}&usd=${usd}`;
    const actionHttpsUrl = `${cleanOrigin}/api/actions/trade?${qs}`;
    const solanaActionUri = `solana-action:${actionHttpsUrl}`;
    const dialToUrl = `https://dial.to/?action=${encodeURIComponent(solanaActionUri)}&cluster=devnet`;

    const terminalOrigin =
      typeof window !== 'undefined'
        ? `${window.location.origin}${window.location.pathname}`
        : LIVE_TERMINAL_FALLBACK_URL;
    const deepParams = new URLSearchParams();
    deepParams.set('action', mode);
    deepParams.set('market', marketId);
    if (mode === 'perp') {
      deepParams.set('dir', dir);
      deepParams.set('lev', String(lev));
    } else {
      deepParams.set('outcome', outcome);
    }
    deepParams.set('usd', String(usd));
    const terminalDeepLink = `${terminalOrigin}?${deepParams.toString()}`;

    return { actionHttpsUrl, solanaActionUri, dialToUrl, terminalDeepLink, isPublicHttps };
  }, [actionsOrigin, dir, lev, marketId, mode, outcome, usd]);

  if (!open) return null;

  const copyText = async (text: string, field: 'blink' | 'dial' | 'deeplink') => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedField(field);
      onBlinkCopied();
      setTimeout(() => setCopiedField(null), 1800);
    } catch {
      // ignore clipboard restriction
    }
  };

  const titlePreview =
    mode === 'perp'
      ? `PulsePM v2 — ${lev}x ${dir.toUpperCase()} YES Perp | #${marketId} ${targetMarket?.account.symbol ?? 'SOL'}`
      : `PulsePM v2 — Buy ${outcome.toUpperCase()} Spot | #${marketId} ${targetMarket?.account.symbol ?? 'SOL'}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-3 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Share Solana Actions Blink and Terminal Deep-Link"
    >
      <div className="terminal-panel max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-sky-500/40 bg-[#0b111c] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2">
            <Share2 className="h-4 w-4 text-sky-300" />
            <div>
              <h2 className="text-sm font-bold text-white">
                Solana Actions v{SOLANA_ACTIONS_VERSION} Blink &amp; Trade Link Builder
              </h2>
              <p className="font-mono text-[10px] text-slate-400">
                CAIP-2: {SOLANA_DEVNET_CAIP2} · 1-Signature Atomic Onboarding
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white"
            aria-label="Close Blink Modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-4 p-4 md:grid-cols-12">
          {/* Left: Parameter Configurator */}
          <div className="space-y-3 md:col-span-6">
            <div>
              <div className="flex items-center justify-between gap-2">
                <label className="block font-mono text-[10px] uppercase tracking-wider text-slate-400">
                  Solana Actions v{SOLANA_ACTIONS_VERSION} Endpoint Origin
                </label>
                <span
                  className={`rounded px-1.5 py-0.5 font-mono text-[9px] font-semibold ${
                    urls.isPublicHttps
                      ? 'border border-emerald-500/40 bg-emerald-500/15 text-emerald-300'
                      : 'border border-amber-500/35 bg-amber-500/10 text-amber-200'
                  }`}
                >
                  {urls.isPublicHttps ? 'PUBLIC HTTPS EDGE' : 'LOCAL ACTIONS SERVER'}
                </span>
              </div>
              <input
                type="url"
                value={actionsOrigin}
                onChange={(e) => setActionsOrigin(e.target.value)}
                placeholder="http://127.0.0.1:8787 or https://<your-worker>.workers.dev"
                className="mt-1 w-full rounded border border-slate-700 bg-[#070b11] px-2.5 py-1.5 font-mono text-xs text-sky-200 outline-none focus:border-sky-500"
              />
              {!urls.isPublicHttps && (
                <p className="mt-1 font-mono text-[9.5px] text-slate-400">
                  Run local server via <span className="text-sky-300">npm --prefix actions start</span> or deploy via{' '}
                  <span className="text-violet-300">actions/wrangler.toml</span> &amp; set{' '}
                  <span className="text-slate-200">VITE_ACTIONS_BASE_URL</span>.
                </p>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="block font-mono text-[10px] uppercase text-slate-400">
                  Market
                </label>
                <select
                  value={marketId}
                  onChange={(e) => setMarketId(e.target.value)}
                  className="mt-1 w-full rounded border border-slate-700 bg-[#070b11] px-2 py-1.5 font-mono text-xs text-white outline-none focus:border-violet-500"
                >
                  {markets.map((m) => (
                    <option key={m.account.marketId.toString()} value={m.account.marketId.toString()}>
                      #{m.account.marketId.toString()} {m.account.symbol}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="block font-mono text-[10px] uppercase text-slate-400">
                  Mode
                </label>
                <div className="mt-1 grid grid-cols-2 gap-1 rounded border border-slate-800 bg-[#070b11] p-0.5">
                  <button
                    type="button"
                    onClick={() => setMode('perp')}
                    className={`rounded py-1 font-mono text-[11px] font-semibold ${
                      mode === 'perp' ? 'bg-violet-600 text-white' : 'text-slate-400'
                    }`}
                  >
                    5x Perp
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('spot')}
                    className={`rounded py-1 font-mono text-[11px] font-semibold ${
                      mode === 'spot' ? 'bg-emerald-600 text-white' : 'text-slate-400'
                    }`}
                  >
                    Spot
                  </button>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="block font-mono text-[10px] uppercase text-slate-400">
                  {mode === 'perp' ? 'Direction' : 'Outcome'}
                </label>
                {mode === 'perp' ? (
                  <select
                    value={dir}
                    onChange={(e) => setDir(e.target.value as 'long' | 'short')}
                    className="mt-1 w-full rounded border border-slate-700 bg-[#070b11] px-2 py-1.5 font-mono text-xs text-white"
                  >
                    <option value="long">LONG YES</option>
                    <option value="short">SHORT YES</option>
                  </select>
                ) : (
                  <select
                    value={outcome}
                    onChange={(e) => setOutcome(e.target.value as 'yes' | 'no')}
                    className="mt-1 w-full rounded border border-slate-700 bg-[#070b11] px-2 py-1.5 font-mono text-xs text-white"
                  >
                    <option value="yes">BUY YES</option>
                    <option value="no">BUY NO</option>
                  </select>
                )}
              </div>

              <div>
                <label className="block font-mono text-[10px] uppercase text-slate-400">
                  Leverage
                </label>
                <input
                  type="number"
                  min={1}
                  max={5}
                  step={0.5}
                  disabled={mode !== 'perp'}
                  value={lev}
                  onChange={(e) => setLev(Math.min(5, Math.max(1, Number(e.target.value) || 1)))}
                  className="mt-1 w-full rounded border border-slate-700 bg-[#070b11] px-2 py-1.5 font-mono text-xs text-white disabled:opacity-40"
                />
              </div>

              <div>
                <label className="block font-mono text-[10px] uppercase text-slate-400">
                  Amount ($)
                </label>
                <input
                  type="number"
                  min={1}
                  max={10000}
                  step={50}
                  value={usd}
                  onChange={(e) => setUsd(Math.max(1, Number(e.target.value) || 1))}
                  className="mt-1 w-full rounded border border-slate-700 bg-[#070b11] px-2 py-1.5 font-mono text-xs text-white"
                />
              </div>
            </div>

            {/* Generated URLs: Universal Terminal Deep-Link (100% Live) First + Solana Actions v2.2.1 Blink */}
            <div className="space-y-2 pt-1">
              <div className="rounded-md border border-violet-500/40 bg-violet-500/[0.08] p-2">
                <div className="flex items-center justify-between font-mono text-[10px] text-violet-200">
                  <span className="inline-flex items-center gap-1.5 font-semibold">
                    <span>1. Universal Terminal Deep-Link</span>
                    <span className="rounded bg-emerald-500/20 px-1 py-0.5 text-[9px] font-bold text-emerald-300">
                      100% LIVE
                    </span>
                  </span>
                  <button
                    type="button"
                    onClick={() => copyText(urls.terminalDeepLink, 'deeplink')}
                    className="inline-flex items-center gap-1 rounded border border-violet-400/50 bg-violet-600/30 px-1.5 py-0.5 text-[10px] font-semibold text-violet-100 hover:bg-violet-600/45"
                  >
                    {copiedField === 'deeplink' ? <Check className="h-3 w-3" /> : <Link2 className="h-3 w-3" />}
                    <span>{copiedField === 'deeplink' ? 'Copied' : 'Copy Link'}</span>
                  </button>
                </div>
                <div className="mt-1 truncate font-mono text-[10px] text-slate-200">
                  {urls.terminalDeepLink}
                </div>
              </div>

              <div className="terminal-inset rounded-md p-2">
                <div className="flex items-center justify-between font-mono text-[10px] text-sky-300">
                  <span>2. Solana Actions v{SOLANA_ACTIONS_VERSION} Blink URI</span>
                  <button
                    type="button"
                    onClick={() => copyText(urls.solanaActionUri, 'blink')}
                    className="inline-flex items-center gap-1 rounded border border-sky-500/40 bg-sky-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-sky-200 hover:bg-sky-500/25"
                  >
                    {copiedField === 'blink' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedField === 'blink' ? 'Copied' : 'Copy Blink'}</span>
                  </button>
                </div>
                <div className="mt-1 truncate font-mono text-[10px] text-slate-300">
                  {urls.solanaActionUri}
                </div>
              </div>
            </div>

            <div className="flex flex-wrap gap-2">
              <button
                type="button"
                onClick={() => {
                  onApplyDeepLink({
                    tab: mode,
                    marketId,
                    isBuy: true,
                    outcome: outcome === 'no' ? 1 : 0,
                    perpDir: dir === 'short' ? 1 : 0,
                    leverageX: lev,
                    amountUsd: usd,
                    sourceLabel: 'Blink Deep-Link Preview',
                  });
                  onBlinkCopied();
                  onClose();
                }}
                className="flex-1 rounded-md bg-violet-600 px-3 py-2 text-xs font-bold text-white hover:bg-violet-500"
              >
                Test Prefill in Terminal
              </button>
              {urls.isPublicHttps ? (
                <a
                  href={urls.dialToUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={() => onBlinkCopied()}
                  className="inline-flex items-center gap-1 rounded-md border border-sky-500/45 bg-sky-500/15 px-3 py-2 text-xs font-bold text-sky-200 hover:bg-sky-500/25"
                >
                  <span>Open dial.to</span>
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              ) : (
                <button
                  type="button"
                  disabled
                  aria-disabled="true"
                  title="dial.to cloud requires a public HTTPS Solana Actions origin; deploy actions/wrangler.toml and configure VITE_ACTIONS_BASE_URL to enable."
                  className="inline-flex cursor-not-allowed items-center gap-1 rounded-md border border-slate-700 bg-slate-900/70 px-3 py-2 text-xs font-bold text-slate-400 opacity-75"
                >
                  <span>dial.to (Requires HTTPS Origin)</span>
                </button>
              )}
            </div>
          </div>

          {/* Right: Live Solflare / Dialect Blink Card Preview */}
          <div className="md:col-span-6">
            <div className="rounded-xl border border-slate-700/80 bg-[#070b11] p-3.5 shadow-inner">
              <div className="flex items-center justify-between font-mono text-[10px] text-slate-400">
                <span className="inline-flex items-center gap-1 text-sky-300">
                  <Sparkles className="h-3 w-3" />
                  <span>Solflare / Dialect Blink Card</span>
                </span>
                <span className="rounded bg-violet-500/15 px-1.5 py-0.5 text-violet-300">
                  v{SOLANA_ACTIONS_VERSION} · Devnet
                </span>
              </div>

              <div className="mt-2.5 flex items-center gap-3 rounded-lg border border-slate-800 bg-gradient-to-br from-violet-950/60 via-[#0c121e] to-emerald-950/40 p-3">
                <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-lg border border-violet-500/40 bg-violet-600/25 font-mono text-xs font-bold text-violet-100">
                  PPM
                </div>
                <div className="min-w-0">
                  <div className="truncate text-xs font-bold text-white">{titlePreview}</div>
                  <div className="mt-0.5 line-clamp-2 text-[11px] text-slate-300">
                    {targetMarket?.account.question ??
                      'Manipulation-Proof 5x Binary Perps & Dynamic pm-AMM settled trustlessly by Pyth.'}
                  </div>
                </div>
              </div>

              <p className="mt-2.5 text-[11px] leading-relaxed text-slate-400">
                1-signature atomic onboarding automatically bundles{' '}
                <span className="font-mono text-emerald-300">InitAndFaucet (+10k tUSDC)</span> for
                first-time Devnet wallets.
              </p>

              <div className="mt-3 grid grid-cols-3 gap-1.5">
                {[50, 200, 500].map((preset) => (
                  <button
                    key={preset}
                    type="button"
                    onClick={() => setUsd(preset)}
                    className={`rounded-md border py-1.5 font-mono text-[11px] font-bold transition ${
                      usd === preset
                        ? 'border-violet-400 bg-violet-600 text-white'
                        : 'border-slate-700 bg-slate-900 text-slate-200 hover:border-slate-500'
                    }`}
                  >
                    {mode === 'perp' ? `${lev}x $${preset}` : `$${preset}`}
                  </button>
                ))}
              </div>

              <div className="mt-2 flex items-center gap-1.5 rounded-md border border-slate-800 bg-[#0b1019] px-2.5 py-1.5">
                <span className="flex-1 font-mono text-[11px] text-slate-400">
                  Custom: ${usd} Test-USDC
                </span>
                <span className="rounded bg-emerald-600/90 px-2.5 py-1 font-mono text-[10px] font-bold text-white">
                  Sign 1-Sig TX
                </span>
              </div>

              <div className="mt-2.5 border-t border-slate-800/80 pt-2 font-mono text-[9.5px] text-slate-500">
                Headers: X-Action-Version: {SOLANA_ACTIONS_VERSION} · X-Blockchain-Ids:{' '}
                {SOLANA_DEVNET_CAIP2}
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
