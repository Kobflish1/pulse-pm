import { PublicKey, SystemProgram, TransactionInstruction } from '@solana/web3.js';
import {
  type AssetCodeValue,
  BinaryReader,
  BinaryWriter,
  type PerpDirectionValue,
  toInstructionData,
} from './borsh.js';
import { getProgramId } from './config.js';
import {
  deriveConfigPda,
  deriveMarketPda,
  derivePerpPda,
  deriveSpotPda,
  deriveUserPda,
} from './pda.js';

/** Exact instruction discriminator tags (`0..11`, PROTOCOL_SPEC.md Section 5) */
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
} as const;
export type PulseInstructionTagValue =
  (typeof PulseInstructionTag)[keyof typeof PulseInstructionTag];

export interface InitConfigArgs {
  swapFeeBps: number;
  perpFeeBps: number;
  maxLeverageX: number;
  maintenanceMarginBps: number;
  liquidationBountyBps: number;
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

// ============================================================================
// Pure Binary Instruction Data Encoders (Uint8Array)
// ============================================================================

export function encodeInitConfigData(args: InitConfigArgs): Uint8Array {
  return new BinaryWriter(10)
    .writeU8(PulseInstructionTag.InitConfig)
    .writeU16(args.swapFeeBps)
    .writeU16(args.perpFeeBps)
    .writeU8(args.maxLeverageX)
    .writeU16(args.maintenanceMarginBps)
    .writeU16(args.liquidationBountyBps)
    .toUint8Array();
}

export function encodeInitAndFaucetData(args: InitAndFaucetArgs): Uint8Array {
  return new BinaryWriter(9)
    .writeU8(PulseInstructionTag.InitAndFaucet)
    .writeU64(args.amountE6)
    .toUint8Array();
}

export function encodeCreateMarketData(args: CreateMarketArgs): Uint8Array {
  return new BinaryWriter(162)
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
    .toUint8Array();
}

export function encodeSwapSpotData(args: SwapSpotArgs): Uint8Array {
  return new BinaryWriter(19)
    .writeU8(PulseInstructionTag.SwapSpot)
    .writeU8(args.isBuy ? 1 : 0)
    .writeU8(args.outcome)
    .writeU64(args.amountInE6)
    .writeU64(args.minAmountOutE6)
    .toUint8Array();
}

export function encodeAddLiquidityData(args: AddLiquidityArgs): Uint8Array {
  return new BinaryWriter(17)
    .writeU8(PulseInstructionTag.AddLiquidity)
    .writeU64(args.usdcAmountE6)
    .writeU64(args.minLpShares)
    .toUint8Array();
}

export function encodeRemoveLiquidityData(args: RemoveLiquidityArgs): Uint8Array {
  return new BinaryWriter(17)
    .writeU8(PulseInstructionTag.RemoveLiquidity)
    .writeU64(args.lpSharesBurn)
    .writeU64(args.minUsdcOutE6)
    .toUint8Array();
}

export function encodeOpenOrModifyPerpData(args: OpenOrModifyPerpArgs): Uint8Array {
  return new BinaryWriter(14)
    .writeU8(PulseInstructionTag.OpenOrModifyPerp)
    .writeU8(args.direction)
    .writeU64(args.collateralE6)
    .writeU32(args.leverageBps)
    .toUint8Array();
}

export function encodeClosePerpData(): Uint8Array {
  return new BinaryWriter(1).writeU8(PulseInstructionTag.ClosePerp).toUint8Array();
}

export function encodeCrankFundingAndOracleData(args: CrankFundingAndOracleArgs): Uint8Array {
  return new BinaryWriter(17)
    .writeU8(PulseInstructionTag.CrankFundingAndOracle)
    .writeU64(args.oracleSpotE6)
    .writeU64(args.oracleFairProbE9)
    .toUint8Array();
}

export function encodeLiquidatePerpData(): Uint8Array {
  return new BinaryWriter(1).writeU8(PulseInstructionTag.LiquidatePerp).toUint8Array();
}

export function encodeResolveMarketData(args: ResolveMarketArgs): Uint8Array {
  return new BinaryWriter(10)
    .writeU8(PulseInstructionTag.ResolveMarket)
    .writeU8(args.outcome)
    .writeU64(args.settledSpotE6)
    .toUint8Array();
}

export function encodeClaimSettledData(): Uint8Array {
  return new BinaryWriter(1).writeU8(PulseInstructionTag.ClaimSettled).toUint8Array();
}

export type DecodedInstruction =
  | { tag: 0; name: 'InitConfig'; args: InitConfigArgs }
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
      args: { direction: PerpDirectionValue; collateralE6: bigint; leverageBps: number };
    }
  | { tag: 7; name: 'ClosePerp'; args: Record<string, never> }
  | {
      tag: 8;
      name: 'CrankFundingAndOracle';
      args: { oracleSpotE6: bigint; oracleFairProbE9: bigint };
    }
  | { tag: 9; name: 'LiquidatePerp'; args: Record<string, never> }
  | { tag: 10; name: 'ResolveMarket'; args: { outcome: 1 | 2; settledSpotE6: bigint } }
  | { tag: 11; name: 'ClaimSettled'; args: Record<string, never> };

