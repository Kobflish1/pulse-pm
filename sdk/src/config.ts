import { PublicKey } from '@solana/web3.js';

/**
 * Placeholder program ID sentinel used prior to Devnet deployment.
 * Valid canonical 32-byte Solana Base58 pubkey so PDA derivations never throw.
 */
export const PLACEHOLDER_DEVNET_PROGRAM_ID =
  'Pu1sePM111111111111111111111111111111111111';

/**
 * Configured PulsePM v2 Devnet Program ID (verified SBF deployment target).
 * `isProgramIdConfigured()` resolves to `true` by default.
 */
export const DEVNET_PROGRAM_ID = '24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur';

export const DEVNET_RPC_URL = 'https://api.devnet.solana.com';
export const SOLANA_CLUSTER = 'devnet' as const;

/** Solana Actions v2.2+ & CAIP-2 Blockchain Identifiers */
export const SOLANA_ACTIONS_VERSION = '2.2.1';
export const SOLANA_DEVNET_CAIP2 = 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1';
export const SOLANA_MAINNET_CAIP2 = 'solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp';

/** Official Pyth Solana Receiver Program ID (identical on Devnet & Mainnet-Beta). */
export const PYTH_RECEIVER_PROGRAM_ID = 'rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ';

/** Official Pyth Push Oracle Program ID (derives canonical shard-0 sponsored PriceUpdateV2 PDAs). */
export const PYTH_PUSH_ORACLE_PROGRAM_ID = 'pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT';

export type PythSupportedAsset = 'SOL' | 'BTC' | 'ETH';

export interface PythFeedRegistryEntry {
  asset: PythSupportedAsset;
  symbol: string;
  /** 64-char lowercase hex (32-byte Pyth feed ID). */
  feedIdHex: string;
  /** Live sponsored shard-0 PriceUpdateV2 PDA on Solana Devnet. */
  devnetPda: string;
  /** Sponsored shard-0 PriceUpdateV2 PDA on Solana Mainnet-Beta. */
  mainnetPda: string;
}

/**
 * Empirically verified Pyth Solana Receiver `PriceUpdateV2` shard-0 PDAs and 32-byte feed IDs.
 */
export const PYTH_FEEDS: Record<PythSupportedAsset, PythFeedRegistryEntry> = {
  SOL: {
    asset: 'SOL',
    symbol: 'SOL/USD',
    feedIdHex: 'ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d',
    devnetPda: '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE',
    mainnetPda: '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE',
  },
  BTC: {
    asset: 'BTC',
    symbol: 'BTC/USD',
    feedIdHex: 'e62df6c8b4a85fe1a67db44dc12de5db330f7ac66b72dc658afedf0f4a415b43',
    devnetPda: '4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo',
    mainnetPda: '4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo',
  },
  ETH: {
    asset: 'ETH',
    symbol: 'ETH/USD',
    feedIdHex: 'ff61491a931112ddf1bd8147cd1b641375f79f5825126d665480874634fd0ace',
    devnetPda: '42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC',
    mainnetPda: '42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC',
  },
};

/** Fixed-point & Protocol v2 Constants (exact match to `program/src/{state,pm_amm_math,risk_engine}.rs`) */
export const FP_SCALE = 1_000_000_000n;
export const FP_SCALE_NUM = 1_000_000_000;
export const Q40_SHIFT = 40n;
export const ONE_Q40 = 1n << Q40_SHIFT;
export const HALF_Q40 = 1n << (Q40_SHIFT - 1n);

export const USDC_DECIMALS = 6;
export const USDC_UNIT = 1_000_000;
export const USDC_UNIT_BIGINT = 1_000_000n;

