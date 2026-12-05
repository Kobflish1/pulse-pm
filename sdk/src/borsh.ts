import { PublicKey } from '@solana/web3.js';

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** 8-byte ASCII account type tags (exact match to `program/src/state.rs` v2) */
export const ACCOUNT_TAGS = {
  PROTOCOL_CONFIG: 'PPMCFG02',
  USER_ACCOUNT: 'PPMUSR02',
  MARKET: 'PPMMKT02',
  SPOT_POSITION: 'PPMSPT02',
  PERP_POSITION: 'PPMPRP02',
} as const;

/** Exact fixed binary byte lengths for all 5 PulsePM v2 PDAs (total = 905 B) */
export const ACCOUNT_SIZES = {
  PROTOCOL_CONFIG: 105,
  USER_ACCOUNT: 81,
  MARKET: 475,
  SPOT_POSITION: 105,
  PERP_POSITION: 139,
} as const;

export const MarketStatus = {
  Active: 0,
  ResolvedYes: 1,
  ResolvedNo: 2,
} as const;
export type MarketStatusValue = (typeof MarketStatus)[keyof typeof MarketStatus];

export const AssetCode = {
  SOL: 0,
  BTC: 1,
  ETH: 2,
  CUSTOM: 3,
} as const;
export type AssetCodeValue = (typeof AssetCode)[keyof typeof AssetCode];

export const PerpDirection = {
  LongYes: 0,
  ShortYes: 1,
} as const;
export type PerpDirectionValue = (typeof PerpDirection)[keyof typeof PerpDirection];

/** ProtocolConfig (`PPMCFG02`, 105 bytes) */
export interface ProtocolConfigAccount {
  tag: string;
  admin: PublicKey;
  marketCount: bigint;
  insuranceVaultUsdc: bigint;
  totalLockedPerpCollateralE6: bigint;
  badDebtE6: bigint;
  adlThresholdUsdc: bigint;
  globalNetPerpOiE6: bigint;
  swapFeeBps: number;
  perpFeeBps: number;
  maxLeverageX: number;
  maintenanceMarginBps: number;
  liquidationBountyBps: number;
  liqInsPenaltyBps: number;
  targetPartialMarginBps: number;
  maxSkewInsBps: number;
  paused: boolean;
  bump: number;
}

/** UserAccount (`PPMUSR02`, 81 bytes) */
export interface UserAccountData {
  tag: string;
  owner: PublicKey;
  usdcBalance: bigint;
  totalFaucetClaimed: bigint;
  totalTrades: bigint;
  totalLiquidations: bigint;
  totalAdlEvents: bigint;
  bump: number;
}

/** Market (`PPMMKT02`, 475 bytes) */
export interface MarketAccount {
  tag: string;
  marketId: bigint;
  authority: PublicKey;
  symbol: string;
  question: string;
  assetCode: AssetCodeValue;
  strikePriceE6: bigint;
  openTs: bigint;
  expiryTs: bigint;
  minTauSecs: bigint;
  l0E6: bigint;
  lActiveE6: bigint;
  xYesE6: bigint;
  yNoE6: bigint;
  shelteredUsdcE6: bigint;
  shelteredYesE6: bigint;
  shelteredNoE6: bigint;
  totalLpShares: bigint;
  vaultUsdcE6: bigint;
  cumulativeVolumeE6: bigint;
  cumulativeFeesE6: bigint;
  lastProbE9: bigint;
  longOiE6: bigint;
  shortOiE6: bigint;
  cumFundingE9: bigint;
  lastFundingTs: bigint;
  oracleSpotE6: bigint;
  oracleFairProbE9: bigint;
  oracleUpdatedTs: bigint;
  // v2 fields (120 bytes):
  pythFeedId: Uint8Array;
  ewmaMarkProbE9: bigint;
  lastMarkTs: bigint;
  ewmaHalfLifeSecs: number;
  maxMarkVelE9PerSec: number;
  accShelteredPerLpQ40: bigint;
  totalSwaps: number;
  totalPerpTrades: number;
  lastTradeTs: bigint;
  settledPythConfE6: bigint;
  settledPythSlot: bigint;
  unresolvedLosingOiE6: bigint;
  settlementBountyE6: bigint;
  // tail fields (offsets 473 and 474):
  status: MarketStatusValue;
  bump: number;
}

