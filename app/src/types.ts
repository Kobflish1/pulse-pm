import type { PublicKey } from '@solana/web3.js';
import type {
  DislocationAnalysis,
  LiveAssetFeed,
  MarketAccount,
  PerpPositionAccount,
  PerpPositionMetrics,
  SpotPositionAccount,
  SupportedAsset,
} from '@pulsepm/sdk';

export type TerminalDataMode = 'LIVE_DEVNET' | 'SIMULATION_PREVIEW';

export type ActiveWalletKind = 'adapter' | 'burner' | 'none';

export interface TerminalMarket {
  pubkey: PublicKey;
  account: MarketAccount;
  asset: SupportedAsset;
  isOnChain: boolean;
  feed: LiveAssetFeed | null;
  dislocation: DislocationAnalysis;
}

export interface RadarPerpEntry {
  pubkey: PublicKey;
  account: PerpPositionAccount;
  marketPubkey: PublicKey;
  marketSymbol: string;
  metrics: PerpPositionMetrics;
  isOnChain: boolean;
}

export interface TxLogEntry {
  id: string;
  timestampMs: number;
  label: string;
  detail: string;
  status: 'confirmed' | 'simulated' | 'error';
  /** Real Solana Devnet transaction signature ONLY when broadcast on-chain */
  signature?: string;
}

export interface UserMarketHoldings {
  spot: SpotPositionAccount | null;
  perp: PerpPositionAccount | null;
}
