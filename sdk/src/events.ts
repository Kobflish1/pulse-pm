import { Connection, PublicKey } from '@solana/web3.js';
import {
  BinaryReader,
  BinaryWriter,
  type MarketStatusValue,
  type PerpDirectionValue,
  decodeBase64,
} from './borsh.js';
import { FP_SCALE_NUM, USDC_UNIT, getProgramId } from './config.js';

/** 8-byte ASCII prefix for all PulsePM v2 structured `sol_log_data` telemetry (`program/src/events.rs`). */
export const EVENT_MAGIC = 'PPMEVT02';

export const EVENT_KIND_SWAP = 1 as const;
export const EVENT_KIND_PERP = 2 as const;
export const EVENT_KIND_RESOLVE = 3 as const;

export const EVENT_SIZES = {
  SWAP: 98,
  PERP: 90,
  RESOLVE: 59,
} as const;

export const PerpEventAction = {
  Open: 0,
  Close: 1,
  PartialLiq: 2,
  FullLiq: 3,
  Adl: 4,
  ResolvedSweep: 5,
} as const;
export type PerpEventActionValue = (typeof PerpEventAction)[keyof typeof PerpEventAction];

/** Fixed 98-byte `SwapEvent` (`PPMEVT02`, `kind = 1`). */
export interface PulseSwapEvent {
  magic: string;
  kind: typeof EVENT_KIND_SWAP;
  marketId: bigint;
  trader: PublicKey;
  flags: number;
  isBuy: boolean;
  outcome: 0 | 1;
  amountInE6: bigint;
  amountOutE6: bigint;
  feeE6: bigint;
  spotProbE9: bigint;
  ewmaProbE9: bigint;
  ts: bigint;
}

/** Fixed 90-byte `PerpEvent` (`PPMEVT02`, `kind = 2`). */
export interface PulsePerpEvent {
  magic: string;
  kind: typeof EVENT_KIND_PERP;
  marketId: bigint;
  trader: PublicKey;
  actionDir: number;
  action: PerpEventActionValue;
  direction: PerpDirectionValue;
  sizeDeltaE6: bigint;
  fillProbE9: bigint;
  ewmaProbE9: bigint;
  pnlOrBountyE6: bigint;
  ts: bigint;
}

/** Fixed 59-byte `ResolveEvent` (`PPMEVT02`, `kind = 3`). */
export interface PulseResolveEvent {
  magic: string;
  kind: typeof EVENT_KIND_RESOLVE;
  marketId: bigint;
  outcome: MarketStatusValue;
  isPyth: boolean;
  settledSpotE6: bigint;
  settledConfE6: bigint;
  pythSlot: bigint;
  bountyE6: bigint;
  ts: bigint;
}

export type PulseProgramEvent = PulseSwapEvent | PulsePerpEvent | PulseResolveEvent;

export interface IndexedPulseEvent {
  signature: string;
  slot: number;
  blockTime: number | null;
  event: PulseProgramEvent;
}

export interface TradeTapePoint {
  signature: string;
  slot: number;
  ts: number;
  marketId: number;
  kind: 'swap' | 'perp' | 'resolve';
  sideLabel: string;
  notionalUsd: number;
  spotProb: number;
  ewmaProb: number;
  feeOrPnlUsd: number;
  trader?: string;
}

/** Hard ceiling for bounded RPC log backfill per `RULING-07`. */
export const MAX_EVENT_HISTORY_LIMIT = 25;

/** Default JSON-RPC batch size for `getTransactions` to avoid public Devnet HTTP 429 bursts. */
export const DEFAULT_EVENT_TX_CHUNK_SIZE = 3;

/** Default pacing delay (ms) between `getTransactions` chunks on public Devnet RPC. */
export const DEFAULT_EVENT_TX_CHUNK_DELAY_MS = 400;

export function packSwapFlags(isBuy: boolean, outcome: 0 | 1): number {
  return ((isBuy ? 1 : 0) << 1) | (outcome & 1);
}