/** SpotPosition (`PPMSPT02`, 105 bytes) */
export interface SpotPositionAccount {
  tag: string;
  market: PublicKey;
  owner: PublicKey;
  yesSharesE6: bigint;
  noSharesE6: bigint;
  lpShares: bigint;
  shelteredDebtE6: bigint;
  bump: number;
}

/** PerpPosition (`PPMPRP02`, 139 bytes) */
export interface PerpPositionAccount {
  tag: string;
  market: PublicKey;
  owner: PublicKey;
  isOpen: boolean;
  direction: PerpDirectionValue;
  sizeE6: bigint;
  entryProbE9: bigint;
  collateralE6: bigint;
  entryCumFundingE9: bigint;
  openedTs: bigint;
  realizedPnlE6: bigint;
  partialLiqCount: number;
  adlCount: number;
  bump: number;
}

const I128_MIN = -(1n << 127n);
const I128_MAX = (1n << 127n) - 1n;
const U128_MAX = (1n << 128n) - 1n;
const U128_MOD = 1n << 128n;
const U64_MASK = 0xffffffffffffffffn;
const SIGN_BIT_64 = 1n << 63n;

/**
 * Zero-Buffer-dependency little-endian Borsh binary writer backed by Uint8Array + DataView.
 * Works identically in Node.js, Cloudflare Workers, Vercel Edge, and modern browsers.
 */
export class BinaryWriter {
  private readonly buf: Uint8Array;
  private readonly view: DataView;
  private offset = 0;

  constructor(byteLength: number) {
    this.buf = new Uint8Array(byteLength);
    this.view = new DataView(this.buf.buffer, this.buf.byteOffset, this.buf.byteLength);
  }

  writeU8(v: number): this {
    this.assertSpace(1);
    this.view.setUint8(this.offset, v & 0xff);
    this.offset += 1;
    return this;
  }

  writeU16(v: number): this {
    this.assertSpace(2);
    this.view.setUint16(this.offset, v, true);
    this.offset += 2;
    return this;
  }

  writeU32(v: number): this {
    this.assertSpace(4);
    this.view.setUint32(this.offset, v >>> 0, true);
    this.offset += 4;
    return this;
  }

  writeI32(v: number): this {
    this.assertSpace(4);
    this.view.setInt32(this.offset, v | 0, true);
    this.offset += 4;
    return this;
  }

  writeU64(v: bigint | number): this {
    this.assertSpace(8);
    const big = typeof v === 'bigint' ? v : BigInt(Math.trunc(v));
    if (big < 0n || big > U64_MASK) {
      throw new RangeError(`u64 out of range: ${big.toString()}`);
    }
    this.view.setBigUint64(this.offset, big, true);
    this.offset += 8;
    return this;
  }

  writeI64(v: bigint | number): this {
    this.assertSpace(8);
    const big = typeof v === 'bigint' ? v : BigInt(Math.trunc(v));
    this.view.setBigInt64(this.offset, big, true);
    this.offset += 8;
    return this;
  }

  writeU128(v: bigint): this {
    this.assertSpace(16);
    if (v < 0n || v > U128_MAX) {
      throw new RangeError(`u128 out of range: ${v.toString()}`);
    }
    const lo = v & U64_MASK;
    const hi = (v >> 64n) & U64_MASK;
    this.view.setBigUint64(this.offset, lo, true);
    this.view.setBigUint64(this.offset + 8, hi, true);
    this.offset += 16;
    return this;
  }

  writeI128(v: bigint): this {
    this.assertSpace(16);
    if (v < I128_MIN || v > I128_MAX) {
      throw new RangeError(`i128 out of range: ${v.toString()}`);
    }
    const unsigned = v < 0n ? U128_MOD + v : v;
    const lo = unsigned & U64_MASK;
    const hi = (unsigned >> 64n) & U64_MASK;
    this.view.setBigUint64(this.offset, lo, true);
    this.view.setBigUint64(this.offset + 8, hi, true);
    this.offset += 16;
    return this;
  }

  writeFixedBytes(bytes: Uint8Array, expectedLen: number): this {
    if (bytes.length !== expectedLen) {
      throw new Error(`Expected ${expectedLen} bytes, got ${bytes.length}`);
    }
    this.assertSpace(expectedLen);
    this.buf.set(bytes, this.offset);
    this.offset += expectedLen;
    return this;
  }

  writePubkey(pk: PublicKey): this {
    return this.writeFixedBytes(pk.toBytes(), 32);
  }

