import { Connection, PublicKey } from '@solana/web3.js';
import { BinaryReader, BinaryWriter, bytesToHex, hexToBytes } from './borsh.js';
import {
  PYTH_FEEDS,
  PYTH_PUSH_ORACLE_PROGRAM_ID,
  PYTH_RECEIVER_PROGRAM_ID,
  type PythFeedRegistryEntry,
  type PythSupportedAsset,
  USDC_UNIT,
} from './config.js';

export { PYTH_PUSH_ORACLE_PROGRAM_ID };

/** Pyth Solana Receiver Program PublicKey (identical on Devnet & Mainnet-Beta). */
export const PYTH_RECEIVER_PUBKEY = new PublicKey(PYTH_RECEIVER_PROGRAM_ID);

/** Pyth Push Oracle Program PublicKey (derives canonical shard-0 sponsored PriceUpdateV2 PDAs). */
export const PYTH_PUSH_ORACLE_PUBKEY = new PublicKey(PYTH_PUSH_ORACLE_PROGRAM_ID);

/** Exact 8-byte Anchor discriminator for Pyth `PriceUpdateV2` (`0x22f123639d7ef4cd`). */
export const PRICE_UPDATE_V2_DISC = Uint8Array.from([
  0x22, 0xf1, 0x23, 0x63, 0x9d, 0x7e, 0xf4, 0xcd,
]);

/** Minimum valid byte length for `PriceUpdateV2` (live Devnet accounts are 134 bytes with 1 trailing pad byte). */
export const PRICE_UPDATE_V2_MIN_LEN = 133;
export const PRICE_UPDATE_V2_LEN = 134;

/** `VerificationLevel::Partial { num_signatures: u8 }` discriminant byte at offset 40. */
export const VERIFICATION_LEVEL_PARTIAL = 0;

/** `VerificationLevel::Full` discriminant byte at offset 40 (rejects `Partial == 0`). */
export const VERIFICATION_LEVEL_FULL = 1;

/** Maximum allowed oracle confidence interval relative to price: 200 bps (2.00%). */
export const MAX_ORACLE_CONF_BPS = 200n;

/** Maximum allowed forward clock skew between oracle `publish_time` and Solana clock: +30s. */
export const MAX_FORWARD_CLOCK_SKEW_SECS = 30n;

/** Tier-1 post-expiry settlement window: `[expiry_ts, expiry_ts + 600]`. */
export const SETTLEMENT_TIER1_WINDOW_SECS = 600n;

/** Tier-2 liveness staleness ceiling when settling after `expiry_ts + 600`: `now_ts - publish_time <= 30`. */
export const SETTLEMENT_TIER2_MAX_AGE_SECS = 30n;

/**
 * Derives the canonical sponsored shard-0 Pyth Push Oracle `PriceUpdateV2` PDA for `feedId`.
 * Exact mirror of Rust `pyth_oracle::derive_pyth_push_shard0_pda`.
 */
export function derivePythPushShard0Pda(feedId: Uint8Array | string): [PublicKey, number] {
  const feedBytes = typeof feedId === 'string' ? hexToBytes(feedId) : feedId;
  if (feedBytes.length !== 32) {
    throw new Error(`Invalid feedId length: expected 32 bytes, got ${feedBytes.length}`);
  }
  const shardBytes = Uint8Array.from([0, 0]); // 0u16.to_le_bytes()
  return PublicKey.findProgramAddressSync([shardBytes, feedBytes], PYTH_PUSH_ORACLE_PUBKEY);
}

export interface DecodedPriceUpdateV2 {
  writeAuthority: PublicKey;
  verificationLevel: number;
  /** Present when `verificationLevel === VERIFICATION_LEVEL_PARTIAL (0)` (Borsh 2-byte enum payload). */
  numSignatures?: number;
  isFullVerification: boolean;
  feedId: Uint8Array;
  feedIdHex: string;
  rawPrice: bigint;
  rawConf: bigint;
  expo: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  emaPrice: bigint;
  emaConf: bigint;
  postedSlot: bigint;
  /** Scaled 6-decimal USDC price (`0n` if rawPrice <= 0, expo out of [-12, 0], or overflows u64). */
  priceE6: bigint;
  /** Scaled 6-decimal USDC confidence rounded up (`0n` if invalid or overflows u64). */
  confE6: bigint;
  priceUsd: number;
  confUsd: number;
  /** Ceiling confidence interval in basis points so `> 200.0 bps` rejections are never masked as `200`. */
  confBps: number;
}

