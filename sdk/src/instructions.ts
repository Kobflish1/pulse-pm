import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import {
  type AssetCodeValue,
  BinaryReader,
  BinaryWriter,
  type PerpDirectionValue,
  hexToBytes,
  toInstructionData,
} from './borsh.js';
import {
  DEFAULT_EWMA_HALF_LIFE_SECS,
  DEFAULT_MAX_MARK_VEL_E9_PER_SEC,
  MAX_FAUCET_PER_CALL_E6,
  getProgramId,
} from './config.js';
import {
  deriveConfigPda,
  deriveMarketPda,
  derivePerpPda,
  deriveSpotPda,
  deriveUserPda,
} from './pda.js';

/** Exact instruction discriminator tags (`0..16`, `program/src/instruction.rs` v2) */
export const PulseInstructionTag = {
  InitConfig: 0,
  InitAndFaucet: 1,
  CreateMarket: 2,
  SwapSpot: 3,
  AddLiquidity: 4,
  RemoveLiquidity: 5,
  OpenOrModifyPerp: 6,
  ClosePerp: 7,
  CrankFundingAndOracle: 8,
  LiquidatePerp: 9,
  ResolveMarket: 10,
  ClaimSettled: 11,
  MintMergeCompleteSet: 12,
  HarvestShelteredUsdc: 13,
  ResolveMarketPyth: 14,
  AdlDeleveragePerp: 15,
  SetProtocolPaused: 16,
} as const;
export type PulseInstructionTagValue =
  (typeof PulseInstructionTag)[keyof typeof PulseInstructionTag];

/** Exact fixed Borsh wire byte lengths for all 17 v2 instructions */
export const INSTRUCTION_SIZES = {
  InitConfig: 18,
  InitAndFaucet: 9,
  CreateMarket: 210,
  SwapSpot: 19,
  AddLiquidity: 17,
  RemoveLiquidity: 17,
  OpenOrModifyPerp: 22,
  ClosePerp: 9,
  CrankFundingAndOracle: 17,
  LiquidatePerp: 1,
  ResolveMarket: 10,
  ClaimSettled: 1,
  MintMergeCompleteSet: 10,
  HarvestShelteredUsdc: 1,
  ResolveMarketPyth: 1,
  AdlDeleveragePerp: 1,
  SetProtocolPaused: 2,
} as const;

export interface InitConfigArgs {
  swapFeeBps: number;
  perpFeeBps: number;
  maxLeverageX: number;
  maintenanceMarginBps: number;
  liquidationBountyBps: number;
  /** Optional ADL insurance threshold in micro-USDC (0 => protocol default 20,000 USDC). */
  adlThresholdUsdc?: bigint | number;
}

export interface InitAndFaucetArgs {
  amountE6: bigint | number;
}

export interface CreateMarketArgs {
  marketId: bigint | number;
  symbol: string;
  question: string;
  assetCode: AssetCodeValue;
  strikePriceE6: bigint | number;
  expiryTs: bigint | number;
  minTauSecs: bigint | number;
  initialL0E6: bigint | number;
  initialProbE9: bigint | number;
  /** 32-byte Pyth feed ID (Uint8Array or 64-char hex string). Defaults to 32 zero bytes (non-Pyth). */
  pythFeedId?: Uint8Array | string;
  /** EWMA half-life in seconds (>= 1, <= 86400). Defaults to 60s. */
  ewmaHalfLifeSecs?: number;
  /** Velocity clamp in probability e9 units per second. Defaults to 2_500_000 (0.25%/s). */
  maxMarkVelE9PerSec?: number;
  /** Creator-escrowed Pyth settlement bounty in micro-USDC. Defaults to 0. */
  settlementBountyE6?: bigint | number;
}

export interface SwapSpotArgs {
  /** true = buy outcome shares with USDC, false = sell outcome shares for USDC */
  isBuy: boolean;
  /** 0 = YES, 1 = NO */
  outcome: 0 | 1;
  amountInE6: bigint | number;
  minAmountOutE6: bigint | number;
}