  writeFixedAsciiTag(tag: string): this {
    const encoded = textEncoder.encode(tag);
    if (encoded.length !== 8) {
      throw new Error(`Account tag must be exactly 8 ASCII bytes, got "${tag}" (${encoded.length})`);
    }
    return this.writeFixedBytes(encoded, 8);
  }

  writeFixedString(str: string, length: number): this {
    this.assertSpace(length);
    const padded = encodeFixedString(str, length);
    this.buf.set(padded, this.offset);
    this.offset += length;
    return this;
  }

  toUint8Array(): Uint8Array {
    if (this.offset !== this.buf.length) {
      throw new Error(`BinaryWriter under-filled: wrote ${this.offset} of ${this.buf.length} bytes`);
    }
    return this.buf;
  }

  private assertSpace(n: number): void {
    if (this.offset + n > this.buf.length) {
      throw new RangeError(
        `BinaryWriter overflow: need ${n} bytes at offset ${this.offset}/${this.buf.length}`,
      );
    }
  }
}

/**
 * Zero-Buffer-dependency little-endian Borsh binary reader backed by Uint8Array + DataView.
 */
export class BinaryReader {
  private readonly buf: Uint8Array;
  private readonly view: DataView;
  private offset = 0;

  constructor(data: Uint8Array) {
    this.buf = data;
    this.view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  }

  get remaining(): number {
    return this.buf.length - this.offset;
  }

  get position(): number {
    return this.offset;
  }

  readU8(): number {
    this.assertAvailable(1);
    const v = this.view.getUint8(this.offset);
    this.offset += 1;
    return v;
  }

  readU16(): number {
    this.assertAvailable(2);
    const v = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return v;
  }

  readU32(): number {
    this.assertAvailable(4);
    const v = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return v;
  }

  readI32(): number {
    this.assertAvailable(4);
    const v = this.view.getInt32(this.offset, true);
    this.offset += 4;
    return v;
  }

  readU64(): bigint {
    this.assertAvailable(8);
    const v = this.view.getBigUint64(this.offset, true);
    this.offset += 8;
    return v;
  }

  readI64(): bigint {
    this.assertAvailable(8);
    const v = this.view.getBigInt64(this.offset, true);
    this.offset += 8;
    return v;
  }

  readU128(): bigint {
    this.assertAvailable(16);
    const lo = this.view.getBigUint64(this.offset, true);
    const hi = this.view.getBigUint64(this.offset + 8, true);
    this.offset += 16;
    return (hi << 64n) | lo;
  }

  readI128(): bigint {
    this.assertAvailable(16);
    const lo = this.view.getBigUint64(this.offset, true);
    const hi = this.view.getBigUint64(this.offset + 8, true);
    this.offset += 16;
    const unsigned = (hi << 64n) | lo;
    return (hi & SIGN_BIT_64) !== 0n ? unsigned - U128_MOD : unsigned;
  }

  readFixedBytes(length: number): Uint8Array {
    this.assertAvailable(length);
    const slice = this.buf.slice(this.offset, this.offset + length);
    this.offset += length;
    return slice;
  }

  readPubkey(): PublicKey {
    return new PublicKey(this.readFixedBytes(32));
  }

  readTag(): string {
    return textDecoder.decode(this.readFixedBytes(8));
  }

  readFixedString(length: number): string {
    return decodeFixedString(this.readFixedBytes(length));
  }

  private assertAvailable(n: number): void {
    if (this.offset + n > this.buf.length) {
      throw new RangeError(
        `BinaryReader EOF: need ${n} bytes at offset ${this.offset}/${this.buf.length}`,
      );
    }
  }
}

export function encodeFixedString(str: string, length: number): Uint8Array {
  const out = new Uint8Array(length);
  const encoded = textEncoder.encode(str);
  out.set(encoded.subarray(0, length), 0);
  return out;
}

export function decodeFixedString(bytes: Uint8Array): string {
  let end = bytes.length;
  while (end > 0 && bytes[end - 1] === 0) {
    end -= 1;
  }
  return textDecoder.decode(bytes.subarray(0, end));
}

export function utf8Bytes(str: string): Uint8Array {
  return textEncoder.encode(str);
}

export function u64ToLeBytes(v: bigint | number): Uint8Array {
  const out = new Uint8Array(8);
  const view = new DataView(out.buffer);
  const big = typeof v === 'bigint' ? v : BigInt(Math.trunc(v));
  view.setBigUint64(0, big, true);
  return out;
}

