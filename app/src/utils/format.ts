function normalizeZero(v: number, decimals: number): number {
  if (!Number.isFinite(v)) return 0;
  const threshold = 0.5 * 10 ** -decimals;
  return Math.abs(v) < threshold ? 0 : v;
}

const INT_FMT = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });

export function fmtInt(v: number): string {
  if (!Number.isFinite(v)) return '0';
  return INT_FMT.format(Math.round(v));
}

export function fmtUsd(v: number, decimals = 2): string {
  const clean = normalizeZero(v, decimals);
  const abs = Math.abs(clean);
  const sign = clean < 0 ? '-' : '';
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function fmtCompactUsd(v: number): string {
  if (!Number.isFinite(v)) return '$0.00';
  const abs = Math.abs(v);
  if (abs < 0.005) return '$0.00';
  const sign = v < 0 ? '-' : '';
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return fmtUsd(v, 2);
}

export function fmtProb(p: number, decimals = 2): string {
  const pct = normalizeZero(p * 100, decimals);
  return `${pct.toFixed(decimals)}%`;
}

export function fmtCents(p: number): string {
  const cents = normalizeZero(p * 100, 1);
  return `${cents.toFixed(1)}¢`;
}

export function fmtBps(bps: number, signed = false): string {
  const rounded = Number.isFinite(bps) ? Math.round(bps) : 0;
  const clean = rounded === 0 ? 0 : rounded;
  const prefix = signed && clean > 0 ? '+' : '';
  return `${prefix}${INT_FMT.format(clean)} bps`;
}

export function fmtSignedPct(v: number, decimals = 2): string {
  const pct = normalizeZero(v * 100, decimals);
  const prefix = pct > 0 ? '+' : '';
  return `${prefix}${pct.toFixed(decimals)}%`;
}

export function fmtTimeUtc(tsMs: number): string {
  const d = new Date(tsMs);
  return d.toLocaleTimeString('en-US', {
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
    timeZone: 'UTC',
  });
}

export function fmtDateShortUtc(tsSec: number): string {
  const d = new Date(tsSec * 1_000);
  const mon = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const day = d.getUTCDate();
  const hh = String(d.getUTCHours()).padStart(2, '0');
  return `${mon} ${day} ${hh}:00`;
}

export function shortKey(key: string, chars = 4): string {
  if (key.length <= chars * 2 + 3) return key;
  return `${key.slice(0, chars)}…${key.slice(-chars)}`;
}

export function fmtCountdown(expiryTsSec: number, nowSec: number): string {
  const diff = Math.max(0, expiryTsSec - nowSec);
  const d = Math.floor(diff / 86_400);
  const h = Math.floor((diff % 86_400) / 3_600);
  const m = Math.floor((diff % 3_600) / 60);
  if (d > 0) return `${d}d ${h}h ${m}m`;
  if (h > 0) return `${h}h ${m}m`;
  return `${m}m`;
}