export interface VerifiedPythPrice {
  feedId: Uint8Array;
  feedIdHex: string;
  priceE6: bigint;
  confE6: bigint;
  rawPrice: bigint;
  rawConf: bigint;
  expo: number;
  publishTime: bigint;
  prevPublishTime: bigint;
  postedSlot: bigint;
  priceUsd: number;
  confUsd: number;
}

export interface SettlementWindowCheck {
  ok: boolean;
  tier?: 1 | 2;
  reason?: 'MarketNotExpired' | 'OraclePriceStale' | 'InvalidSettlementWindow';
}

function ceilDivBigInt(num: bigint, den: bigint): bigint {
  if (den === 0n) throw new Error('DivisionByZero');
  if (num === 0n) return 0n;
  return (num - 1n) / den + 1n;
}

/**
 * Exact BigInt mirror of Rust `pyth_oracle::scale_pyth_to_e6`.
 * Scales unsigned raw integer `(raw, expo)` with `expo in [-12, 0]` to 6-decimal USDC (`1e6`) scale.
 */
export function scalePythToE6(raw: bigint, expo: number, roundUp: boolean): bigint {
  if (raw < 0n) {
    throw new Error('InvalidOracleAccount: negative raw value');
  }
  if (!Number.isInteger(expo) || expo < -12 || expo > 0) {
    throw new Error(`InvalidOracleAccount: unsupported expo ${expo} (expected [-12, 0])`);
  }
  let scaled: bigint;
  if (expo <= -6) {
    const divisor = 10n ** BigInt(-6 - expo);
    scaled = roundUp ? ceilDivBigInt(raw, divisor) : raw / divisor;
  } else {
    const mult = 10n ** BigInt(6 + expo);
    scaled = raw * mult;
  }
  if (scaled > 0xffffffffffffffffn) {
    throw new Error('MathOverflow: scaled price exceeds u64');
  }
  return scaled;
}

/**
 * Zero-copy binary decoder for Pyth Solana Receiver `PriceUpdateV2` (133–134 bytes).
 * Correctly decodes both `VerificationLevel::Full` (1-byte tag) and
 * `VerificationLevel::Partial { num_signatures: u8 }` (2-byte enum payload, 134 bytes total).
 * Exact offset-for-offset match to `program/src/pyth_oracle.rs`.
 */