/** Zero-Buffer hex string (with or without `0x`) to Uint8Array decoder. */
export function hexToBytes(hex: string): Uint8Array {
  const clean = hex.startsWith('0x') || hex.startsWith('0X') ? hex.slice(2) : hex;
  if (clean.length % 2 !== 0) {
    throw new Error(`Invalid hex string length: ${clean.length}`);
  }
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) {
    const byte = Number.parseInt(clean.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) {
      throw new Error(`Invalid hex byte at index ${i * 2}`);
    }
    out[i] = byte;
  }
  return out;
}

/** Zero-Buffer Uint8Array to lowercase hex string encoder. */
export function bytesToHex(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, '0');
  }
  return out;
}

const BASE64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

/** Zero-Buffer Base64 encoder (safe across Browser, Edge Workers, and Node). */
export function encodeBase64(bytes: Uint8Array): string {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const b0 = bytes[i];
    const has1 = i + 1 < bytes.length;
    const has2 = i + 2 < bytes.length;
    const b1 = has1 ? bytes[i + 1] : 0;
    const b2 = has2 ? bytes[i + 2] : 0;
    const triplet = (b0 << 16) | (b1 << 8) | b2;
    out += BASE64_CHARS[(triplet >> 18) & 0x3f];
    out += BASE64_CHARS[(triplet >> 12) & 0x3f];
    out += has1 ? BASE64_CHARS[(triplet >> 6) & 0x3f] : '=';
    out += has2 ? BASE64_CHARS[triplet & 0x3f] : '=';
  }
  return out;
}

/** Zero-Buffer Base64 decoder (safe across Browser, Edge Workers, and Node). */
export function decodeBase64(b64: string): Uint8Array {
  const clean = b64.replace(/\s+/g, '');
  if (clean.length === 0) return new Uint8Array(0);
  if (clean.length % 4 !== 0) {
    throw new Error(`Invalid base64 length: ${clean.length}`);
  }
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;

  const byteLen = (clean.length / 4) * 3 - pad;
  const out = new Uint8Array(byteLen);
  let oi = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const c0 = BASE64_CHARS.indexOf(clean[i]);
    const c1 = BASE64_CHARS.indexOf(clean[i + 1]);
    const c2 = clean[i + 2] === '=' ? 0 : BASE64_CHARS.indexOf(clean[i + 2]);
    const c3 = clean[i + 3] === '=' ? 0 : BASE64_CHARS.indexOf(clean[i + 3]);
    if (c0 < 0 || c1 < 0 || c2 < 0 || c3 < 0) {
      throw new Error(`Invalid base64 character near index ${i}`);
    }
    const triplet = (c0 << 18) | (c1 << 12) | (c2 << 6) | c3;
    if (oi < byteLen) out[oi++] = (triplet >> 16) & 0xff;
    if (oi < byteLen) out[oi++] = (triplet >> 8) & 0xff;
    if (oi < byteLen) out[oi++] = triplet & 0xff;
  }
  return out;
}

const BASE58_ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

/** Pure zero-dependency Base58 encoder (used for RPC memcmp account discriminator filters). */
export function encodeBase58(bytes: Uint8Array): string {
  if (bytes.length === 0) return '';
  let zeros = 0;
  while (zeros < bytes.length && bytes[zeros] === 0) {
    zeros++;
  }
  const digits: number[] = [0];
  for (let i = zeros; i < bytes.length; i++) {
    let carry = bytes[i];
    for (let j = 0; j < digits.length; j++) {
      carry += digits[j] << 8;
      digits[j] = carry % 58;
      carry = (carry / 58) | 0;
    }
    while (carry > 0) {
      digits.push(carry % 58);
      carry = (carry / 58) | 0;
    }
  }
  let out = '1'.repeat(zeros);
  for (let i = digits.length - 1; i >= 0; i--) {
    out += BASE58_ALPHABET[digits[i]];
  }
  return out;
}

/**
 * Converts a Uint8Array into the Buffer type expected by @solana/web3.js TransactionInstruction
 * without statically importing Node's `buffer` module.
 */
export function toInstructionData(bytes: Uint8Array): Buffer {
  const g = globalThis as unknown as {
    Buffer?: { from(ab: ArrayBufferLike, offset: number, length: number): Buffer };
  };
  if (typeof g.Buffer?.from === 'function') {
    return g.Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }
  return bytes as unknown as Buffer;
}