export function packPerpActionDir(
  action: PerpEventActionValue,
  direction: PerpDirectionValue,
): number {
  return (action << 1) | (direction & 1);
}

/** Encode `SwapEvent` (exact 98-byte wire parity with `program/src/events.rs`). */
export function encodeSwapEvent(ev: Omit<PulseSwapEvent, 'magic' | 'kind' | 'flags'>): Uint8Array {
  return new BinaryWriter(EVENT_SIZES.SWAP)
    .writeFixedAsciiTag(EVENT_MAGIC)
    .writeU8(EVENT_KIND_SWAP)
    .writeU64(ev.marketId)
    .writePubkey(ev.trader)
    .writeU8(packSwapFlags(ev.isBuy, ev.outcome))
    .writeU64(ev.amountInE6)
    .writeU64(ev.amountOutE6)
    .writeU64(ev.feeE6)
    .writeU64(ev.spotProbE9)
    .writeU64(ev.ewmaProbE9)
    .writeI64(ev.ts)
    .toUint8Array();
}

/** Decode `SwapEvent` (98 bytes). */
export function decodeSwapEvent(data: Uint8Array): PulseSwapEvent {
  if (data.length !== EVENT_SIZES.SWAP) {
    throw new Error(`Invalid SwapEvent length: expected ${EVENT_SIZES.SWAP}, got ${data.length}`);
  }
  const r = new BinaryReader(data);
  const magic = r.readTag();
  if (magic !== EVENT_MAGIC) {
    throw new Error(`Invalid event magic: expected ${EVENT_MAGIC}, got ${magic}`);
  }
  const kind = r.readU8();
  if (kind !== EVENT_KIND_SWAP) {
    throw new Error(`Invalid SwapEvent kind: expected ${EVENT_KIND_SWAP}, got ${kind}`);
  }
  const marketId = r.readU64();
  const trader = r.readPubkey();
  const flags = r.readU8();
  return {
    magic,
    kind: EVENT_KIND_SWAP,
    marketId,
    trader,
    flags,
    isBuy: ((flags >> 1) & 1) !== 0,
    outcome: (flags & 1) as 0 | 1,
    amountInE6: r.readU64(),
    amountOutE6: r.readU64(),
    feeE6: r.readU64(),
    spotProbE9: r.readU64(),
    ewmaProbE9: r.readU64(),
    ts: r.readI64(),
  };
}

/** Encode `PerpEvent` (exact 90-byte wire parity with `program/src/events.rs`). */
export function encodePerpEvent(
  ev: Omit<PulsePerpEvent, 'magic' | 'kind' | 'actionDir'>,
): Uint8Array {
  return new BinaryWriter(EVENT_SIZES.PERP)
    .writeFixedAsciiTag(EVENT_MAGIC)
    .writeU8(EVENT_KIND_PERP)
    .writeU64(ev.marketId)
    .writePubkey(ev.trader)
    .writeU8(packPerpActionDir(ev.action, ev.direction))
    .writeU64(ev.sizeDeltaE6)
    .writeU64(ev.fillProbE9)
    .writeU64(ev.ewmaProbE9)
    .writeI64(ev.pnlOrBountyE6)
    .writeI64(ev.ts)
    .toUint8Array();
}

/** Decode `PerpEvent` (90 bytes). */
export function decodePerpEvent(data: Uint8Array): PulsePerpEvent {
  if (data.length !== EVENT_SIZES.PERP) {
    throw new Error(`Invalid PerpEvent length: expected ${EVENT_SIZES.PERP}, got ${data.length}`);
  }
  const r = new BinaryReader(data);
  const magic = r.readTag();
  if (magic !== EVENT_MAGIC) {
    throw new Error(`Invalid event magic: expected ${EVENT_MAGIC}, got ${magic}`);
  }
  const kind = r.readU8();
  if (kind !== EVENT_KIND_PERP) {
    throw new Error(`Invalid PerpEvent kind: expected ${EVENT_KIND_PERP}, got ${kind}`);
  }
  const marketId = r.readU64();
  const trader = r.readPubkey();
  const actionDir = r.readU8();
  return {
    magic,
    kind: EVENT_KIND_PERP,
    marketId,
    trader,
    actionDir,
    action: (actionDir >> 1) as PerpEventActionValue,
    direction: (actionDir & 1) as PerpDirectionValue,
    sizeDeltaE6: r.readU64(),
    fillProbE9: r.readU64(),
    ewmaProbE9: r.readU64(),
    pnlOrBountyE6: r.readI64(),
    ts: r.readI64(),
  };
}