export function decodePriceUpdateV2(data: Uint8Array): DecodedPriceUpdateV2 {
  if (data.length < PRICE_UPDATE_V2_MIN_LEN) {
    throw new Error(
      `InvalidOracleAccount: PriceUpdateV2 too short (${data.length} < ${PRICE_UPDATE_V2_MIN_LEN})`,
    );
  }
  for (let i = 0; i < 8; i++) {
    if (data[i] !== PRICE_UPDATE_V2_DISC[i]) {
      throw new Error('InvalidOracleAccount: invalid PriceUpdateV2 discriminator');
    }
  }

  const r = new BinaryReader(data);
  r.readFixedBytes(8); // discriminator [0..8]
  const writeAuthority = r.readPubkey(); // [8..40]
  const verificationLevel = r.readU8(); // [40]

  let numSignatures: number | undefined;
  if (verificationLevel === VERIFICATION_LEVEL_PARTIAL) {
    if (data.length < PRICE_UPDATE_V2_LEN) {
      throw new Error(
        `InvalidOracleAccount: Partial PriceUpdateV2 too short (${data.length} < ${PRICE_UPDATE_V2_LEN})`,
      );
    }
    numSignatures = r.readU8(); // [41] for Partial
  } else if (verificationLevel !== VERIFICATION_LEVEL_FULL) {
    throw new Error(
      `InvalidOracleAccount: unknown VerificationLevel discriminant (${verificationLevel})`,
    );
  }

  const feedId = r.readFixedBytes(32); // [41..73] Full, [42..74] Partial
  const rawPrice = r.readI64(); // [73..81] Full
  const rawConf = r.readU64(); // [81..89] Full
  const expo = r.readI32(); // [89..93] Full
  const publishTime = r.readI64(); // [93..101] Full
  const prevPublishTime = r.readI64(); // [101..109] Full
  const emaPrice = r.readI64(); // [109..117] Full
  const emaConf = r.readU64(); // [117..125] Full
  const postedSlot = r.readU64(); // [125..133] Full

  const validScale = rawPrice > 0n && expo >= -12 && expo <= 0;
  let priceE6 = 0n;
  let confE6 = 0n;
  if (validScale) {
    try {
      priceE6 = scalePythToE6(rawPrice, expo, false);
      confE6 = scalePythToE6(rawConf, expo, true);
    } catch {
      priceE6 = 0n;
      confE6 = 0n;
    }
  }
  const confBps =
    rawPrice > 0n
      ? Number(ceilDivBigInt(rawConf * 10_000n, rawPrice))
      : Number.POSITIVE_INFINITY;

  const priceUsd =
    priceE6 > 0n
      ? Number(priceE6) / USDC_UNIT
      : rawPrice > 0n
        ? Number(rawPrice) * 10 ** expo
        : 0;
  const confUsd =
    confE6 > 0n
      ? Number(confE6) / USDC_UNIT
      : rawConf > 0n
        ? Number(rawConf) * 10 ** expo
        : 0;

  return {
    writeAuthority,
    verificationLevel,
    ...(numSignatures !== undefined ? { numSignatures } : {}),
    isFullVerification: verificationLevel === VERIFICATION_LEVEL_FULL,
    feedId,
    feedIdHex: bytesToHex(feedId),
    rawPrice,
    rawConf,
    expo,
    publishTime,
    prevPublishTime,
    emaPrice,
    emaConf,
    postedSlot,
    priceE6,
    confE6,
    priceUsd,
    confUsd,
    confBps,
  };
}

/**
 * Exact TypeScript mirror of Rust `pyth_oracle::parse_price_update_v2_bytes`.
 * Enforces every on-chain guard:
 * - non-zero `expectedFeedId`
 * - `data.length >= 133` & exact 8-byte discriminator
 * - `VerificationLevel::Full == 1` (rejects `Partial == 0`)
 * - exact 32-byte `feed_id` match
 * - `raw_price > 0`, `expo in [-12, 0]`, `price_e6 > 0`
 * - `prev_publish_time <= publish_time`
 * - forward clock skew guard `publish_time <= now_ts + 30`
 * - exact BigInt confidence guard `raw_conf * 10_000 <= raw_price * 200` (<= 2.00%)
 */
export function parseVerifiedPythPrice(
  data: Uint8Array,
  expectedFeedId: Uint8Array | string,
  nowTs: bigint | number,
): VerifiedPythPrice {
  const expected =
    typeof expectedFeedId === 'string' ? hexToBytes(expectedFeedId) : expectedFeedId;
  if (expected.length !== 32 || isZeroFeedId(expected)) {
    throw new Error('InvalidOracleAccount: expected feedId must be 32 non-zero bytes');
  }

  const decoded = decodePriceUpdateV2(data);

  if (decoded.verificationLevel !== VERIFICATION_LEVEL_FULL) {
    throw new Error(
      `InvalidOracleAccount: expected VerificationLevel::Full (1), got ${decoded.verificationLevel}`,
    );
  }
  for (let i = 0; i < 32; i++) {
    if (decoded.feedId[i] !== expected[i]) {
      throw new Error('InvalidOracleAccount: feed_id mismatch');
    }
  }
  if (decoded.rawPrice <= 0n) {
    throw new Error('InvalidOracleAccount: non-positive Pyth price');
  }
  if (decoded.expo < -12 || decoded.expo > 0) {
    throw new Error(`InvalidOracleAccount: expo ${decoded.expo} out of [-12, 0]`);
  }
  if (decoded.prevPublishTime > decoded.publishTime) {
    throw new Error('InvalidOracleAccount: prev_publish_time exceeds publish_time');
  }

  const now = typeof nowTs === 'bigint' ? nowTs : BigInt(Math.trunc(nowTs));
  if (decoded.publishTime > now + MAX_FORWARD_CLOCK_SKEW_SECS) {
    throw new Error('OraclePriceStale: publish_time exceeds forward clock skew (+30s)');
  }

  // Exact BigInt cross-multiplication guard (never hides 200.1..200.9 bps rejections).
  if (decoded.rawConf * 10_000n > decoded.rawPrice * MAX_ORACLE_CONF_BPS) {
    throw new Error('OracleConfidenceTooWide: confidence exceeds 200 bps');
  }

  const priceE6 = scalePythToE6(decoded.rawPrice, decoded.expo, false);
  if (priceE6 <= 0n) {
    throw new Error('InvalidOracleAccount: scaled price_e6 is zero');
  }
  const confE6 = scalePythToE6(decoded.rawConf, decoded.expo, true);

  return {
    feedId: decoded.feedId,
    feedIdHex: decoded.feedIdHex,
    priceE6,
    confE6,
    rawPrice: decoded.rawPrice,
    rawConf: decoded.rawConf,
    expo: decoded.expo,
    publishTime: decoded.publishTime,
    prevPublishTime: decoded.prevPublishTime,
    postedSlot: decoded.postedSlot,
    priceUsd: Number(priceE6) / USDC_UNIT,
    confUsd: Number(confE6) / USDC_UNIT,
  };
}