function assertAccountTag(actual: string, expected: string, label: string): void {
  if (actual !== expected) {
    throw new Error(`Invalid ${label} account tag: expected "${expected}", got "${actual}"`);
  }
}

// ============================================================================
// Account Encoders & Decoders (All 5 PulsePM v2 PDAs: 905 B total)
// ============================================================================

/** Encode ProtocolConfig (`PPMCFG02`, 105 bytes). */
export function encodeProtocolConfig(acc: ProtocolConfigAccount): Uint8Array {
  return new BinaryWriter(ACCOUNT_SIZES.PROTOCOL_CONFIG)
    .writeFixedAsciiTag(acc.tag || ACCOUNT_TAGS.PROTOCOL_CONFIG)
    .writePubkey(acc.admin)
    .writeU64(acc.marketCount)
    .writeU64(acc.insuranceVaultUsdc)
    .writeU64(acc.totalLockedPerpCollateralE6)
    .writeU64(acc.badDebtE6)
    .writeU64(acc.adlThresholdUsdc)
    .writeU64(acc.globalNetPerpOiE6)
    .writeU16(acc.swapFeeBps)
    .writeU16(acc.perpFeeBps)
    .writeU8(acc.maxLeverageX)
    .writeU16(acc.maintenanceMarginBps)
    .writeU16(acc.liquidationBountyBps)
    .writeU16(acc.liqInsPenaltyBps)
    .writeU16(acc.targetPartialMarginBps)
    .writeU16(acc.maxSkewInsBps)
    .writeU8(acc.paused ? 1 : 0)
    .writeU8(acc.bump)
    .toUint8Array();
}

/** Decode ProtocolConfig (`PPMCFG02`, 105 bytes). */
export function decodeProtocolConfig(data: Uint8Array): ProtocolConfigAccount {
  if (data.length < ACCOUNT_SIZES.PROTOCOL_CONFIG) {
    throw new Error(
      `ProtocolConfig account too small: ${data.length} < ${ACCOUNT_SIZES.PROTOCOL_CONFIG}`,
    );
  }
  const r = new BinaryReader(data);
  const tag = r.readTag();
  assertAccountTag(tag, ACCOUNT_TAGS.PROTOCOL_CONFIG, 'ProtocolConfig');
  return {
    tag,
    admin: r.readPubkey(),
    marketCount: r.readU64(),
    insuranceVaultUsdc: r.readU64(),
    totalLockedPerpCollateralE6: r.readU64(),
    badDebtE6: r.readU64(),
    adlThresholdUsdc: r.readU64(),
    globalNetPerpOiE6: r.readU64(),
    swapFeeBps: r.readU16(),
    perpFeeBps: r.readU16(),
    maxLeverageX: r.readU8(),
    maintenanceMarginBps: r.readU16(),
    liquidationBountyBps: r.readU16(),
    liqInsPenaltyBps: r.readU16(),
    targetPartialMarginBps: r.readU16(),
    maxSkewInsBps: r.readU16(),
    paused: r.readU8() !== 0,
    bump: r.readU8(),
  };
}

/** Encode UserAccount (`PPMUSR02`, 81 bytes). */
export function encodeUserAccount(acc: UserAccountData): Uint8Array {
  return new BinaryWriter(ACCOUNT_SIZES.USER_ACCOUNT)
    .writeFixedAsciiTag(acc.tag || ACCOUNT_TAGS.USER_ACCOUNT)
    .writePubkey(acc.owner)
    .writeU64(acc.usdcBalance)
    .writeU64(acc.totalFaucetClaimed)
    .writeU64(acc.totalTrades)
    .writeU64(acc.totalLiquidations)
    .writeU64(acc.totalAdlEvents)
    .writeU8(acc.bump)
    .toUint8Array();
}

/** Decode UserAccount (`PPMUSR02`, 81 bytes). */
export function decodeUserAccount(data: Uint8Array): UserAccountData {
  if (data.length < ACCOUNT_SIZES.USER_ACCOUNT) {
    throw new Error(
      `UserAccount too small: ${data.length} < ${ACCOUNT_SIZES.USER_ACCOUNT}`,
    );
  }
  const r = new BinaryReader(data);
  const tag = r.readTag();
  assertAccountTag(tag, ACCOUNT_TAGS.USER_ACCOUNT, 'UserAccount');
  return {
    tag,
    owner: r.readPubkey(),
    usdcBalance: r.readU64(),
    totalFaucetClaimed: r.readU64(),
    totalTrades: r.readU64(),
    totalLiquidations: r.readU64(),
    totalAdlEvents: r.readU64(),
    bump: r.readU8(),
  };
}