/** Encode `ResolveEvent` (exact 59-byte wire parity with `program/src/events.rs`). */
export function encodeResolveEvent(ev: Omit<PulseResolveEvent, 'magic' | 'kind'>): Uint8Array {
  return new BinaryWriter(EVENT_SIZES.RESOLVE)
    .writeFixedAsciiTag(EVENT_MAGIC)
    .writeU8(EVENT_KIND_RESOLVE)
    .writeU64(ev.marketId)
    .writeU8(ev.outcome)
    .writeU8(ev.isPyth ? 1 : 0)
    .writeU64(ev.settledSpotE6)
    .writeU64(ev.settledConfE6)
    .writeU64(ev.pythSlot)
    .writeU64(ev.bountyE6)
    .writeI64(ev.ts)
    .toUint8Array();
}

/** Decode `ResolveEvent` (59 bytes). */
export function decodeResolveEvent(data: Uint8Array): PulseResolveEvent {
  if (data.length !== EVENT_SIZES.RESOLVE) {
    throw new Error(
      `Invalid ResolveEvent length: expected ${EVENT_SIZES.RESOLVE}, got ${data.length}`,
    );
  }
  const r = new BinaryReader(data);
  const magic = r.readTag();
  if (magic !== EVENT_MAGIC) {
    throw new Error(`Invalid event magic: expected ${EVENT_MAGIC}, got ${magic}`);
  }
  const kind = r.readU8();
  if (kind !== EVENT_KIND_RESOLVE) {
    throw new Error(`Invalid ResolveEvent kind: expected ${EVENT_KIND_RESOLVE}, got ${kind}`);
  }
  return {
    magic,
    kind: EVENT_KIND_RESOLVE,
    marketId: r.readU64(),
    outcome: r.readU8() as MarketStatusValue,
    isPyth: r.readU8() !== 0,
    settledSpotE6: r.readU64(),
    settledConfE6: r.readU64(),
    pythSlot: r.readU64(),
    bountyE6: r.readU64(),
    ts: r.readI64(),
  };
}

/**
 * Decodes raw bytes from a single `sol_log_data` frame into a typed `PulseProgramEvent`.
 * Returns `null` for non-`PPMEVT02` payloads so foreign program logs are safely skipped.
 */
export function decodeProgramEvent(bytes: Uint8Array): PulseProgramEvent | null {
  if (bytes.length < 9) return null;
  // Fast ASCII check for "PPMEVT02"
  if (
    bytes[0] !== 0x50 || // P
    bytes[1] !== 0x50 || // P
    bytes[2] !== 0x4d || // M
    bytes[3] !== 0x45 || // E
    bytes[4] !== 0x56 || // V
    bytes[5] !== 0x54 || // T
    bytes[6] !== 0x30 || // 0
    bytes[7] !== 0x32 // 2
  ) {
    return null;
  }
  const kind = bytes[8];
  try {
    if (kind === EVENT_KIND_SWAP && bytes.length === EVENT_SIZES.SWAP) {
      return decodeSwapEvent(bytes);
    }
    if (kind === EVENT_KIND_PERP && bytes.length === EVENT_SIZES.PERP) {
      return decodePerpEvent(bytes);
    }
    if (kind === EVENT_KIND_RESOLVE && bytes.length === EVENT_SIZES.RESOLVE) {
      return decodeResolveEvent(bytes);
    }
  } catch {
    return null;
  }
  return null;
}