export interface AddLiquidityArgs {
  usdcAmountE6: bigint | number;
  minLpShares: bigint | number;
}

export interface RemoveLiquidityArgs {
  lpSharesBurn: bigint | number;
  minUsdcOutE6: bigint | number;
}

export interface OpenOrModifyPerpArgs {
  /** 0 = Long YES Prob, 1 = Short YES Prob */
  direction: PerpDirectionValue;
  collateralE6: bigint | number;
  /** Leverage in basis points: 10_000 (1.0x) to 50_000 (5.0x) */
  leverageBps: number;
  /** Slippage bound on dual-price fill probability (`0` = no limit; Long <= limit, Short >= limit). */
  limitProbE9?: bigint | number;
}

export interface ClosePerpArgs {
  /** Minimum payout in micro-USDC (`0` = no slippage limit). */
  minPayoutE6?: bigint | number;
}

export interface CrankFundingAndOracleArgs {
  oracleSpotE6: bigint | number;
  oracleFairProbE9: bigint | number;
}

export interface ResolveMarketArgs {
  /** 1 = ResolvedYes, 2 = ResolvedNo */
  outcome: 1 | 2;
  settledSpotE6: bigint | number;
}

export interface MintMergeCompleteSetArgs {
  /** true = Mint (1 USDC -> 1 YES + 1 NO), false = Merge (1 YES + 1 NO -> 1 USDC) */
  isMint: boolean;
  amountE6: bigint | number;
}

export interface SetProtocolPausedArgs {
  paused: boolean;
}

function normalizeFeedIdBytes(feedId?: Uint8Array | string): Uint8Array {
  if (!feedId) return new Uint8Array(32);
  const bytes = typeof feedId === 'string' ? hexToBytes(feedId) : feedId;
  if (bytes.length !== 32) {
    throw new Error(`pythFeedId must be exactly 32 bytes, got ${bytes.length}`);
  }
  return bytes;
}

// ============================================================================
// Pure Binary Instruction Data Encoders (Uint8Array, All 17 Instructions)
// ============================================================================

export function encodeInitConfigData(args: InitConfigArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.InitConfig)
    .writeU8(PulseInstructionTag.InitConfig)
    .writeU16(args.swapFeeBps)
    .writeU16(args.perpFeeBps)
    .writeU8(args.maxLeverageX)
    .writeU16(args.maintenanceMarginBps)
    .writeU16(args.liquidationBountyBps)
    .writeU64(args.adlThresholdUsdc ?? 0n)
    .toUint8Array();
}

export function encodeInitAndFaucetData(args: InitAndFaucetArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.InitAndFaucet)
    .writeU8(PulseInstructionTag.InitAndFaucet)
    .writeU64(args.amountE6)
    .toUint8Array();
}

export function encodeCreateMarketData(args: CreateMarketArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.CreateMarket)
    .writeU8(PulseInstructionTag.CreateMarket)
    .writeU64(args.marketId)
    .writeFixedString(args.symbol, 16)
    .writeFixedString(args.question, 96)
    .writeU8(args.assetCode)
    .writeU64(args.strikePriceE6)
    .writeI64(args.expiryTs)
    .writeI64(args.minTauSecs)
    .writeU64(args.initialL0E6)
    .writeU64(args.initialProbE9)
    .writeFixedBytes(normalizeFeedIdBytes(args.pythFeedId), 32)
    .writeU32(args.ewmaHalfLifeSecs ?? DEFAULT_EWMA_HALF_LIFE_SECS)
    .writeU32(args.maxMarkVelE9PerSec ?? DEFAULT_MAX_MARK_VEL_E9_PER_SEC)
    .writeU64(args.settlementBountyE6 ?? 0n)
    .toUint8Array();
}

export function encodeSwapSpotData(args: SwapSpotArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.SwapSpot)
    .writeU8(PulseInstructionTag.SwapSpot)
    .writeU8(args.isBuy ? 1 : 0)
    .writeU8(args.outcome)
    .writeU64(args.amountInE6)
    .writeU64(args.minAmountOutE6)
    .toUint8Array();
}

