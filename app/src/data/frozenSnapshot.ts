import rawHistory from './verified_devnet_history.json';
import { cleanReceiptDetail, sanitizePublicCopy, splitReceiptLabel } from './copySanitizer';

export type AssetTicker = 'SOL' | 'BTC' | 'ETH';

export interface VerifiedEvent {
  signature: string;
  slot: number;
  ts: number;
  marketId: number;
  kind: 'swap' | 'perp' | 'resolve';
  sideLabel: string;
  notionalUsd: number;
  spotProb: number;
  ewmaProb: number;
  feeOrPnlUsd: number;
  trader?: string;
  pythSlot?: number;
}

export interface VerifiedReceipt {
  id: string;
  timestampMs: number;
  slot: number;
  computeUnits: number;
  action: string;
  marketLabel: string;
  detail: string;
  category: 'trade' | 'settlement' | 'keeper' | 'setup';
  status: 'confirmed';
  signature: string;
  explorerUrl: string;
}

export interface MarketDefinition {
  marketId: number;
  symbol: string;
  shortLabel: string;
  asset: AssetTicker;
  question: string;
  strikeUsd: number;
  seedSpotUsd: number;
  latestSpotUsd: number;
  expiryLabel: string;
  expiryTs: number;
  status: 'active' | 'settled_yes';
  spotProb: number;
  ewmaProb: number;
  l0Usdc: number;
  lActiveUsdc: number;
  shelteredUsdc: number;
  longOiUsdc: number;
  shortOiUsdc: number;
  volume24hUsd: number;
  daysToExpiry: number;
  marketPda: string;
  pythPda: string;
  createTx: string;
  settlementTx: string | null;
  settlementPriceUsd: number | null;
  settlementSlot: number | null;
  settlementCu: number | null;
  pythPostedSlot: number | null;
}

export interface ComputeUnitBenchmark {
  instruction: string;
  shortName: string;
  sbfCu: number;
  devnetCu: number | null;
  category: 'spot' | 'perp' | 'lifecycle' | 'settlement';
}

export interface BlinkCheckRow {
  method: string;
  endpoint: string;
  status: string;
  payloadNote: string;
}

export const PROTOCOL_FACTS = {
  productName: 'PulsePM',
  versionLabel: 'v2.0.0 Hardened',
  cluster: 'Solana Devnet',
  programId: '24sjbKZHaKTY5Qp4Bkw9iCi5Bh8uEPaH7tipHZrRRDur',
  configPda: '6uyrbajk4LGx3TcAJJ72e5rooQmLGLMmRX3q7Q3fEsdj',
  actionsPublicUrl: 'https://pulsepm-actions.pulsepm-actions.workers.dev',
  actionsVersion: '2.2.1',
  devnetCaip2: 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  snapshotSlot: rawHistory.snapshotSlot,
  capturedAtUtc: rawHistory.capturedAtUtc,
  totalVerifiedDevnetTxs: rawHistory.totalVerifiedDevnetTxs,
  devnetReceiptsCount: rawHistory.receipts.length,
  devnetEventsDecoded: rawHistory.events.length,
  localSbfEventsDecoded: 24,
  binaryBytes: 297096,
  binaryCeilingBytes: 327680,
  totalPdaBytes: 905,
  pdaAccountCount: 5,
  instructionCount: 17,
  cuCeiling: 68000,
  warmBuyCeiling: 55000,
  peakSingleIxCu: 57034,
  warmBuyEqCu: 38130,
  warmBuyToxCu: 52558,
  sellClosedFormCu: 19802,
  solvencyDriftUsdc: 0,
  insurancePoolUsdc: 100000,
  adlThresholdUsdc: 20000,
  ewmaHalfLifeSecs: 60,
  ewmaVelocityClampBpsPerSec: 25,
  spotBaseFeeBps: 20,
  spotMaxFeeBps: 150,
  perpFeeBps: 10,
  perpSkewRebateFeeBps: 5,
  initialMarginBps: 2000,
  maintMarginBps: 800,
  partialLiqTargetBps: 1200,
  fullLiqFloorBps: 300,
  fundingCapBpsPerHr: 50,
  tests: {
    total: 96,
    rust: 32,
    sdk: 47,
    actions: 9,
    keeper: 8,
    exploitAssertions: 5,
  },
  pythProof: {
    marketId: 3,
    symbol: 'SOL-LIVE-PYTH',
    marketPda: 'AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc',
    pythPda: '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE',
    priceUsd: 56.920352,
    strikeUsd: 51.0,
    pythPostedSlot: 529705880,
    settlementSlot: 529705885,
    settlementCu: 27156,
    signature:
      '3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ',
    claimSignature:
      '3M6YdfpDVh9drgeCs8P77Yc9we2RcfcKAWtmeCNsDAuNC33hi8irLAPY9Uxm69rsUCnfP8JnYccNHHUfN6CG1KNp',
    claimCu: 9318,
  },
} as const;

