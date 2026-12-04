import { PublicKey } from '@solana/web3.js';

/**
 * Placeholder program ID used prior to updating with the deployed Devnet address.
 * Valid canonical 32-byte Solana Base58 pubkey so PDA derivations never throw.
 */
export const PLACEHOLDER_DEVNET_PROGRAM_ID =
  'Pu1sePM111111111111111111111111111111111111';

/**
 * ============================================================================
 * 1-LINE DEPLOYMENT HOOK:
 * Replace this string with `program_id` from `deployed_devnet.json` once the
 * native Rust SBF program is deployed to Solana Devnet.
 * ============================================================================
 */
export const DEVNET_PROGRAM_ID = PLACEHOLDER_DEVNET_PROGRAM_ID;

export const DEVNET_RPC_URL = 'https://api.devnet.solana.com';
export const SOLANA_CLUSTER = 'devnet' as const;

/** Fixed-point & Protocol Constants (mirroring PROTOCOL_SPEC.md v1.0) */
export const FP_SCALE = 1_000_000_000n;
export const FP_SCALE_NUM = 1_000_000_000;
export const USDC_DECIMALS = 6;
export const USDC_UNIT = 1_000_000;
export const USDC_UNIT_BIGINT = 1_000_000n;

export const BPS_DENOMINATOR = 10_000;
export const DEFAULT_SWAP_FEE_BPS = 20; // 0.20% (80% LP, 20% Insurance)
export const DEFAULT_PERP_FEE_BPS = 10; // 0.10% to Insurance
export const DEFAULT_MAX_LEVERAGE_X = 5;
export const DEFAULT_INITIAL_MARGIN_BPS = 2_000; // 20%
export const DEFAULT_MAINTENANCE_MARGIN_BPS = 800; // 8%
export const DEFAULT_LIQUIDATION_BOUNTY_BPS = 250; // 2.5%
export const DEFAULT_MIN_TAU_SECS = 3_600; // 1 hour floor
export const MAX_FAUCET_PER_CALL_E6 = 10_000_000_000n; // 10,000 Test-USDC
export const FUNDING_RATE_CAP_BPS_PER_HOUR = 50; // +/-50 bps/hr

export const MIN_PROB_E9 = 1_000_000; // 0.001
export const MAX_PROB_E9 = 999_000_000; // 0.999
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
    const proc = (globalThis as unknown as { process?: { env?: Record<string, string | undefined> } }).process;
    if (proc?.env && typeof proc.env[name] === 'string' && proc.env[name]!.trim().length > 0) {
      return proc.env[name]!.trim();
    }
  } catch {
    // ignore
  }
  return undefined;
}
