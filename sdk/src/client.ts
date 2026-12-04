import { Connection, PublicKey } from '@solana/web3.js';
import {
  ACCOUNT_SIZES,
  ACCOUNT_TAGS,
  type MarketAccount,
  type PerpPositionAccount,
  type ProtocolConfigAccount,
  type SpotPositionAccount,
  type UserAccountData,
  decodeMarket,
  decodePerpPosition,
  decodeProtocolConfig,
  decodeSpotPosition,
  decodeUserAccount,
  encodeBase58,
  utf8Bytes,
} from './borsh.js';
import { getProgramId, getRpcUrl, isProgramIdConfigured } from './config.js';
import {
  deriveConfigPda,
  deriveMarketPda,
  derivePerpPda,
  deriveSpotPda,
  deriveUserPda,
} from './pda.js';

export interface WithPubkey<T> {
  pubkey: PublicKey;
  account: T;
}

const MARKET_TAG_B58 = encodeBase58(utf8Bytes(ACCOUNT_TAGS.MARKET));
const PERP_TAG_B58 = encodeBase58(utf8Bytes(ACCOUNT_TAGS.PERP_POSITION));

/**
 * High-level browser & Node-safe Solana RPC reader for PulsePM accounts.
 */
export class PulseClient {
  public readonly connection: Connection;
  public readonly programId: PublicKey;

  constructor(opts?: { connection?: Connection; rpcUrl?: string; programId?: string | PublicKey }) {
    this.connection =
      opts?.connection ?? new Connection(getRpcUrl(opts?.rpcUrl), 'confirmed');
    this.programId = getProgramId(opts?.programId);
  }

  get isConfigured(): boolean {
    return isProgramIdConfigured(this.programId);
  }

  async isProgramExecutable(): Promise<boolean> {
    if (!this.isConfigured) return false;
    try {
      const info = await this.connection.getAccountInfo(this.programId, 'confirmed');
      return Boolean(info && info.executable);
    } catch {
      return false;
    }
  }

  async fetchConfig(): Promise<WithPubkey<ProtocolConfigAccount> | null> {
    const [configPda] = deriveConfigPda(this.programId);
    const info = await this.connection.getAccountInfo(configPda, 'confirmed');
    if (!info || info.data.length < ACCOUNT_SIZES.PROTOCOL_CONFIG) return null;
    return { pubkey: configPda, account: decodeProtocolConfig(new Uint8Array(info.data)) };
  }

  async fetchUserAccount(user: PublicKey): Promise<WithPubkey<UserAccountData> | null> {
    const [userPda] = deriveUserPda(user, this.programId);
    const info = await this.connection.getAccountInfo(userPda, 'confirmed');
    if (!info || info.data.length < ACCOUNT_SIZES.USER_ACCOUNT) return null;
    return { pubkey: userPda, account: decodeUserAccount(new Uint8Array(info.data)) };
  }

  async fetchMarket(marketId: bigint | number): Promise<WithPubkey<MarketAccount> | null> {
    const [marketPda] = deriveMarketPda(marketId, this.programId);
    const info = await this.connection.getAccountInfo(marketPda, 'confirmed');
    if (!info || info.data.length < ACCOUNT_SIZES.MARKET) return null;
    return { pubkey: marketPda, account: decodeMarket(new Uint8Array(info.data)) };
  }

  async fetchMarketByPubkey(marketPda: PublicKey): Promise<WithPubkey<MarketAccount> | null> {
    const info = await this.connection.getAccountInfo(marketPda, 'confirmed');
    if (!info || info.data.length < ACCOUNT_SIZES.MARKET) return null;
    return { pubkey: marketPda, account: decodeMarket(new Uint8Array(info.data)) };
  }

  async fetchAllMarkets(): Promise<Array<WithPubkey<MarketAccount>>> {
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: 'confirmed',
      filters: [
        { dataSize: ACCOUNT_SIZES.MARKET },
        { memcmp: { offset: 0, bytes: MARKET_TAG_B58 } },
      ],
    });
    const decoded: Array<WithPubkey<MarketAccount>> = [];
    for (const item of accounts) {
      try {
        decoded.push({
          pubkey: item.pubkey,
          account: decodeMarket(new Uint8Array(item.account.data)),
        });
      } catch {
        // Ignore malformed accounts
      }
    }
    decoded.sort((a, b) => Number(a.account.marketId - b.account.marketId));
    return decoded;
  }

  async fetchSpotPosition(
    marketPda: PublicKey,
    user: PublicKey,
  ): Promise<WithPubkey<SpotPositionAccount> | null> {
    const [spotPda] = deriveSpotPda(marketPda, user, this.programId);
    const info = await this.connection.getAccountInfo(spotPda, 'confirmed');
    if (!info || info.data.length < ACCOUNT_SIZES.SPOT_POSITION) return null;
    return { pubkey: spotPda, account: decodeSpotPosition(new Uint8Array(info.data)) };
  }

  async fetchPerpPosition(
    marketPda: PublicKey,
    user: PublicKey,
  ): Promise<WithPubkey<PerpPositionAccount> | null> {
    const [perpPda] = derivePerpPda(marketPda, user, this.programId);
    const info = await this.connection.getAccountInfo(perpPda, 'confirmed');
    if (!info || info.data.length < ACCOUNT_SIZES.PERP_POSITION) return null;
    return { pubkey: perpPda, account: decodePerpPosition(new Uint8Array(info.data)) };
  }

  async fetchAllPerpPositions(onlyOpen = true): Promise<Array<WithPubkey<PerpPositionAccount>>> {
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: 'confirmed',
      filters: [
        { dataSize: ACCOUNT_SIZES.PERP_POSITION },
        { memcmp: { offset: 0, bytes: PERP_TAG_B58 } },
      ],
    });
    const decoded: Array<WithPubkey<PerpPositionAccount>> = [];
    for (const item of accounts) {
      try {
        const account = decodePerpPosition(new Uint8Array(item.account.data));
        if (!onlyOpen || account.isOpen) {
          decoded.push({ pubkey: item.pubkey, account });
        }
      } catch {
        // Ignore malformed accounts
      }
    }
    return decoded;
  }

  async fetchMarketPerpPositions(
    marketPda: PublicKey,
    onlyOpen = true,
  ): Promise<Array<WithPubkey<PerpPositionAccount>>> {
    const accounts = await this.connection.getProgramAccounts(this.programId, {
      commitment: 'confirmed',
      filters: [
        { dataSize: ACCOUNT_SIZES.PERP_POSITION },
        { memcmp: { offset: 0, bytes: PERP_TAG_B58 } },
        { memcmp: { offset: 8, bytes: marketPda.toBase58() } },
      ],
    });
    const decoded: Array<WithPubkey<PerpPositionAccount>> = [];
    for (const item of accounts) {
      try {
        const account = decodePerpPosition(new Uint8Array(item.account.data));
        if (!onlyOpen || account.isOpen) {
          decoded.push({ pubkey: item.pubkey, account });
        }
      } catch {
        // Ignore malformed accounts
      }
    }
    return decoded;
  }
}
