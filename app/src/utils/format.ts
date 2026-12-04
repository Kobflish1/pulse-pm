export function fmtUsd(v: number, decimals = 2): string {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function fmtCompactUsd(v: number): string {
  const abs = Math.abs(v);
  const sign = v < 0 ? '-' : '';
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(1)}K`;
  return fmtUsd(v, 2);
}

export function fmtProb(p: number, decimals = 2): string {
  return `${(p * 100).toFixed(decimals)}%`;
}

export function fmtCents(p: number): string {
  return `${(p * 100).toFixed(1)}¢`;
}

export function fmtBps(bps: number, signed = false): string {
  const prefix = signed && bps > 0 ? '+' : '';
  return `${prefix}${Math.round(bps)} bps`;
}

export function fmtSignedPct(v: number, decimals = 2): string {
  const prefix = v > 0 ? '+' : '';
  return `${prefix}${(v * 100).toFixed(decimals)}%`;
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
