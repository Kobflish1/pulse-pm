export function fmtUsd(value: number, decimals = 2): string {
  if (!Number.isFinite(value)) return '$0.00';
  const sign = value < 0 ? '-' : '';
  const abs = Math.abs(value);
  return `${sign}$${abs.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  })}`;
}

export function fmtSpotPrice(value: number): string {
  if (value >= 10000) return fmtUsd(value, 0);
  if (value >= 1000) return fmtUsd(value, 1);
  return fmtUsd(value, 2);
}

export function fmtPct(prob: number, decimals = 1): string {
  if (!Number.isFinite(prob)) return '0.0%';
  return `${(prob * 100).toFixed(decimals)}%`;
}

export function fmtProb(prob: number, decimals = 4): string {
  if (!Number.isFinite(prob)) return '0.0000';
  return prob.toFixed(decimals);
}

export function fmtBps(bps: number, decimals = 0): string {
  if (!Number.isFinite(bps)) return '0 bps';
  return `${bps.toFixed(decimals)} bps`;
}

export function fmtInt(n: number): string {
  return Math.round(n).toLocaleString('en-US');
}

export function fmtShares(n: number, decimals = 1): string {
  if (!Number.isFinite(n)) return '0.0';
  return n.toLocaleString('en-US', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

export function shortHash(hash: string, head = 6, tail = 5): string {
  if (hash.length <= head + tail + 3) return hash;
  return `${hash.slice(0, head)}...${hash.slice(-tail)}`;
}

export function fmtHourLabel(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const mo = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const day = d.getUTCDate();
  const hr = String(d.getUTCHours()).padStart(2, '0');
  return `${mo} ${day} ${hr}:00`;
}

export function fmtShortHour(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const mo = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const day = d.getUTCDate();
  const hr = String(d.getUTCHours()).padStart(2, '0');
  return `${mo} ${day} ${hr}:00`;
}

export function fmtShortDate(unixSec: number): string {
  const d = new Date(unixSec * 1000);
  const mo = d.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' });
  const day = d.getUTCDate();
  return `${mo} ${day}`;
}