/** Decodes raw PulsePM instruction bytes (for inspection, testing, and explorer decoding). */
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
        },
      };
    case PulseInstructionTag.ClosePerp:
      return { tag: 7, name: 'ClosePerp', args: {} };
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
    default:
      throw new Error(`Unknown PulsePM instruction tag: ${tag}`);
  }
}

// ============================================================================
// Solana TransactionInstruction Builders (All 12 Instructions, 0..11)
// ============================================================================

/** Tag 0: InitConfig */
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

/** Tag 1: InitAndFaucet */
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

/** Tag 2: CreateMarket */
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

/** Tag 3: SwapSpot */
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

/** Tag 4: AddLiquidity */
export function buildAddLiquidityIx(
  user: PublicKey,
  marketPda: PublicKey,
  args: AddLiquidityArgs,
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
      { pubkey: SystemProgram.programId, isSigner: false, isWritable: false },
    ],
    data: toInstructionData(encodeAddLiquidityData(args)),
  });
}

/** Tag 5: RemoveLiquidity */
export function buildRemoveLiquidityIx(
  user: PublicKey,
  marketPda: PublicKey,
  args: RemoveLiquidityArgs,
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
    data: toInstructionData(encodeRemoveLiquidityData(args)),
  });
}

/** Tag 6: OpenOrModifyPerp */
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

/** Tag 7: ClosePerp */
export function buildClosePerpIx(
  user: PublicKey,
  marketPda: PublicKey,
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
    data: toInstructionData(encodeClosePerpData()),
  });
}

/** Tag 8: CrankFundingAndOracle */
export function buildCrankFundingAndOracleIx(
  keeper: PublicKey,
  marketPda: PublicKey,
  args: CrankFundingAndOracleArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: keeper, isSigner: true, isWritable: false },
      { pubkey: marketPda, isSigner: false, isWritable: true },
    ],
    data: toInstructionData(encodeCrankFundingAndOracleData(args)),
  });
}

/** Tag 9: LiquidatePerp */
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

/** Tag 10: ResolveMarket */
export function buildResolveMarketIx(
  authority: PublicKey,
  marketPda: PublicKey,
  args: ResolveMarketArgs,
  programId?: string | PublicKey,
): TransactionInstruction {
  const pid = getProgramId(programId);
  return new TransactionInstruction({
    programId: pid,
    keys: [
      { pubkey: authority, isSigner: true, isWritable: false },
      { pubkey: marketPda, isSigner: false, isWritable: true },
    ],
    data: toInstructionData(encodeResolveMarketData(args)),
  });
}

/** Tag 11: ClaimSettled */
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
