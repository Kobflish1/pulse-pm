import type { PublicKey } from '@solana/web3.js';
import type {
  DecodedPriceUpdateV2,
  DislocationAnalysis,
  LiquidationPlan,
  LiveAssetFeed,
  MarketAccount,
  MarketStatusValue,
  PerpPositionAccount,
  PerpPositionMetrics,
  SpotPositionAccount,
  SupportedAsset,
  TradeTapePoint,
} from '@pulsepm/sdk';

export type TerminalDataMode = 'LIVE_DEVNET' | 'SIMULATION_PREVIEW';

export type ActiveWalletKind = 'adapter' | 'burner' | 'none';

export type OrderTicketTab = 'spot' | 'perp' | 'lp' | 'mintmerge';

export type LabTabId = 'live' | 'lvr' | 'slippage' | 'proof';

export interface OrderPrefillIntent {
  nonce: number;
  tab: OrderTicketTab;
  marketId?: string;
  isBuy?: boolean;
  outcome?: 0 | 1;
  perpDir?: 0 | 1;
  leverageX?: number;
  amountUsd?: number;
  sourceLabel?: string;
}

export interface TerminalMarket {
  pubkey: PublicKey;
  account: MarketAccount;
  asset: SupportedAsset;
  isOnChain: boolean;
  isPythBacked: boolean;
  isExpired: boolean;
  isResolved: boolean;
  feed: LiveAssetFeed | null;
  pythPrice: DecodedPriceUpdateV2 | null;
  dislocation: DislocationAnalysis;
}

export interface RadarPerpEntry {
  pubkey: PublicKey;
  account: PerpPositionAccount;
  marketPubkey: PublicKey;
  marketId: bigint;
  marketSymbol: string;
  marketStatus: MarketStatusValue;
  metrics: PerpPositionMetrics;
  liquidationPlan: LiquidationPlan;
  isResolvedSweepable: boolean;
  isAdlEligible: boolean;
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

export interface ProtocolSolvencySummary {
  insuranceVaultUsd: number;
  adlThresholdUsd: number;
  badDebtUsd: number;
  totalLockedCollateralUsd: number;
  globalNetSkewUsd: number;
  maxGlobalSkewUsd: number;
  /** Exact micro-USDC & bps fields for bit-exact SDK `validatePerpOpenRiskCaps` parity */
  insuranceVaultUsdc: bigint;
  adlThresholdUsdc: bigint;
  badDebtE6: bigint;
  globalNetPerpOiE6: bigint;
  maxSkewInsBps: number;
  adlActive: boolean;
  paused: boolean;
  spotVaultIsolated: boolean;
  ewmaActive: boolean;
}

export interface DemoStepReceipt {
  completed: boolean;
  signature?: string;
  detail?: string;
}

export interface DemoProgressState {
  step1Faucet: DemoStepReceipt;
  step2Trade: DemoStepReceipt;
  step3HarvestOrPyth: DemoStepReceipt;
}

export interface ChartTapeSeriesPoint extends TradeTapePoint {
  fairProb: number;
}