/** Encode Market (`PPMMKT02`, 475 bytes). */
export function encodeMarket(acc: MarketAccount): Uint8Array {
  return new BinaryWriter(ACCOUNT_SIZES.MARKET)
    .writeFixedAsciiTag(acc.tag || ACCOUNT_TAGS.MARKET)
    .writeU64(acc.marketId)
    .writePubkey(acc.authority)
    .writeFixedString(acc.symbol, 16)
    .writeFixedString(acc.question, 96)
    .writeU8(acc.assetCode)
    .writeU64(acc.strikePriceE6)
    .writeI64(acc.openTs)
    .writeI64(acc.expiryTs)
    .writeI64(acc.minTauSecs)
    .writeU64(acc.l0E6)
    .writeU64(acc.lActiveE6)
    .writeU64(acc.xYesE6)
    .writeU64(acc.yNoE6)
    .writeU64(acc.shelteredUsdcE6)
    .writeU64(acc.shelteredYesE6)
    .writeU64(acc.shelteredNoE6)
    .writeU64(acc.totalLpShares)
    .writeU64(acc.vaultUsdcE6)
    .writeU64(acc.cumulativeVolumeE6)
    .writeU64(acc.cumulativeFeesE6)
    .writeU64(acc.lastProbE9)
    .writeU64(acc.longOiE6)
    .writeU64(acc.shortOiE6)
    .writeI128(acc.cumFundingE9)
    .writeI64(acc.lastFundingTs)
    .writeU64(acc.oracleSpotE6)
    .writeU64(acc.oracleFairProbE9)
    .writeI64(acc.oracleUpdatedTs)
    .writeFixedBytes(acc.pythFeedId, 32)
    .writeU64(acc.ewmaMarkProbE9)
    .writeI64(acc.lastMarkTs)
    .writeU32(acc.ewmaHalfLifeSecs)
    .writeU32(acc.maxMarkVelE9PerSec)
    .writeU128(acc.accShelteredPerLpQ40)
    .writeU32(acc.totalSwaps)
    .writeU32(acc.totalPerpTrades)
    .writeI64(acc.lastTradeTs)
    .writeU64(acc.settledPythConfE6)
    .writeU64(acc.settledPythSlot)
    .writeU64(acc.unresolvedLosingOiE6)
    .writeU64(acc.settlementBountyE6)
    .writeU8(acc.status)
    .writeU8(acc.bump)
    .toUint8Array();
}

/** Decode Market (`PPMMKT02`, 475 bytes). */
export function decodeMarket(data: Uint8Array): MarketAccount {
  if (data.length < ACCOUNT_SIZES.MARKET) {
    throw new Error(`Market account too small: ${data.length} < ${ACCOUNT_SIZES.MARKET}`);
  }
  const r = new BinaryReader(data);
  const tag = r.readTag();
  assertAccountTag(tag, ACCOUNT_TAGS.MARKET, 'Market');
  return {
    tag,
    marketId: r.readU64(),
    authority: r.readPubkey(),
    symbol: r.readFixedString(16),
    question: r.readFixedString(96),
    assetCode: r.readU8() as AssetCodeValue,
    strikePriceE6: r.readU64(),
    openTs: r.readI64(),
    expiryTs: r.readI64(),
    minTauSecs: r.readI64(),
    l0E6: r.readU64(),
    lActiveE6: r.readU64(),
    xYesE6: r.readU64(),
    yNoE6: r.readU64(),
    shelteredUsdcE6: r.readU64(),
    shelteredYesE6: r.readU64(),
    shelteredNoE6: r.readU64(),
    totalLpShares: r.readU64(),
    vaultUsdcE6: r.readU64(),
    cumulativeVolumeE6: r.readU64(),
    cumulativeFeesE6: r.readU64(),
    lastProbE9: r.readU64(),
    longOiE6: r.readU64(),
    shortOiE6: r.readU64(),
    cumFundingE9: r.readI128(),
    lastFundingTs: r.readI64(),
    oracleSpotE6: r.readU64(),
    oracleFairProbE9: r.readU64(),
    oracleUpdatedTs: r.readI64(),
    pythFeedId: r.readFixedBytes(32),
    ewmaMarkProbE9: r.readU64(),
    lastMarkTs: r.readI64(),
    ewmaHalfLifeSecs: r.readU32(),
    maxMarkVelE9PerSec: r.readU32(),
    accShelteredPerLpQ40: r.readU128(),
    totalSwaps: r.readU32(),
    totalPerpTrades: r.readU32(),
    lastTradeTs: r.readI64(),
    settledPythConfE6: r.readU64(),
    settledPythSlot: r.readU64(),
    unresolvedLosingOiE6: r.readU64(),
    settlementBountyE6: r.readU64(),
    status: r.readU8() as MarketStatusValue,
    bump: r.readU8(),
  };
}