export function explorerTxUrl(signature: string): string {
  return `https://explorer.solana.com/tx/${signature}?cluster=devnet`;
}

export function explorerAddressUrl(address: string): string {
  return `https://explorer.solana.com/address/${address}?cluster=devnet`;
}

export const CANDLES_1H: Record<AssetTicker, ReadonlyArray<readonly [number, number]>> = {
  SOL: rawHistory.candles1h.SOL as Array<[number, number]>,
  BTC: rawHistory.candles1h.BTC as Array<[number, number]>,
  ETH: rawHistory.candles1h.ETH as Array<[number, number]>,
};

const latestCandle = (asset: AssetTicker): number => {
  const series = CANDLES_1H[asset];
  return series[series.length - 1]?.[1] ?? 0;
};

export const MARKETS: readonly MarketDefinition[] = [
  {
    marketId: 0,
    symbol: 'SOL-80-DEC15',
    shortLabel: 'SOL $80',
    asset: 'SOL',
    question: 'Will SOL trade at or above $80.00 on Pyth on Dec 15, 2026 at 21:00 UTC?',
    strikeUsd: 80,
    seedSpotUsd: 56.89,
    latestSpotUsd: latestCandle('SOL'),
    expiryLabel: 'Dec 15, 2026',
    expiryTs: 1797368400,
    status: 'active',
    spotProb: 0.464884,
    ewmaProb: 0.460501,
    l0Usdc: 10000,
    lActiveUsdc: 9640,
    shelteredUsdc: 287.4,
    longOiUsdc: 500,
    shortOiUsdc: 0,
    volume24hUsd: 857.93,
    daysToExpiry: 9.3,
    marketPda: '9DQmdwQ1MWWDFC288F8FUQ1sxPYjcaRZWgwkEDYH2VnN',
    pythPda: '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE',
    createTx:
      '25GThvwEnagrGxZ72NEVTCPMt293PHnL7erbUg3Xvh8gpwunpfEo17Z2bNfDzXnVZ52mxVgE8x2mvGEnDBXehV2D',
    settlementTx: null,
    settlementPriceUsd: null,
    settlementSlot: null,
    settlementCu: null,
    pythPostedSlot: null,
  },
  {
    marketId: 1,
    symbol: 'BTC-60K-DEC15',
    shortLabel: 'BTC $60k',
    asset: 'BTC',
    question: 'Will BTC trade at or above $60,000 on Pyth on Dec 15, 2026 at 21:00 UTC?',
    strikeUsd: 60000,
    seedSpotUsd: 44419.015,
    latestSpotUsd: latestCandle('BTC'),
    expiryLabel: 'Dec 15, 2026',
    expiryTs: 1797368400,
    status: 'active',
    spotProb: 0.450628,
    ewmaProb: 0.44,
    l0Usdc: 10000,
    lActiveUsdc: 9640,
    shelteredUsdc: 284.1,
    longOiUsdc: 0,
    shortOiUsdc: 0,
    volume24hUsd: 120,
    daysToExpiry: 9.3,
    marketPda: '7XfsMxoNL68kf7jjfyUciBJ9RKoHhhgoRGrUavsCa9CV',
    pythPda: '4cSM2e6rvbGQUFiJbqytoVMi5GgghSMr8LwVrT9VPSPo',
    createTx:
      '4jLYYTSMMSqVHLdZApHMPpnxrWgELqBUQ27X2cs7wNVc78mahZz4xS5C1DVcqMUMutxDeez8jwpXt6tGHKkm719k',
    settlementTx: null,
    settlementPriceUsd: null,
    settlementSlot: null,
    settlementCu: null,
    pythPostedSlot: null,
  },
  {
    marketId: 2,
    symbol: 'ETH-2000-DEC15',
    shortLabel: 'ETH $2k',
    asset: 'ETH',
    question: 'Will ETH trade at or above $2,000 on Pyth on Dec 15, 2026 at 21:00 UTC?',
    strikeUsd: 2000,
    seedSpotUsd: 1391.105,
    latestSpotUsd: latestCandle('ETH'),
    expiryLabel: 'Dec 15, 2026',
    expiryTs: 1797368400,
    status: 'active',
    spotProb: 0.460429,
    ewmaProb: 0.45,
    l0Usdc: 10000,
    lActiveUsdc: 9640,
    shelteredUsdc: 286.2,
    longOiUsdc: 0,
    shortOiUsdc: 0,
    volume24hUsd: 120,
    daysToExpiry: 9.3,
    marketPda: 'EVdL9wzi7K3cx5u3mVteWBJVG3CwhmjkMuk1YdWvRcgF',
    pythPda: '42amVS4KgzR9rA28tkVYqVXjq9Qa8dcZQMbH5EYFX6XC',
    createTx:
      '5PMp3VP4L11kjznRd35v36ZyH3tY4BkXUicoHD6KC4YoY3pAXtdhdz3shhEDt5JSpv7NCnWT2fJEEqpp3Pd5EcNK',
    settlementTx: null,
    settlementPriceUsd: null,
    settlementSlot: null,
    settlementCu: null,
    pythPostedSlot: null,
  },
  {
    marketId: 3,
    symbol: 'SOL-LIVE-PYTH',
    shortLabel: 'SOL Pyth YES',
    asset: 'SOL',
    question: 'Live Pyth Settlement Proof: Will SOL trade at or above $51.00 at expiry?',
    strikeUsd: 51,
    seedSpotUsd: 56.89,
    latestSpotUsd: 56.920352,
    expiryLabel: 'Settled YES',
    expiryTs: 1796464075,
    status: 'settled_yes',
    spotProb: 1.0,
    ewmaProb: 1.0,
    l0Usdc: 2500,
    lActiveUsdc: 0,
    shelteredUsdc: 0,
    longOiUsdc: 0,
    shortOiUsdc: 0,
    volume24hUsd: 25,
    daysToExpiry: 0,
    marketPda: 'AwJc9F5JwLKpzhbiokBWfBMwtam7Xuf1NjX18CScgBKc',
    pythPda: '7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE',
    createTx:
      '4rhNURCcDgvBpr6E9iWWrkxDNLEmwdnCG8dWpsxHYPvv5K9yZfLZ1zgYhL4N5nJE7eaqrjGSCzUn5vXM3ougXico',
    settlementTx:
      '3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ',
    settlementPriceUsd: 56.920352,
    settlementSlot: 529705885,
    settlementCu: 27156,
    pythPostedSlot: 529705880,
  },
];