export function encodeAddLiquidityData(args: AddLiquidityArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.AddLiquidity)
    .writeU8(PulseInstructionTag.AddLiquidity)
    .writeU64(args.usdcAmountE6)
    .writeU64(args.minLpShares)
    .toUint8Array();
}

export function encodeRemoveLiquidityData(args: RemoveLiquidityArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.RemoveLiquidity)
    .writeU8(PulseInstructionTag.RemoveLiquidity)
    .writeU64(args.lpSharesBurn)
    .writeU64(args.minUsdcOutE6)
    .toUint8Array();
}

export function encodeOpenOrModifyPerpData(args: OpenOrModifyPerpArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.OpenOrModifyPerp)
    .writeU8(PulseInstructionTag.OpenOrModifyPerp)
    .writeU8(args.direction)
    .writeU64(args.collateralE6)
    .writeU32(args.leverageBps)
    .writeU64(args.limitProbE9 ?? 0n)
    .toUint8Array();
}

export function encodeClosePerpData(args: ClosePerpArgs = {}): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.ClosePerp)
    .writeU8(PulseInstructionTag.ClosePerp)
    .writeU64(args.minPayoutE6 ?? 0n)
    .toUint8Array();
}

export function encodeCrankFundingAndOracleData(args: CrankFundingAndOracleArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.CrankFundingAndOracle)
    .writeU8(PulseInstructionTag.CrankFundingAndOracle)
    .writeU64(args.oracleSpotE6)
    .writeU64(args.oracleFairProbE9)
    .toUint8Array();
}

export function encodeLiquidatePerpData(): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.LiquidatePerp)
    .writeU8(PulseInstructionTag.LiquidatePerp)
    .toUint8Array();
}

export function encodeResolveMarketData(args: ResolveMarketArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.ResolveMarket)
    .writeU8(PulseInstructionTag.ResolveMarket)
    .writeU8(args.outcome)
    .writeU64(args.settledSpotE6)
    .toUint8Array();
}

export function encodeClaimSettledData(): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.ClaimSettled)
    .writeU8(PulseInstructionTag.ClaimSettled)
    .toUint8Array();
}

export function encodeMintMergeCompleteSetData(args: MintMergeCompleteSetArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.MintMergeCompleteSet)
    .writeU8(PulseInstructionTag.MintMergeCompleteSet)
    .writeU8(args.isMint ? 1 : 0)
    .writeU64(args.amountE6)
    .toUint8Array();
}

export function encodeHarvestShelteredUsdcData(): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.HarvestShelteredUsdc)
    .writeU8(PulseInstructionTag.HarvestShelteredUsdc)
    .toUint8Array();
}

export function encodeResolveMarketPythData(): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.ResolveMarketPyth)
    .writeU8(PulseInstructionTag.ResolveMarketPyth)
    .toUint8Array();
}

export function encodeAdlDeleveragePerpData(): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.AdlDeleveragePerp)
    .writeU8(PulseInstructionTag.AdlDeleveragePerp)
    .toUint8Array();
}

export function encodeSetProtocolPausedData(args: SetProtocolPausedArgs): Uint8Array {
  return new BinaryWriter(INSTRUCTION_SIZES.SetProtocolPaused)
    .writeU8(PulseInstructionTag.SetProtocolPaused)
    .writeU8(args.paused ? 1 : 0)
    .toUint8Array();
}