/** Encode SpotPosition (`PPMSPT02`, 105 bytes). */
export function encodeSpotPosition(acc: SpotPositionAccount): Uint8Array {
  return new BinaryWriter(ACCOUNT_SIZES.SPOT_POSITION)
    .writeFixedAsciiTag(acc.tag || ACCOUNT_TAGS.SPOT_POSITION)
    .writePubkey(acc.market)
    .writePubkey(acc.owner)
    .writeU64(acc.yesSharesE6)
    .writeU64(acc.noSharesE6)
    .writeU64(acc.lpShares)
    .writeU64(acc.shelteredDebtE6)
    .writeU8(acc.bump)
    .toUint8Array();
}

/** Decode SpotPosition (`PPMSPT02`, 105 bytes). */
export function decodeSpotPosition(data: Uint8Array): SpotPositionAccount {
  if (data.length < ACCOUNT_SIZES.SPOT_POSITION) {
    throw new Error(
      `SpotPosition account too small: ${data.length} < ${ACCOUNT_SIZES.SPOT_POSITION}`,
    );
  }
  const r = new BinaryReader(data);
  const tag = r.readTag();
  assertAccountTag(tag, ACCOUNT_TAGS.SPOT_POSITION, 'SpotPosition');
  return {
    tag,
    market: r.readPubkey(),
    owner: r.readPubkey(),
    yesSharesE6: r.readU64(),
    noSharesE6: r.readU64(),
    lpShares: r.readU64(),
    shelteredDebtE6: r.readU64(),
    bump: r.readU8(),
  };
}

/** Encode PerpPosition (`PPMPRP02`, 139 bytes). */
export function encodePerpPosition(acc: PerpPositionAccount): Uint8Array {
  return new BinaryWriter(ACCOUNT_SIZES.PERP_POSITION)
    .writeFixedAsciiTag(acc.tag || ACCOUNT_TAGS.PERP_POSITION)
    .writePubkey(acc.market)
    .writePubkey(acc.owner)
    .writeU8(acc.isOpen ? 1 : 0)
    .writeU8(acc.direction)
    .writeU64(acc.sizeE6)
    .writeU64(acc.entryProbE9)
    .writeU64(acc.collateralE6)
    .writeI128(acc.entryCumFundingE9)
    .writeI64(acc.openedTs)
    .writeI64(acc.realizedPnlE6)
    .writeU32(acc.partialLiqCount)
    .writeU32(acc.adlCount)
    .writeU8(acc.bump)
    .toUint8Array();
}

/** Decode PerpPosition (`PPMPRP02`, 139 bytes). */
export function decodePerpPosition(data: Uint8Array): PerpPositionAccount {
  if (data.length < ACCOUNT_SIZES.PERP_POSITION) {
    throw new Error(
      `PerpPosition account too small: ${data.length} < ${ACCOUNT_SIZES.PERP_POSITION}`,
    );
  }
  const r = new BinaryReader(data);
  const tag = r.readTag();
  assertAccountTag(tag, ACCOUNT_TAGS.PERP_POSITION, 'PerpPosition');
  return {
    tag,
    market: r.readPubkey(),
    owner: r.readPubkey(),
    isOpen: r.readU8() !== 0,
    direction: r.readU8() as PerpDirectionValue,
    sizeE6: r.readU64(),
    entryProbE9: r.readU64(),
    collateralE6: r.readU64(),
    entryCumFundingE9: r.readI128(),
    openedTs: r.readI64(),
    realizedPnlE6: r.readI64(),
    partialLiqCount: r.readU32(),
    adlCount: r.readU32(),
    bump: r.readU8(),
  };
}