export const VERIFIED_EVENTS: readonly VerifiedEvent[] = rawHistory.events.map((ev) => ({
  signature: ev.signature,
  slot: ev.slot,
  ts: ev.ts,
  marketId: ev.marketId,
  kind: ev.kind as VerifiedEvent['kind'],
  sideLabel: sanitizePublicCopy(ev.sideLabel),
  notionalUsd: ev.notionalUsd,
  spotProb: ev.spotProb,
  ewmaProb: ev.ewmaProb,
  feeOrPnlUsd: ev.feeOrPnlUsd,
  trader: 'trader' in ev ? ev.trader : undefined,
  pythSlot: 'pythSlot' in ev ? ev.pythSlot : undefined,
}));

function classifyReceipt(label: string): VerifiedReceipt['category'] {
  const low = label.toLowerCase();
  if (low.includes('pyth settlement') || low.includes('claim settled')) return 'settlement';
  if (low.includes('swap') || low.includes('perp') || low.includes('complete set') || low.includes('harvest')) {
    return 'trade';
  }
  if (low.includes('crank')) return 'keeper';
  return 'setup';
}

export const VERIFIED_RECEIPTS: readonly VerifiedReceipt[] = rawHistory.receipts.map((r) => {
  const { action, market } = splitReceiptLabel(r.label);
  return {
    id: r.id,
    timestampMs: r.timestampMs,
    slot: r.slot,
    computeUnits: r.computeUnits,
    action,
    marketLabel: market,
    detail: cleanReceiptDetail(r.detail),
    category: classifyReceipt(r.label),
    status: 'confirmed',
    signature: r.signature,
    explorerUrl: explorerTxUrl(r.signature),
  };
});

