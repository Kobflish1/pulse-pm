/**
 * Public copy firewall for all rendered text derived from snapshot receipts or
 * protocol metadata. Ensures plain product English without internal engineering
 * markers or middot-separated chrome strings.
 */

const REPLACEMENTS: ReadonlyArray<readonly [RegExp, string]> = [
  [/2\.0\.0-pass2-hardened/gi, '2.0.0 Hardened'],
  [/\bpass[-_\s]?2\b/gi, 'Hardened'],
  [/\bPPMEVT02\b/g, 'structured binary event'],
  [/\bInitAndFaucet(?:_\d+)?\b/g, 'Devnet Faucet Mint'],
  [/\bSNAPSHOT_REPLAY\b/g, 'Verified Devnet Snapshot'],
  [/\bO\(1\)\s*/g, ''],
  [/\bTag\s+14\b/gi, 'Pyth Settlement'],
  [/\bQ40\s+MasterChef\s+Acc\b/gi, 'LP Fee Accumulator'],
  [/\b[a-z][a-z0-9_]*_e(?:6|8|9|12|18)\b/gi, 'fixed-point ledger unit'],
  [/\bone frozen snapshot\b/gi, 'the verified Devnet snapshot'],
  [/\bzero numeric drift\b/gi, 'exact vault parity'],
  [/\s*\u00b7\s*/g, ' — '],
  [/\s{2,}/g, ' '],
];

export function sanitizePublicCopy(input: string): string {
  let out = input;
  for (const [pattern, replacement] of REPLACEMENTS) {
    out = out.replace(pattern, replacement);
  }
  return out.trim();
}

export function splitReceiptLabel(rawLabel: string): { action: string; market: string } {
  const parts = rawLabel.split('\u00b7').map((p) => sanitizePublicCopy(p));
  if (parts.length >= 2) {
    return { action: parts[0], market: parts.slice(1).join(' ') };
  }
  return { action: sanitizePublicCopy(rawLabel), market: 'Protocol' };
}

export function cleanReceiptDetail(rawDetail: string): string {
  const firstSegment = rawDetail.split('\u00b7')[0] ?? rawDetail;
  return sanitizePublicCopy(firstSegment);
}