/**
 * Exact TypeScript mirror of Rust `pyth_oracle::validate_settlement_window`:
 * - Tier-1 (`nowTs <= expiryTs + 600n`): accepts EXCLUSIVELY the cryptographically unique
 *   expiry-crossing update (`prevPublishTime < expiryTs && publishTime >= expiryTs`, with
 *   forward skew `publishTime <= nowTs + 30n`). Eliminates 10-minute historical VAA cherry-picking.
 * - Tier-2 (`nowTs > expiryTs + 600n`): accepts EITHER the unique expiry-crossing update OR
 *   a strictly fresh live update (`publishTime >= expiryTs && prevPublishTime <= publishTime && nowTs - publishTime <= 30n`).
 */
export function validatePythSettlementWindow(
  publishTime: bigint | number,
  prevPublishTime: bigint | number,
  expiryTs: bigint | number,
  nowTs: bigint | number,
): SettlementWindowCheck {
  const pub = typeof publishTime === 'bigint' ? publishTime : BigInt(Math.trunc(publishTime));
  const prevPub =
    typeof prevPublishTime === 'bigint' ? prevPublishTime : BigInt(Math.trunc(prevPublishTime));
  const exp = typeof expiryTs === 'bigint' ? expiryTs : BigInt(Math.trunc(expiryTs));
  const now = typeof nowTs === 'bigint' ? nowTs : BigInt(Math.trunc(nowTs));

  if (now < exp) {
    return { ok: false, reason: 'MarketNotExpired' };
  }
  if (pub > now + MAX_FORWARD_CLOCK_SKEW_SECS) {
    return { ok: false, reason: 'OraclePriceStale' };
  }
  if (pub < exp || prevPub > pub) {
    return { ok: false, reason: 'InvalidSettlementWindow' };
  }

  const tier1End = exp + SETTLEMENT_TIER1_WINDOW_SECS;
  const isUniqueExpiryCrossing = prevPub < exp && pub >= exp;
  if (isUniqueExpiryCrossing) {
    return { ok: true, tier: now <= tier1End ? 1 : 2 };
  }

  if (now <= tier1End) {
    return { ok: false, reason: 'InvalidSettlementWindow' };
  }

  const age = now - pub;
  if (age > SETTLEMENT_TIER2_MAX_AGE_SECS) {
    return { ok: false, reason: 'OraclePriceStale' };
  }
  return { ok: true, tier: 2 };
}

/** Returns true if all 32 bytes of `feedId` are zero (i.e. non-Pyth custom market). */
export function isZeroFeedId(feedId: Uint8Array): boolean {
  if (feedId.length === 0) return true;
  for (let i = 0; i < feedId.length; i++) {
    if (feedId[i] !== 0) return false;
  }
  return true;
}

/** Feed registry lookup by asset ticker. */
export function getPythFeedConfig(asset: PythSupportedAsset): PythFeedRegistryEntry {
  return PYTH_FEEDS[asset];
}