const PROGRAM_PREFIX = 'Program ';
const PROGRAM_DATA_PREFIX = 'Program data: ';

function parseProgramLifecycle(line: string): { kind: 'invoke' | 'end'; programId: string } | null {
  if (!line.startsWith(PROGRAM_PREFIX)) return null;
  const rest = line.slice(PROGRAM_PREFIX.length);
  const firstSpace = rest.indexOf(' ');
  if (firstSpace <= 0) return null;
  const pid = rest.slice(0, firstSpace);
  if (pid === 'log:' || pid === 'data:' || pid === 'return:' || pid === 'consumed') {
    return null;
  }
  const tail = rest.slice(firstSpace + 1);
  if (tail.startsWith('invoke [') && tail.endsWith(']')) {
    return { kind: 'invoke', programId: pid };
  }
  if (tail === 'success' || tail.startsWith('failed:')) {
    return { kind: 'end', programId: pid };
  }
  return null;
}

/**
 * Extracts all `PPMEVT02` structured events from Solana transaction `meta.logMessages`
 * with CPI-safe invocation-stack attribution.
 *
 * Defaults `programId` to `getProgramId()` so forged `PPMEVT02` frames emitted by foreign
 * or nested CPI programs are strictly rejected. Pass `programId = null` only when explicitly
 * decoding raw unattributed log lines without runtime `Program <id> invoke [N]` frames.
 */
export function decodeProgramEventsFromLogs(
  logs: readonly string[],
  programId?: string | PublicKey | null,
): PulseProgramEvent[] {
  const targetPid =
    programId === null
      ? null
      : typeof programId === 'string'
        ? programId
        : (programId ?? getProgramId()).toBase58();

  const out: PulseProgramEvent[] = [];
  const callStack: string[] = [];

  for (const line of logs) {
    const lifecycle = parseProgramLifecycle(line);
    if (lifecycle) {
      if (lifecycle.kind === 'invoke') {
        callStack.push(lifecycle.programId);
      } else if (callStack.length > 0) {
        if (callStack[callStack.length - 1] === lifecycle.programId) {
          callStack.pop();
        } else {
          const idx = callStack.lastIndexOf(lifecycle.programId);
          if (idx >= 0) {
            callStack.length = idx;
          }
        }
      }
      continue;
    }

    if (!line.startsWith(PROGRAM_DATA_PREFIX)) continue;
    if (targetPid !== null) {
      const activePid = callStack.length > 0 ? callStack[callStack.length - 1] : null;
      if (activePid !== targetPid) continue;
    }

    const payload = line.slice(PROGRAM_DATA_PREFIX.length).trim();
    if (!payload) continue;
    // `sol_log_data` emits space-separated base64 chunks; PulsePM emits 1 chunk per event.
    for (const chunk of payload.split(/\s+/)) {
      if (!chunk) continue;
      try {
        const raw = decodeBase64(chunk);
        const ev = decodeProgramEvent(raw);
        if (ev) out.push(ev);
      } catch {
        // Ignore non-PulsePM or non-base64 log data chunks
      }
    }
  }
  return out;
}