export type DecodedInstruction =
  | {
      tag: 0;
      name: 'InitConfig';
      args: {
        swapFeeBps: number;
        perpFeeBps: number;
        maxLeverageX: number;
        maintenanceMarginBps: number;
        liquidationBountyBps: number;
        adlThresholdUsdc: bigint;
      };
    }
  | { tag: 1; name: 'InitAndFaucet'; args: { amountE6: bigint } }
  | {
      tag: 2;
      name: 'CreateMarket';
      args: {
        marketId: bigint;
        symbol: string;
        question: string;
        assetCode: AssetCodeValue;
        strikePriceE6: bigint;
        expiryTs: bigint;
        minTauSecs: bigint;
        initialL0E6: bigint;
        initialProbE9: bigint;
        pythFeedId: Uint8Array;
        ewmaHalfLifeSecs: number;
        maxMarkVelE9PerSec: number;
        settlementBountyE6: bigint;
      };
    }
  | {
      tag: 3;
      name: 'SwapSpot';
      args: { isBuy: boolean; outcome: 0 | 1; amountInE6: bigint; minAmountOutE6: bigint };
    }
  | { tag: 4; name: 'AddLiquidity'; args: { usdcAmountE6: bigint; minLpShares: bigint } }
  | { tag: 5; name: 'RemoveLiquidity'; args: { lpSharesBurn: bigint; minUsdcOutE6: bigint } }
  | {
      tag: 6;
      name: 'OpenOrModifyPerp';
      args: {
        direction: PerpDirectionValue;
        collateralE6: bigint;
        leverageBps: number;
        limitProbE9: bigint;
      };
    }
  | { tag: 7; name: 'ClosePerp'; args: { minPayoutE6: bigint } }
  | {
      tag: 8;
      name: 'CrankFundingAndOracle';
      args: { oracleSpotE6: bigint; oracleFairProbE9: bigint };
    }
  | { tag: 9; name: 'LiquidatePerp'; args: Record<string, never> }
  | { tag: 10; name: 'ResolveMarket'; args: { outcome: 1 | 2; settledSpotE6: bigint } }
  | { tag: 11; name: 'ClaimSettled'; args: Record<string, never> }
  | { tag: 12; name: 'MintMergeCompleteSet'; args: { isMint: boolean; amountE6: bigint } }
  | { tag: 13; name: 'HarvestShelteredUsdc'; args: Record<string, never> }
  | { tag: 14; name: 'ResolveMarketPyth'; args: Record<string, never> }
  | { tag: 15; name: 'AdlDeleveragePerp'; args: Record<string, never> }
  | { tag: 16; name: 'SetProtocolPaused'; args: { paused: boolean } };