/** Returns the exact 32-byte Pyth feed ID for SOL, BTC, or ETH. */
export function getPythFeedIdBytes(asset: PythSupportedAsset): Uint8Array {
  return hexToBytes(PYTH_FEEDS[asset].feedIdHex);
}

/** Returns the sponsored shard-0 Pyth `PriceUpdateV2` PDA for SOL, BTC, or ETH. */
export function getPythPdaForAsset(
  asset: PythSupportedAsset,
  cluster: 'devnet' | 'mainnet-beta' = 'devnet',
): PublicKey {
  const entry = PYTH_FEEDS[asset];
  return new PublicKey(cluster === 'mainnet-beta' ? entry.mainnetPda : entry.devnetPda);
}

/** Looks up a registered Pyth feed entry from a 32-byte `feedId` or hex string. */
export function findPythFeedById(feedId: Uint8Array | string): PythFeedRegistryEntry | null {
  const targetHex = (
    typeof feedId === 'string'
      ? feedId.replace(/^0x/i, '').toLowerCase()
      : bytesToHex(feedId)
  ).trim();
  for (const entry of Object.values(PYTH_FEEDS)) {
    if (entry.feedIdHex === targetHex) {
      return entry;
    }
  }
  return null;
}

/**
 * Live RPC reader for a Pyth Solana Receiver `PriceUpdateV2` account.
 * Verifies account owner == `rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ` before decoding.
 */
export async function fetchPythPriceUpdate(
  connection: Connection,
  pdaOrAsset: PublicKey | PythSupportedAsset,
  cluster: 'devnet' | 'mainnet-beta' = 'devnet',
): Promise<DecodedPriceUpdateV2 | null> {
  const pubkey =
    pdaOrAsset instanceof PublicKey ? pdaOrAsset : getPythPdaForAsset(pdaOrAsset, cluster);
  const info = await connection.getAccountInfo(pubkey, 'confirmed');
  if (!info || !info.owner.equals(PYTH_RECEIVER_PUBKEY) || info.data.length < PRICE_UPDATE_V2_MIN_LEN) {
    return null;
  }
  return decodePriceUpdateV2(new Uint8Array(info.data));
}

/**
 * Builds a canonical 134-byte `PriceUpdateV2` binary fixture (exact match to Rust test helper).
 * Supports both `VerificationLevel::Full (1)` (133 B + 1 pad byte = 134 B) and
 * `VerificationLevel::Partial (0)` (with 1-byte `numSignatures` payload = 134 B).
 */
export function buildPythPriceUpdateV2Fixture(params: {
  feedId: Uint8Array | string;
  verificationLevel?: number;
  numSignatures?: number;
  rawPrice: bigint;
  rawConf: bigint;
  expo?: number;
  publishTime: bigint;
  prevPublishTime?: bigint;
  postedSlot: bigint;
  writeAuthority?: PublicKey;
}): Uint8Array {
  const feedBytes =
    typeof params.feedId === 'string' ? hexToBytes(params.feedId) : params.feedId;
  if (feedBytes.length !== 32) {
    throw new Error(`feedId must be 32 bytes, got ${feedBytes.length}`);
  }
  const writeAuth = params.writeAuthority?.toBytes() ?? new Uint8Array(32).fill(0x77);
  const level = params.verificationLevel ?? VERIFICATION_LEVEL_FULL;
  const w = new BinaryWriter(PRICE_UPDATE_V2_LEN)
    .writeFixedBytes(PRICE_UPDATE_V2_DISC, 8)
    .writeFixedBytes(writeAuth, 32)
    .writeU8(level);

  if (level === VERIFICATION_LEVEL_PARTIAL) {
    w.writeU8(params.numSignatures ?? 5);
  }

  w.writeFixedBytes(feedBytes, 32)
    .writeI64(params.rawPrice)
    .writeU64(params.rawConf)
    .writeI32(params.expo ?? -8)
    .writeI64(params.publishTime)
    .writeI64(params.prevPublishTime ?? params.publishTime - 15n)
    .writeI64(params.rawPrice)
    .writeU64(params.rawConf)
    .writeU64(params.postedSlot);

  if (level !== VERIFICATION_LEVEL_PARTIAL) {
    w.writeU8(0); // trailing pad byte (134 B live Devnet Full layout)
  }
  return w.toUint8Array();
}