/** Converts an `IndexedPulseEvent` into a flat UI-ready chart & trade-tape point. */
export function eventToTapePoint(indexed: IndexedPulseEvent): TradeTapePoint {
  const { event, signature, slot } = indexed;
  if (event.kind === EVENT_KIND_SWAP) {
    const sideLabel = `${event.isBuy ? 'BUY' : 'SELL'} ${event.outcome === 0 ? 'YES' : 'NO'}`;
    const notionalE6 = event.isBuy ? event.amountInE6 : event.amountOutE6 + event.feeE6;
    return {
      signature,
      slot,
      ts: Number(event.ts),
      marketId: Number(event.marketId),
      kind: 'swap',
      sideLabel,
      notionalUsd: Number(notionalE6) / USDC_UNIT,
      spotProb: Number(event.spotProbE9) / FP_SCALE_NUM,
      ewmaProb: Number(event.ewmaProbE9) / FP_SCALE_NUM,
      feeOrPnlUsd: -Number(event.feeE6) / USDC_UNIT,
      trader: event.trader.toBase58(),
    };
  }
  if (event.kind === EVENT_KIND_PERP) {
    const actionNames: Record<number, string> = {
      [PerpEventAction.Open]: 'OPEN',
      [PerpEventAction.Close]: 'CLOSE',
      [PerpEventAction.PartialLiq]: 'PARTIAL LIQ',
      [PerpEventAction.FullLiq]: 'FULL LIQ',
      [PerpEventAction.Adl]: 'ADL',
      [PerpEventAction.ResolvedSweep]: 'SWEEP',
    };
    const actionLabel = actionNames[event.action] ?? `ACT_${event.action}`;
    const dirLabel = event.direction === 0 ? 'LONG' : 'SHORT';
    return {
      signature,
      slot,
      ts: Number(event.ts),
      marketId: Number(event.marketId),
      kind: 'perp',
      sideLabel: `${actionLabel} ${dirLabel}`,
      notionalUsd: Number(event.sizeDeltaE6) / USDC_UNIT,
      spotProb: Number(event.fillProbE9) / FP_SCALE_NUM,
      ewmaProb: Number(event.ewmaProbE9) / FP_SCALE_NUM,
      feeOrPnlUsd: Number(event.pnlOrBountyE6) / USDC_UNIT,
      trader: event.trader.toBase58(),
    };
  }
  const finalProb = event.outcome === 1 ? 1 : 0;
  return {
    signature,
    slot,
    ts: Number(event.ts),
    marketId: Number(event.marketId),
    kind: 'resolve',
    sideLabel: `${event.isPyth ? 'PYTH' : 'ADMIN'} ${event.outcome === 1 ? 'YES' : 'NO'}`,
    notionalUsd: Number(event.settledSpotE6) / USDC_UNIT,
    spotProb: finalProb,
    ewmaProb: finalProb,
    feeOrPnlUsd: Number(event.bountyE6) / USDC_UNIT,
  };
}