/** Decodes raw PulsePM v2 instruction bytes (Tags 0..16) for testing, Blinks, and explorer inspection. */
export function decodeInstructionData(data: Uint8Array): DecodedInstruction {
  const r = new BinaryReader(data);
  const tag = r.readU8();
  switch (tag) {
    case PulseInstructionTag.InitConfig:
      return {
        tag: 0,
        name: 'InitConfig',
        args: {
          swapFeeBps: r.readU16(),
          perpFeeBps: r.readU16(),
          maxLeverageX: r.readU8(),
          maintenanceMarginBps: r.readU16(),
          liquidationBountyBps: r.readU16(),
          adlThresholdUsdc: r.readU64(),
        },
      };
    case PulseInstructionTag.InitAndFaucet:
      return { tag: 1, name: 'InitAndFaucet', args: { amountE6: r.readU64() } };
    case PulseInstructionTag.CreateMarket:
      return {
        tag: 2,
        name: 'CreateMarket',
        args: {
          marketId: r.readU64(),
          symbol: r.readFixedString(16),
          question: r.readFixedString(96),
          assetCode: r.readU8() as AssetCodeValue,
          strikePriceE6: r.readU64(),
          expiryTs: r.readI64(),
          minTauSecs: r.readI64(),
          initialL0E6: r.readU64(),
          initialProbE9: r.readU64(),
          pythFeedId: r.readFixedBytes(32),
          ewmaHalfLifeSecs: r.readU32(),
          maxMarkVelE9PerSec: r.readU32(),
          settlementBountyE6: r.readU64(),
        },
      };
    case PulseInstructionTag.SwapSpot:
      return {
        tag: 3,
        name: 'SwapSpot',
        args: {
          isBuy: r.readU8() !== 0,
          outcome: r.readU8() as 0 | 1,
          amountInE6: r.readU64(),
          minAmountOutE6: r.readU64(),
        },
      };
    case PulseInstructionTag.AddLiquidity:
      return {
        tag: 4,
        name: 'AddLiquidity',
        args: { usdcAmountE6: r.readU64(), minLpShares: r.readU64() },
      };
    case PulseInstructionTag.RemoveLiquidity:
      return {
        tag: 5,
        name: 'RemoveLiquidity',
        args: { lpSharesBurn: r.readU64(), minUsdcOutE6: r.readU64() },
      };
    case PulseInstructionTag.OpenOrModifyPerp:
      return {
        tag: 6,
        name: 'OpenOrModifyPerp',
        args: {
          direction: r.readU8() as PerpDirectionValue,
          collateralE6: r.readU64(),
          leverageBps: r.readU32(),
          limitProbE9: r.readU64(),
        },
      };
    case PulseInstructionTag.ClosePerp:
      return { tag: 7, name: 'ClosePerp', args: { minPayoutE6: r.readU64() } };
    case PulseInstructionTag.CrankFundingAndOracle:
      return {
        tag: 8,
        name: 'CrankFundingAndOracle',
        args: { oracleSpotE6: r.readU64(), oracleFairProbE9: r.readU64() },
      };
    case PulseInstructionTag.LiquidatePerp:
      return { tag: 9, name: 'LiquidatePerp', args: {} };
    case PulseInstructionTag.ResolveMarket:
      return {
        tag: 10,
        name: 'ResolveMarket',
        args: { outcome: r.readU8() as 1 | 2, settledSpotE6: r.readU64() },
      };
    case PulseInstructionTag.ClaimSettled:
      return { tag: 11, name: 'ClaimSettled', args: {} };
    case PulseInstructionTag.MintMergeCompleteSet:
      return {
        tag: 12,
        name: 'MintMergeCompleteSet',
        args: { isMint: r.readU8() !== 0, amountE6: r.readU64() },
      };
    case PulseInstructionTag.HarvestShelteredUsdc:
      return { tag: 13, name: 'HarvestShelteredUsdc', args: {} };
    case PulseInstructionTag.ResolveMarketPyth:
      return { tag: 14, name: 'ResolveMarketPyth', args: {} };
    case PulseInstructionTag.AdlDeleveragePerp:
      return { tag: 15, name: 'AdlDeleveragePerp', args: {} };
    case PulseInstructionTag.SetProtocolPaused:
      return { tag: 16, name: 'SetProtocolPaused', args: { paused: r.readU8() !== 0 } };
    default:
      throw new Error(`Unknown PulsePM v2 instruction tag: ${tag}`);
  }
}

// ============================================================================
// Solana TransactionInstruction Builders (All 17 Instructions, Tags 0..16)
// Exact account order & signer/writable flags verified against `program/src/processor.rs`
// ============================================================================

/** Tag 0: InitConfig — [admin(S,W), config(W), system] */
export function buildInitConfigIx(
  admin: PublicKey,
  args: InitConfigArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeInitConfigData(args)),
  });
}

/** Tag 1: InitAndFaucet — [user(S,W), userPda(W), system] */
export function buildInitAndFaucetIx(
  user: PublicKey,
  args: InitAndFaucetArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [userPda] = deriveUserPda(user, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: userPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeInitAndFaucetData(args)),
  });
}

/** Tag 2: CreateMarket — [authority(S,W), config(W), userPda(W), market(W), spot(W), system] */
export function buildCreateMarketIx(
  authority: PublicKey,
  args: CreateMarketArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [userPda] = deriveUserPda(authority, pid);
  const [marketPda] = deriveMarketPda(args.marketId, pid);
  const [spotPda] = deriveSpotPda(marketPda, authority, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: userPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: spotPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeCreateMarketData(args)),
  });
}

/** Tag 3: SwapSpot — [user(S,W), config(W), userPda(W), market(W), spot(W), system] */
export function buildSwapSpotIx(
  user: PublicKey,
  marketPda: PublicKey,
  args: SwapSpotArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [userPda] = deriveUserPda(user, pid);
  const [spotPda] = deriveSpotPda(marketPda, user, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: userPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: spotPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeSwapSpotData(args)),
  });
}

