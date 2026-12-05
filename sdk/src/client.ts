import { Connection, PublicKey, TransactionInstruction } from '@solana/web3.js';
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
import {
  type PythSupportedAsset,
  getProgramId,
  getRpcUrl,
  isProgramIdConfigured,
} from './config.js';
import {
  type FetchMarketEventHistoryOptions,
  type IndexedPulseEvent,
  fetchMarketEventHistory,
} from './events.js';
import {
  type AtomicOnboardingTrade,
  buildAtomicOnboardingInstructions,
} from './instructions.js';
import {
  deriveConfigPda,
  deriveMarketPda,
  derivePerpPda,
  deriveSpotPda,
  deriveUserPda,
} from './pda.js';
import { type DecodedPriceUpdateV2, fetchPythPriceUpdate } from './pyth.js';

export interface WithPubkey<T> {
  pubkey: PublicKey;
  account: T;
}

const MARKET_TAG_B58 = encodeBase58(utf8Bytes(ACCOUNT_TAGS.MARKET));
const PERP_TAG_B58 = encodeBase58(utf8Bytes(ACCOUNT_TAGS.PERP_POSITION));

/**
 * High-level browser, Edge & Node-safe Solana RPC reader for PulsePM v2 accounts,
 * Pyth `PriceUpdateV2` feeds, and `PPMEVT02` event streams.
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
    if (
      !info ||
      info.data.length !== ACCOUNT_SIZES.PROTOCOL_CONFIG ||
      (info.owner && !info.owner.equals(this.programId))
    ) {
      return null;
    }
    return { pubkey: configPda, account: decodeProtocolConfig(new Uint8Array(info.data)) };
  }

  async fetchUserAccount(user: PublicKey): Promise<WithPubkey<UserAccountData> | null> {
    const [userPda] = deriveUserPda(user, this.programId);
    const info = await this.connection.getAccountInfo(userPda, 'confirmed');
    if (
      !info ||
      info.data.length !== ACCOUNT_SIZES.USER_ACCOUNT ||
      (info.owner && !info.owner.equals(this.programId))
    ) {
      return null;
    }
    return { pubkey: userPda, account: decodeUserAccount(new Uint8Array(info.data)) };
  }

  async userAccountExists(user: PublicKey): Promise<boolean> {
    const acct = await this.fetchUserAccount(user);
    return acct !== null;
  }

  async fetchMarket(marketId: bigint | number): Promise<WithPubkey<MarketAccount> | null> {
    const [marketPda] = deriveMarketPda(marketId, this.programId);
    const info = await this.connection.getAccountInfo(marketPda, 'confirmed');
    if (
      !info ||
      info.data.length !== ACCOUNT_SIZES.MARKET ||
      (info.owner && !info.owner.equals(this.programId))
    ) {
      return null;
    }
    return { pubkey: marketPda, account: decodeMarket(new Uint8Array(info.data)) };
  }

  async fetchMarketByPubkey(marketPda: PublicKey): Promise<WithPubkey<MarketAccount> | null> {
    const info = await this.connection.getAccountInfo(marketPda, 'confirmed');
    if (
      !info ||
      info.data.length !== ACCOUNT_SIZES.MARKET ||
      (info.owner && !info.owner.equals(this.programId))
    ) {
      return null;
    }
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
      if (item.account.data.length !== ACCOUNT_SIZES.MARKET) continue;
      try {
        decoded.push({
          pubkey: item.pubkey,
          account: decodeMarket(new Uint8Array(item.account.data)),
        });
      } catch {
        // Ignore malformed accounts
      }
    }
    decoded.sort((a, b) =>
      a.account.marketId < b.account.marketId
        ? -1
        : a.account.marketId > b.account.marketId
          ? 1
          : 0,
    );
    return decoded;
  }

  async fetchSpotPosition(
    marketPda: PublicKey,
    user: PublicKey,
  ): Promise<WithPubkey<SpotPositionAccount> | null> {
    const [spotPda] = deriveSpotPda(marketPda, user, this.programId);
    const info = await this.connection.getAccountInfo(spotPda, 'confirmed');
    if (
      !info ||
      info.data.length !== ACCOUNT_SIZES.SPOT_POSITION ||
      (info.owner && !info.owner.equals(this.programId))
    ) {
      return null;
    }
    return { pubkey: spotPda, account: decodeSpotPosition(new Uint8Array(info.data)) };
  }

  async fetchPerpPosition(
    marketPda: PublicKey,
    user: PublicKey,
  ): Promise<WithPubkey<PerpPositionAccount> | null> {
    const [perpPda] = derivePerpPda(marketPda, user, this.programId);
    const info = await this.connection.getAccountInfo(perpPda, 'confirmed');
    if (
      !info ||
      info.data.length !== ACCOUNT_SIZES.PERP_POSITION ||
      (info.owner && !info.owner.equals(this.programId))
    ) {
      return null;
    }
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
      if (item.account.data.length !== ACCOUNT_SIZES.PERP_POSITION) continue;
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
      if (item.account.data.length !== ACCOUNT_SIZES.PERP_POSITION) continue;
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

  /** Reads and zero-copy decodes a live Pyth `PriceUpdateV2` account on-chain. */
  async fetchPythPrice(
    pdaOrAsset: PublicKey | PythSupportedAsset,
    cluster: 'devnet' | 'mainnet-beta' = 'devnet',
  ): Promise<DecodedPriceUpdateV2 | null> {
    return fetchPythPriceUpdate(this.connection, pdaOrAsset, cluster);
  }

  /** Fetches bounded (`limit <= 25`, `err === null`) `PPMEVT02` event history for a market. */
  async fetchMarketEvents(
    marketPda: PublicKey,
    opts?: FetchMarketEventHistoryOptions,
  ): Promise<IndexedPulseEvent[]> {
    return fetchMarketEventHistory(this.connection, marketPda, {
      ...opts,
      programId: opts?.programId ?? this.programId,
    });
  }

  /**
   * Builds 1-signature atomic onboarding instructions: automatically prepends `InitAndFaucet`
   * if the user's `UserAccount` PDA does not yet exist (unless overridden via `includeFaucet`).
   */
  async buildAtomicOnboarding(params: {
    user: PublicKey;
    trade: AtomicOnboardingTrade;
    includeFaucet?: boolean;
    faucetAmountE6?: bigint | number;
  }): Promise<{ instructions: TransactionInstruction[]; includedFaucet: boolean }> {
    const includeFaucet =
      params.includeFaucet !== undefined
        ? params.includeFaucet
        : !(await this.userAccountExists(params.user));
    const instructions = buildAtomicOnboardingInstructions({
      user: params.user,
      includeFaucet,
      faucetAmountE6: params.faucetAmountE6,
      trade: params.trade,
      programId: this.programId,
    });
    return { instructions, includedFaucet: includeFaucet };
  }
}