function isRateLimitError(err: unknown): boolean {
  if (!err) return false;
  const msg = err instanceof Error ? err.message : String(err);
  return msg.includes('429') || msg.toLowerCase().includes('too many requests');
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Executes an RPC operation with bounded exponential backoff on HTTP 429 rate-limit errors.
 */
export async function withRateLimitBackoff<T>(
  fn: () => Promise<T>,
  opts?: { maxRetries?: number; baseDelayMs?: number },
): Promise<T> {
  const maxRetries = Math.max(0, Math.min(opts?.maxRetries ?? 4, 6));
  const baseDelayMs = Math.max(10, opts?.baseDelayMs ?? 250);
  let attempt = 0;
  for (;;) {
    try {
      return await fn();
    } catch (err) {
      if (!isRateLimitError(err) || attempt >= maxRetries) {
        throw err;
      }
      const delayMs = baseDelayMs * (1 << attempt);
      attempt += 1;
      await sleep(delayMs);
    }
  }
}

export interface FetchMarketEventHistoryOptions {
  /** Max signatures to scan; hard-clamped to `<= 25` (`MAX_EVENT_HISTORY_LIMIT`) per RULING-07. */
  limit?: number;
  /** Optional market ID filter to guard against multi-market transactions. */
  marketId?: bigint;
  /** Optional PulsePM program ID override for CPI-safe log attribution (defaults to `getProgramId()`). */
  programId?: string | PublicKey;
  /** Max HTTP 429 retry attempts (default 4). */
  maxRetries?: number;
  /** Base exponential backoff delay in ms (default 250ms). */
  baseDelayMs?: number;
  /** Max transactions per `getTransactions` JSON-RPC batch (default 3, clamped 1..10). */
  chunkSize?: number;
  /** Pacing delay in ms between `getTransactions` chunks (default 400ms). */
  chunkDelayMs?: number;
}

/**
 * Bounded RPC event indexer (`RULING-07`):
 * - Hard-caps `getSignaturesForAddress` backfill at `limit <= 25`
 * - Strictly skips failed transactions (`err === null` only)
 * - Chunks `getTransactions` batches (default `<= 3` with `>= 400ms` pacing) to avoid Devnet HTTP 429
 * - Retries HTTP 429 with exponential backoff
 * - Returns chronologically sorted (`ts` asc, `slot` asc) `IndexedPulseEvent[]`
 */
export async function fetchMarketEventHistory(
  connection: Connection,
  marketPda: PublicKey,
  opts?: FetchMarketEventHistoryOptions,
): Promise<IndexedPulseEvent[]> {
  const limit = Math.min(Math.max(1, Math.trunc(opts?.limit ?? MAX_EVENT_HISTORY_LIMIT)), MAX_EVENT_HISTORY_LIMIT);
  const retryOpts = {
    maxRetries: opts?.maxRetries ?? 4,
    baseDelayMs: opts?.baseDelayMs ?? 250,
  };
  const chunkSize = Math.min(
    Math.max(1, Math.trunc(opts?.chunkSize ?? DEFAULT_EVENT_TX_CHUNK_SIZE)),
    10,
  );
  const chunkDelayMs = Math.max(
    0,
    Math.trunc(opts?.chunkDelayMs ?? DEFAULT_EVENT_TX_CHUNK_DELAY_MS),
  );

  const sigInfos = await withRateLimitBackoff(
    () => connection.getSignaturesForAddress(marketPda, { limit }, 'confirmed'),
    retryOpts,
  );

  // Filter strictly for succeeded transactions (`err === null`)
  const validSigs = sigInfos.filter((s) => s.err === null);
  if (validSigs.length === 0) return [];

  const signatures = validSigs.map((s) => s.signature);

  // Prefer paced small batched RPC calls (`getTransactions`), falling back to individual `getTransaction`
  let txs: Array<{
    slot: number;
    blockTime?: number | null;
    meta?: { err: unknown; logMessages?: string[] | null } | null;
  } | null>;

  if (typeof connection.getTransactions === 'function') {
    txs = [];
    for (let offset = 0; offset < signatures.length; offset += chunkSize) {
      if (offset > 0 && chunkDelayMs > 0) {
        await sleep(chunkDelayMs);
      }
      const chunk = signatures.slice(offset, offset + chunkSize);
      const chunkTxs = await withRateLimitBackoff(
        () =>
          connection.getTransactions(chunk, {
            commitment: 'confirmed',
            maxSupportedTransactionVersion: 0,
          }),
        retryOpts,
      );
      txs.push(...chunkTxs);
    }
  } else {
    txs = [];
    for (let i = 0; i < signatures.length; i++) {
      if (i > 0 && chunkDelayMs > 0) {
        await sleep(chunkDelayMs);
      }
      const tx = await withRateLimitBackoff(
        () =>
          connection.getTransaction(signatures[i], {
            commitment: 'confirmed',
            maxSupportedTransactionVersion: 0,
          }),
        retryOpts,
      );
      txs.push(tx);
    }
  }

  const results: IndexedPulseEvent[] = [];
  for (let i = 0; i < validSigs.length; i++) {
    const sigInfo = validSigs[i];
    const tx = txs[i];
    if (!tx || !tx.meta || tx.meta.err !== null) continue;
    const logs = tx.meta.logMessages;
    if (!logs || logs.length === 0) continue;

    const events = decodeProgramEventsFromLogs(logs, opts?.programId);
    for (const event of events) {
      if (opts?.marketId !== undefined && event.marketId !== opts.marketId) continue;
      results.push({
        signature: sigInfo.signature,
        slot: tx.slot ?? sigInfo.slot,
        blockTime: tx.blockTime ?? sigInfo.blockTime ?? null,
        event,
      });
    }
  }

  results.sort((a, b) => {
    if (a.event.ts !== b.event.ts) {
      return a.event.ts < b.event.ts ? -1 : 1;
    }
    return a.slot - b.slot;
  });

  return results;
}