/** Tag 4: AddLiquidity — [user(S,W), config(RO), userPda(W), market(W), spot(W), system] */
export function buildAddLiquidityIx(
  user: PublicKey,
  marketPda: PublicKey,
  args: AddLiquidityArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [userPda] = deriveUserPda(user, pid);
  const [spotPda] = deriveSpotPda(marketPda, user, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: userPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: spotPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeAddLiquidityData(args)),
  });
}

/** Tag 5: RemoveLiquidity — [user(S,W), config(RO), userPda(W), market(W), spot(W)] */
export function buildRemoveLiquidityIx(
  user: PublicKey,
  marketPda: PublicKey,
  args: RemoveLiquidityArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [userPda] = deriveUserPda(user, pid);
  const [spotPda] = deriveSpotPda(marketPda, user, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: userPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: spotPda, isSigner: false, isWritable: true },
    ],
    data: toInstructionData(encodeRemoveLiquidityData(args)),
  });
}

/** Tag 6: OpenOrModifyPerp — [user(S,W), config(W), userPda(W), market(W), perp(W), system] */
export function buildOpenOrModifyPerpIx(
  user: PublicKey,
  marketPda: PublicKey,
  args: OpenOrModifyPerpArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [userPda] = deriveUserPda(user, pid);
  const [perpPda] = derivePerpPda(marketPda, user, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: userPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: perpPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeOpenOrModifyPerpData(args)),
  });
}

/** Tag 7: ClosePerp — [user(S,W), config(W), userPda(W), market(W), perp(W)] */
export function buildClosePerpIx(
  user: PublicKey,
  marketPda: PublicKey,
  args: ClosePerpArgs = {},
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [userPda] = deriveUserPda(user, pid);
  const [perpPda] = derivePerpPda(marketPda, user, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: userPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: perpPda, isSigner: false, isWritable: true },
    ],
    data: toInstructionData(encodeClosePerpData(args)),
  });
}

export interface CrankFundingOptions {
  programId?: string | PublicKey;
  /** Optional Pyth PriceUpdateV2 account for best-effort on-chain telemetry sync (never reverts if stale). */
  pythPriceUpdate?: PublicKey;
}

/** Tag 8: CrankFundingAndOracle — [keeper(S), market(W), ?pythPriceUpdate(RO)] */
export function buildCrankFundingAndOracleIx(
  keeper: PublicKey,
  marketPda: PublicKey,
  args: CrankFundingAndOracleArgs,
  programIdOrOpts?: string | PublicKey | CrankFundingOptions,
): TransactionInstruction {
  const isOpts =
    typeof programIdOrOpts === 'object' &&
    programIdOrOpts !== null &&
    !(programIdOrOpts instanceof PublicKey);
  const pid = getProgramId(isOpts ? programIdOrOpts.programId : programIdOrOpts);
  const pythPda = isOpts ? programIdOrOpts.pythPriceUpdate : undefined;

  const keys = [
    { pubkey: keeper, isSigner: true, isWritable: false },
    { pubkey: marketPda, isSigner: false, isWritable: true },
  ];
  if (pythPda) {
    keys.push({ pubkey: pythPda, isSigner: false, isWritable: false });
  }
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: toInstructionData(encodeCrankFundingAndOracleData(args)),
  });
}

/** Tag 9: LiquidatePerp — [keeper(S,W), config(W), keeperUser(W), market(W), targetPerp(W), system] */
export function buildLiquidatePerpIx(
  keeper: PublicKey,
  marketPda: PublicKey,
  targetPerpPda: PublicKey,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [keeperUserPda] = deriveUserPda(keeper, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: keeper, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: keeperUserPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: targetPerpPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeLiquidatePerpData()),
  });
}

/** Tag 10: ResolveMarket — [admin(S), config(W), market(W)] */
export function buildResolveMarketIx(
  admin: PublicKey,
  marketPda: PublicKey,
  args: ResolveMarketArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
    ],
    data: toInstructionData(encodeResolveMarketData(args)),
  });
}