export const BPS_DENOMINATOR = 10_000;
export const INITIAL_INSURANCE_RESERVE_E6 = 100_000_000_000n; // 100,000 Test-USDC
export const DEFAULT_ADL_THRESHOLD_USDC = 20_000_000_000n; // 20,000 Test-USDC
export const DEFAULT_SWAP_FEE_BPS = 20; // 0.20% base (80% LP, 20% Insurance)
export const MAX_DYNAMIC_SWAP_FEE_BPS = 150; // 1.50% toxicity/gamma cap
export const DEFAULT_PERP_FEE_BPS = 10; // 0.10% to Insurance (50% discount if skew-reducing)
export const DEFAULT_MAX_LEVERAGE_X = 5;
export const DEFAULT_INITIAL_MARGIN_BPS = 2_000; // 20%
export const DEFAULT_MAINTENANCE_MARGIN_BPS = 800; // 8%
export const DEFAULT_LIQUIDATION_BOUNTY_BPS = 200; // 2.0%
export const DEFAULT_LIQ_INS_PENALTY_BPS = 100; // 1.0%
export const DEFAULT_TARGET_PARTIAL_MARGIN_BPS = 1_200; // 12.0%
export const DEFAULT_MAX_SKEW_INS_BPS = 5_000; // 50.0% of insurance vault
export const DEFAULT_EWMA_HALF_LIFE_SECS = 60;
export const DEFAULT_MAX_MARK_VEL_E9_PER_SEC = 2_500_000; // 0.25%/s
export const MAX_SKEW_SPREAD_E9 = 25_000_000n; // 2.5%
export const SKEW_SPREAD_SCALE_E9 = 10_000_000n; // 1.0% at skew == L_active
export const EMERGENCY_GRACE_SECS = 86_400; // 24h post-expiry Pyth grace window
export const DEFAULT_MIN_TAU_SECS = 3_600; // 1 hour floor
export const MAX_FAUCET_PER_CALL_E6 = 10_000_000_000n; // 10,000 Test-USDC
export const MIN_INITIAL_L0_E6 = 10_000_000n; // 10 Test-USDC
export const MIN_ACTIVE_L_E6 = 100_000n; // 0.10 Test-USDC
export const MIN_PERP_COLLATERAL_E6 = 1_000_000n; // 1.00 Test-USDC
export const FUNDING_RATE_CAP_BPS_PER_HOUR = 50; // +/-50 bps/hr

export const MIN_PROB_E9 = 1_000_000; // 0.001
export const MAX_PROB_E9 = 999_000_000; // 0.999
export const MIN_PROB_E9_BIGINT = 1_000_000n;
export const MAX_PROB_E9_BIGINT = 999_000_000n;
export const Z_CLAMP = 3.090232306; // Phi(3.090232306) ~= 0.999

export interface PulseConfigOptions {
  programId?: string | PublicKey;
  rpcUrl?: string;
}

/**
 * Resolves the active PulsePM Program ID.
 * Priority: explicit override -> PULSEPM_PROGRAM_ID (Node) -> VITE_PULSEPM_PROGRAM_ID (Vite) -> DEVNET_PROGRAM_ID.
 */
export function getProgramId(override?: string | PublicKey): PublicKey {
  if (override) {
    return override instanceof PublicKey ? override : new PublicKey(override);
  }
  const envId = readEnvVar('PULSEPM_PROGRAM_ID') || readEnvVar('VITE_PULSEPM_PROGRAM_ID');
  if (envId) {
    return new PublicKey(envId);
  }
  return new PublicKey(DEVNET_PROGRAM_ID);
}

export function getRpcUrl(override?: string): string {
  if (override) return override;
  return (
    readEnvVar('PULSEPM_RPC_URL') ||
    readEnvVar('VITE_SOLANA_RPC_URL') ||
    DEVNET_RPC_URL
  );
}

/**
 * Returns true if the resolved Program ID is a real deployed address
 * (i.e., not the placeholder sentinel).
 */
export function isProgramIdConfigured(programId?: string | PublicKey): boolean {
  const pk = getProgramId(programId);
  return pk.toBase58() !== PLACEHOLDER_DEVNET_PROGRAM_ID;
}

export function explorerTxUrl(signature: string, cluster: string = SOLANA_CLUSTER): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=${cluster}`;
}

export function explorerAddressUrl(
  address: string | PublicKey,
  cluster: string = SOLANA_CLUSTER,
): string {
  const addr = address instanceof PublicKey ? address.toBase58() : address;
  return `https://explorer.solana.com/address/${addr}?cluster=${cluster}`;
}

function readEnvVar(name: string): string | undefined {
  // Browser Vite import.meta.env support (safe in both Node & Vite)
  try {
    const meta = import.meta as unknown as { env?: Record<string, string | undefined> };
    if (meta?.env && typeof meta.env[name] === 'string' && meta.env[name]!.trim().length > 0) {
      return meta.env[name]!.trim();
    }
  } catch {
    // ignore
  }
  // Node process.env support
  try {
    const proc = (
      globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }
    ).process;
    if (proc?.env && typeof proc.env[name] === 'string' && proc.env[name]!.trim().length > 0) {
      return proc.env[name]!.trim();
    }
  } catch {
    // ignore
  }
  return undefined;
}
