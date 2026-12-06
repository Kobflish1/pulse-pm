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

const DEFAULT_PUBLIC_ACTIONS_ORIGIN = 'https://pulsepm-actions.pulsepm-actions.workers.dev';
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
  return { origin: DEFAULT_PUBLIC_ACTIONS_ORIGIN, isPublicConfigured: true };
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
    () =>
      markets.find((m) => m.account.marketId.toString() === marketId) ??
      selectedMarket ??
      markets[0] ??
      null,
    [marketId, markets, selectedMarket],
  );

  const urls = useMemo(() => {
    const cleanOrigin = actionsOrigin.trim().replace(/\/+$/, '') || DEFAULT_PUBLIC_ACTIONS_ORIGIN;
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
      ? `PulsePM v2 — ${lev}x ${dir.toUpperCase()} YES Perp · #${marketId} ${targetMarket?.account.symbol ?? 'SOL'}`
      : `PulsePM v2 — Buy ${outcome.toUpperCase()} Spot · #${marketId} ${targetMarket?.account.symbol ?? 'SOL'}`;

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#16191d]/45 p-3 backdrop-blur-sm sm:p-4"
      role="dialog"
      aria-modal="true"
      aria-label="Share Solana Actions Blink and Terminal Deep-Link"
    >
      <div className="paper-sheet-raised max-h-[92vh] w-full max-w-2xl overflow-y-auto rounded-2xl ring-subtle">
        <div className="flex items-center justify-between px-5 py-3.5 hairline-divider">
          <div className="flex items-center gap-2.5">
            <Share2 className="h-4 w-4 text-atelier-cobalt" />
            <div>
              <h2 className="font-display text-base font-semibold text-ink-primary">
                Solana Actions v{SOLANA_ACTIONS_VERSION} Blink Builder
              </h2>
              <p className="font-mono text-xs text-ink-muted">
                CAIP-2: {SOLANA_DEVNET_CAIP2} · 1-Signature Atomic Onboarding
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-ink-muted hover:bg-linen-folio hover:text-ink-primary"
            aria-label="Close Blink Modal"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="grid grid-cols-1 gap-4 p-5 md:grid-cols-12">
          <div className="space-y-3 md:col-span-6">
            <div>
              <div className="flex items-center justify-between gap-2">
                <label className="text-xs font-semibold text-ink-secondary">
                  Actions v{SOLANA_ACTIONS_VERSION} Edge Origin
                </label>
                <span
                  className={`rounded-full px-2 py-0.5 text-xs font-semibold ${
                    urls.isPublicHttps
                      ? 'bg-atelier-emeraldTint text-atelier-emerald'
                      : 'bg-atelier-ochreTint text-atelier-ochre'
                  }`}
                >
                  {urls.isPublicHttps ? 'Live HTTPS' : 'Local'}
                </span>
              </div>
              <input
                type="url"
                value={actionsOrigin}
                onChange={(e) => setActionsOrigin(e.target.value)}
                className="folio-tray ring-focus-emerald mt-1 w-full rounded-lg px-3 py-2 font-mono text-xs text-atelier-cobalt"
              />
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              <div>
                <label className="text-xs font-semibold text-ink-secondary">Market</label>
                <select
                  value={marketId}
                  onChange={(e) => setMarketId(e.target.value)}
                  className="folio-tray ring-focus-emerald mt-1 w-full rounded-lg px-2.5 py-2 font-mono text-xs text-ink-primary"
                >
                  {markets.map((m) => (
                    <option key={m.account.marketId.toString()} value={m.account.marketId.toString()}>
                      #{m.account.marketId.toString()} {m.account.symbol}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="text-xs font-semibold text-ink-secondary">Mode</label>
                <div className="folio-tray mt-1 grid grid-cols-2 gap-1 rounded-lg p-1">
                  <button
                    type="button"
                    onClick={() => setMode('perp')}
                    className={`rounded-md py-1 text-xs font-semibold transition ${
                      mode === 'perp'
                        ? 'bg-ink-primary text-linen-paper shadow-sm'
                        : 'text-ink-muted hover:text-ink-primary'
                    }`}
                  >
                    5x Perp
                  </button>
                  <button
                    type="button"
                    onClick={() => setMode('spot')}
                    className={`rounded-md py-1 text-xs font-semibold transition ${
                      mode === 'spot'
                        ? 'bg-atelier-emerald text-linen-paper shadow-sm'
                        : 'text-ink-muted hover:text-ink-primary'
                    }`}
                  >
                    Spot
                  </button>
                </div>
              </div>
            </div>

            <div className="grid grid-cols-3 gap-2">
              <div>
                <label className="text-xs font-semibold text-ink-secondary">
                  {mode === 'perp' ? 'Direction' : 'Outcome'}
                </label>
                {mode === 'perp' ? (
                  <select
                    value={dir}
                    onChange={(e) => setDir(e.target.value as 'long' | 'short')}
                    className="folio-tray ring-focus-emerald mt-1 w-full rounded-lg px-2 py-2 font-mono text-xs text-ink-primary"
                  >
                    <option value="long">LONG YES</option>
                    <option value="short">SHORT YES</option>
                  </select>
                ) : (
                  <select
                    value={outcome}
                    onChange={(e) => setOutcome(e.target.value as 'yes' | 'no')}
                    className="folio-tray ring-focus-emerald mt-1 w-full rounded-lg px-2 py-2 font-mono text-xs text-ink-primary"
                  >
                    <option value="yes">BUY YES</option>
                    <option value="no">BUY NO</option>
                  </select>
                )}
              </div>

              <div>
                <label className="text-xs font-semibold text-ink-secondary">Leverage</label>
                <input
                  type="number"
                  min={1}
                  max={5}
                  step={0.5}
                  disabled={mode !== 'perp'}
                  value={lev}
                  onChange={(e) => setLev(Math.min(5, Math.max(1, Number(e.target.value) || 1)))}
                  className="folio-tray ring-focus-emerald mt-1 w-full rounded-lg px-2.5 py-2 font-mono text-xs font-semibold text-ink-primary disabled:opacity-45"
                />
              </div>

              <div>
                <label className="text-xs font-semibold text-ink-secondary">Amount ($)</label>
                <input
                  type="number"
                  min={1}
                  max={10000}
                  step={50}
                  value={usd}
                  onChange={(e) => setUsd(Math.max(1, Number(e.target.value) || 1))}
                  className="folio-tray ring-focus-emerald mt-1 w-full rounded-lg px-2.5 py-2 font-mono text-xs font-semibold text-ink-primary"
                />
              </div>
            </div>

            <div className="space-y-2 pt-1">
              <div className="rounded-xl bg-atelier-emeraldTint p-2.5">
                <div className="flex items-center justify-between text-xs font-semibold text-atelier-emerald">
                  <span>1. Universal Terminal Deep-Link · LIVE</span>
                  <button
                    type="button"
                    onClick={() => copyText(urls.terminalDeepLink, 'deeplink')}
                    className="inline-flex items-center gap-1 rounded-md bg-linen-paper px-2 py-0.5 text-xs font-semibold text-atelier-emerald shadow-sm"
                  >
                    {copiedField === 'deeplink' ? <Check className="h-3 w-3" /> : <Link2 className="h-3 w-3" />}
                    <span>{copiedField === 'deeplink' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
                <div className="mt-1 break-all font-mono text-xs text-ink-secondary">
                  {urls.terminalDeepLink}
                </div>
              </div>

              <div className="folio-tray rounded-xl p-2.5">
                <div className="flex items-center justify-between text-xs font-semibold text-atelier-cobalt">
                  <span>2. Solana Actions v{SOLANA_ACTIONS_VERSION} URI</span>
                  <button
                    type="button"
                    onClick={() => copyText(urls.solanaActionUri, 'blink')}
                    className="inline-flex items-center gap-1 rounded-md bg-linen-paper px-2 py-0.5 text-xs font-semibold text-atelier-cobalt shadow-sm"
                  >
                    {copiedField === 'blink' ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                    <span>{copiedField === 'blink' ? 'Copied' : 'Copy'}</span>
                  </button>
                </div>
                <div className="mt-1 break-all font-mono text-xs text-ink-muted">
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
                className="flex-1 rounded-xl bg-atelier-emerald px-3 py-2.5 text-xs font-bold text-linen-paper transition hover:bg-atelier-emeraldDeep"
              >
                Test Prefill in Terminal
              </button>
              {urls.isPublicHttps && (
                <a
                  href={urls.dialToUrl}
                  target="_blank"
                  rel="noreferrer"
                  onClick={() => onBlinkCopied()}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-atelier-cobaltTint px-3.5 py-2.5 text-xs font-bold text-atelier-cobalt transition hover:bg-[#dce5f6]"
                >
                  <span>Open dial.to</span>
                  <ExternalLink className="h-3.5 w-3.5" />
                </a>
              )}
            </div>
          </div>

          {/* Right: Editorial Dialect / Solflare Blink Card Preview */}
          <div className="md:col-span-6">
            <div className="folio-tray overflow-hidden rounded-2xl p-3.5">
              <div className="flex items-center justify-between text-xs text-ink-muted">
                <span className="inline-flex items-center gap-1 font-semibold text-atelier-cobalt">
                  <Sparkles className="h-3.5 w-3.5" />
                  <span>Solflare / Dialect Blink Card</span>
                </span>
                <span className="font-mono text-xs font-semibold text-ink-secondary">
                  v{SOLANA_ACTIONS_VERSION}
                </span>
              </div>

              <div className="mt-3 overflow-hidden rounded-xl bg-linen-paper shadow-paper">
                <img
                  src="./hero-relief.webp"
                  alt="PulsePM editorial Gaussian curve relief"
                  className="h-32 w-full object-cover object-center"
                />
                <div className="space-y-2 p-3.5">
                  <div className="font-display text-sm font-semibold leading-snug text-ink-primary">
                    {titlePreview}
                  </div>
                  <p className="text-xs leading-relaxed text-ink-muted">
                    {targetMarket?.account.question ??
                      'Flash-shielded 5x binary perps and dynamic Gaussian pools on Solana.'}
                  </p>
                  <div className="grid grid-cols-2 gap-2 pt-1 font-mono text-xs tabular-nums">
                    <div className="folio-tray rounded-lg px-2.5 py-1.5">
                      <span className="font-sans text-xs text-ink-muted">Notional</span>
                      <div className="font-semibold text-ink-primary">${usd.toLocaleString('en-US')}</div>
                    </div>
                    <div className="folio-tray rounded-lg px-2.5 py-1.5">
                      <span className="font-sans text-xs text-ink-muted">Onboarding</span>
                      <div className="font-semibold text-atelier-emerald">1-Sig Atomic</div>
                    </div>
                  </div>
                  <div className="rounded-lg bg-atelier-emerald py-2 text-center text-xs font-bold text-linen-paper">
                    {mode === 'perp'
                      ? `Open ${lev}x ${dir.toUpperCase()} · $${usd.toLocaleString('en-US')}`
                      : `Buy ${outcome.toUpperCase()} · $${usd.toLocaleString('en-US')}`}
                  </div>
                </div>
              </div>
              <p className="mt-2.5 text-xs text-ink-muted">
                Live Cloudflare Workers edge returns unsigned Devnet transactions with 16 KB payload protection and automatic resolved-market gating.
              </p>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