/** Tag 11: ClaimSettled — [user(S,W), config(W), userPda(W), market(W), spot(W), ?perp(W)] */
export function buildClaimSettledIx(
  user: PublicKey,
  marketPda: PublicKey,
  includePerpPda = true,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [userPda] = deriveUserPda(user, pid);
  const [spotPda] = deriveSpotPda(marketPda, user, pid);
  const keys = [
    { pubkey: user, isSigner: true, isWritable: true },
    { pubkey: configPda, isSigner: false, isWritable: true },
    { pubkey: userPda, isSigner: false, isWritable: true },
    { pubkey: marketPda, isSigner: false, isWritable: true },
    { pubkey: spotPda, isSigner: false, isWritable: true },
  ];
  if (includePerpPda) {
    const [perpPda] = derivePerpPda(marketPda, user, pid);
    keys.push({ pubkey: perpPda, isSigner: false, isWritable: true });
  }
  return new TransactionInstruction({
    programId: pid,
    keys,
    data: toInstructionData(encodeClaimSettledData()),
  });
}

/** Tag 12: MintMergeCompleteSet — [user(S,W), config(RO), userPda(W), market(W), spot(W), system] */
export function buildMintMergeCompleteSetIx(
  user: PublicKey,
  marketPda: PublicKey,
  args: MintMergeCompleteSetArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [userPda] = deriveUserPda(user, pid);
  const [spotPda] = deriveSpotPda(marketPda, user, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: false },
      { pubkey: userPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: spotPda, isSigner: false, isWritable: true },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeMintMergeCompleteSetData(args)),
  });
}

/** Tag 13: HarvestShelteredUsdc — [user(S,W), userPda(W), market(W), spot(W)] */
export function buildHarvestShelteredUsdcIx(
  user: PublicKey,
  marketPda: PublicKey,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [userPda] = deriveUserPda(user, pid);
  const [spotPda] = deriveSpotPda(marketPda, user, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: user, isSigner: true, isWritable: true },
      { pubkey: userPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: spotPda, isSigner: false, isWritable: true },
    ],
    data: toInstructionData(encodeHarvestShelteredUsdcData()),
  });
}

/**
 * Tag 14: ResolveMarketPyth — [caller(S,W), config(W), callerUser(W), market(W), pythPriceUpdate(RO), system]
 * Matches `program/src/processor.rs:process_resolve_market_pyth` exact account layout
 * (`configPda` is writable so active market net skew is retired from `cfg.global_net_perp_oi_e6`).
 */
export function buildResolveMarketPythIx(
  caller: PublicKey,
  marketPda: PublicKey,
  pythPriceUpdate: PublicKey,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  const [callerUserPda] = deriveUserPda(caller, pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: caller, isSigner: true, isWritable: true },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: callerUserPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: pythPriceUpdate, isSigner: false, isWritable: false },
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeResolveMarketPythData()),
  });
}

/**
 * Tag 15: AdlDeleveragePerp — [keeper(S), config(W), market(W), targetPerp(W), targetUser(W)]
 * Derives `targetPerpPda` and `targetUserPda` directly from `targetOwner`.
 */
export function buildAdlDeleveragePerpIx(
  keeper: PublicKey,
  marketPda: PublicKey,
  targetOwner: PublicKey,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [targetPerpPda] = derivePerpPda(marketPda, targetOwner, pid);
  const [targetUserPda] = deriveUserPda(targetOwner, pid);
  return buildAdlDeleveragePerpFromPdasIx(keeper, marketPda, targetPerpPda, targetUserPda, pid);
}

/** Tag 15: AdlDeleveragePerp with explicit pre-derived target PDAs. */
export function buildAdlDeleveragePerpFromPdasIx(
  keeper: PublicKey,
  marketPda: PublicKey,
  targetPerpPda: PublicKey,
  targetUserPda: PublicKey,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: keeper, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
      { pubkey: marketPda, isSigner: false, isWritable: true },
      { pubkey: targetPerpPda, isSigner: false, isWritable: true },
      { pubkey: targetUserPda, isSigner: false, isWritable: true },
    ],
    data: toInstructionData(encodeAdlDeleveragePerpData()),
  });
}

