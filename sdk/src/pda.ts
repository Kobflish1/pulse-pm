import { PublicKey } from '@solana/web3.js';
import { u64ToLeBytes, utf8Bytes } from './borsh.js';
import { getProgramId } from './config.js';

const SEED_CONFIG = utf8Bytes('config');
const SEED_USER = utf8Bytes('user');
const SEED_MARKET = utf8Bytes('market');
const SEED_SPOT = utf8Bytes('spot');
const SEED_PERP = utf8Bytes('perp');

/**
 * Derives ProtocolConfig PDA: seeds = [b"config"]
 */
export function deriveConfigPda(programId?: string | PublicKey): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_CONFIG], getProgramId(programId));
}

/**
 * Derives UserAccount PDA: seeds = [b"user", user_pubkey]
 */
export function deriveUserPda(
  user: PublicKey,
  programId?: string | PublicKey,
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync([SEED_USER, user.toBytes()], getProgramId(programId));
}

/**
 * Derives Market PDA: seeds = [b"market", &market_id.to_le_bytes()]
 */
export function deriveMarketPda(
  marketId: bigint | number,
  programId?: string | PublicKey,
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_MARKET, u64ToLeBytes(marketId)],
    getProgramId(programId),
  );
}

/**
 * Derives SpotPosition PDA: seeds = [b"spot", market_pubkey, user_pubkey]
 */
export function deriveSpotPda(
  market: PublicKey,
  user: PublicKey,
  programId?: string | PublicKey,
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_SPOT, market.toBytes(), user.toBytes()],
    getProgramId(programId),
  );
}

/**
 * Derives PerpPosition PDA: seeds = [b"perp", market_pubkey, user_pubkey]
 */
export function derivePerpPda(
  market: PublicKey,
  user: PublicKey,
  programId?: string | PublicKey,
): [PublicKey, number] {
  return PublicKey.findProgramAddressSync(
    [SEED_PERP, market.toBytes(), user.toBytes()],
    getProgramId(programId),
  );
}