export const CU_BENCHMARKS: readonly ComputeUnitBenchmark[] = [
  { instruction: 'First-Time Buy YES', shortName: 'Buy Init', sbfCu: 57034, devnetCu: 52537, category: 'spot' },
  { instruction: 'Buy YES (Toxic Pass)', shortName: 'Buy Toxic', sbfCu: 52558, devnetCu: 52537, category: 'spot' },
  { instruction: 'Create Market', shortName: 'Create Mkt', sbfCu: 44628, devnetCu: 48592, category: 'lifecycle' },
  { instruction: 'Buy YES (Equilibrium)', shortName: 'Buy Eq', sbfCu: 38130, devnetCu: 38319, category: 'spot' },
  { instruction: 'Pyth Resolve Market', shortName: 'Pyth Resolve', sbfCu: 27007, devnetCu: 27156, category: 'settlement' },
  { instruction: 'Open 5x Perp', shortName: 'Open Perp', sbfCu: 22710, devnetCu: 19709, category: 'perp' },
  { instruction: 'Sell YES (Closed Form)', shortName: 'Sell YES', sbfCu: 19802, devnetCu: 21201, category: 'spot' },
  { instruction: 'Partial Liquidation', shortName: 'Partial Liq', sbfCu: 19585, devnetCu: null, category: 'perp' },
  { instruction: 'Close Perp', shortName: 'Close Perp', sbfCu: 14860, devnetCu: null, category: 'perp' },
  { instruction: 'Claim Settled Payout', shortName: 'Claim Payout', sbfCu: 12735, devnetCu: 9318, category: 'settlement' },
  { instruction: 'Harvest Sheltered USDC', shortName: 'Harvest LP', sbfCu: 9827, devnetCu: 9826, category: 'lifecycle' },
  { instruction: 'Oracle & Funding Crank', shortName: 'Oracle Crank', sbfCu: 9098, devnetCu: 9110, category: 'lifecycle' },
];

export const ACCOUNT_LAYOUT = [
  { name: 'Protocol Config', bytes: 105, role: 'Global vaults, fee bounds, ADL guard' },
  { name: 'User Account', bytes: 81, role: 'Internal Devnet test-USDC balance' },
  { name: 'Market State', bytes: 475, role: 'Gaussian reserves, EWMA mark, OI' },
  { name: 'Spot Position', bytes: 105, role: 'YES/NO shares, LP claim accumulator' },
  { name: 'Perp Position', bytes: 139, role: 'Isolated margin, funding checkpoint' },
] as const;

export const BLINK_CHECKS: readonly BlinkCheckRow[] = [
  {
    method: 'GET',
    endpoint: '/actions.json',
    status: '200 OK',
    payloadNote: 'Actions v2.2.1 headers, Devnet chain ID, 3 routing rules',
  },
  {
    method: 'POST',
    endpoint: '/api/actions/trade?market=0&mode=spot&outcome=yes&usd=100',
    status: '200 OK',
    payloadNote: '369 B unsigned 1-signature atomic onboarding transaction',
  },
  {
    method: 'POST',
    endpoint: '/api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=200',
    status: '200 OK',
    payloadNote: '357 B unsigned 5x perpetual order transaction',
  },
  {
    method: 'GET',
    endpoint: '/api/actions/trade?market=3&mode=spot&outcome=yes&usd=50',
    status: '200 OK',
    payloadNote: 'Disabled state returned automatically for settled market',
  },
  {
    method: 'POST',
    endpoint: '/api/actions/trade (>16 KB payload)',
    status: '413 Guard',
    payloadNote: 'Strict 16 KB request ceiling blocks oversized payloads',
  },
];

export const SAMPLE_BLINK_RESPONSE = {
  type: 'action',
  title: 'PulsePM — SOL-80-DEC15',
  description:
    'Dynamic Gaussian pool (spot 46.5%, damped oracle 46.1%). Returns one compact unsigned Devnet transaction.',
  label: 'Buy $100 YES',
  links: {
    actions: [
      {
        label: 'Spot YES $100 (369 B atomic)',
        href: '/api/actions/trade?market=0&mode=spot&outcome=yes&usd=100',
      },
      {
        label: '5x Perp Long $200 (357 B)',
        href: '/api/actions/trade?market=0&mode=perp&dir=long&lev=5&usd=200',
      },
      {
        label: '5x Perp Short $200 (5 bps rebate)',
        href: '/api/actions/trade?market=0&mode=perp&dir=short&lev=5&usd=200',
      },
    ],
  },
  headers: {
    'X-Action-Version': '2.2.1',
    'X-Blockchain-Ids': 'solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1',
  },
};