/** Tag 16: SetProtocolPaused — [admin(S), config(W)] */
export function buildSetProtocolPausedIx(
  admin: PublicKey,
  args: SetProtocolPausedArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  const [configPda] = deriveConfigPda(pid);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: admin, isSigner: true, isWritable: false },
      { pubkey: configPda, isSigner: false, isWritable: true },
    ],
    data: toInstructionData(encodeSetProtocolPausedData(args)),
  });
}

// ============================================================================
// 1-Signature Atomic Onboarding & Complete-Set Arbitrage Bundles
// ============================================================================

export type AtomicOnboardingTrade =
  | { kind: 'swap'; marketPda: PublicKey; args: SwapSpotArgs }
  | { kind: 'perp'; marketPda: PublicKey; args: OpenOrModifyPerpArgs };

export interface AtomicOnboardingParams {
  user: PublicKey;
  /** When true (e.g. user PDA does not yet exist), prepends `InitAndFaucet` in the same tx. */
  includeFaucet: boolean;
  /** Faucet mint amount in micro-USDC (defaults to 10,000 Test-USDC = `MAX_FAUCET_PER_CALL_E6`). */
  faucetAmountE6?: bigint | number;
  trade: AtomicOnboardingTrade;
  programId?: string | PublicKey;
}

/**
 * 1-Signature Atomic Onboarding Builder:
 * Bundles `[InitAndFaucet, SwapSpot | OpenOrModifyPerp]` into a single transaction (~95k CU)
 * so new Solflare / Phantom / Guest Burner / Blink users mint Test-USDC and enter a position
 * with a single wallet confirmation.
 */
export function buildAtomicOnboardingInstructions(
  params: AtomicOnboardingParams,
): TransactionInstruction[] {
  const pid = getProgramId(params.programId);
  const ixs: TransactionInstruction[] = [];

  if (params.includeFaucet) {
    const rawFaucet = params.faucetAmountE6 ?? MAX_FAUCET_PER_CALL_E6;
    const faucetBig = typeof rawFaucet === 'bigint' ? rawFaucet : BigInt(Math.trunc(rawFaucet));
    const capped = faucetBig > MAX_FAUCET_PER_CALL_E6 ? MAX_FAUCET_PER_CALL_E6 : faucetBig;
    ixs.push(buildInitAndFaucetIx(params.user, { amountE6: capped }, pid));
  }

  if (params.trade.kind === 'swap') {
    ixs.push(buildSwapSpotIx(params.user, params.trade.marketPda, params.trade.args, pid));
  } else {
    ixs.push(buildOpenOrModifyPerpIx(params.user, params.trade.marketPda, params.trade.args, pid));
  }

  return ixs;
}

/**
 * Atomic Complete-Set Rebalance Bundle (0-fee MintCompleteSet + Sell unwanted outcome leg):
 * Useful for Δ-hedge arb desks buying YES by minting complete sets and selling NO (or vice versa).
 */
export function buildCompleteSetArbInstructions(params: {
  user: PublicKey;
  marketPda: PublicKey;
  amountE6: bigint | number;
  /** Outcome leg to sell back to the pm-AMM after minting (0 = sell YES to keep NO, 1 = sell NO to keep YES). */
  sellOutcome: 0 | 1;
  minUsdcOutE6?: bigint | number;
  programId?: string | PublicKey;
}): TransactionInstruction[] {
  const pid = getProgramId(params.programId);
  return [
    buildMintMergeCompleteSetIx(
      params.user,
      params.marketPda,
      { isMint: true, amountE6: params.amountE6 },
      pid,
    ),
    buildSwapSpotIx(
      params.user,
      params.marketPda,
      {
        isBuy: false,
        outcome: params.sellOutcome,
        amountInE6: params.amountE6,
        minAmountOutE6: params.minUsdcOutE6 ?? 0n,
      },
      pid,
    ),
  ];
}
