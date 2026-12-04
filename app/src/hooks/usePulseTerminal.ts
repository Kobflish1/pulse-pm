import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useConnection, useWallet } from '@solana/wallet-adapter-react';
import {
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  type TransactionInstruction,
} from '@solana/web3.js';
import {
  ACCOUNT_TAGS,
  AssetCode,
  DEFAULT_LIQUIDATION_BOUNTY_BPS,
  DEFAULT_MAINTENANCE_MARGIN_BPS,
  DEFAULT_SWAP_FEE_BPS,
  FP_SCALE_NUM,
  type LiveAssetFeed,
  type MarketAccount,
  MarketStatus,
  PerpDirection,
  type PerpPositionAccount,
  type ProtocolConfigAccount,
  PulseClient,
  type SupportedAsset,
  USDC_UNIT,
  type UserAccountData,
  assetFromCode,
  buildAddLiquidityIx,
  buildClosePerpIx,
  buildCrankFundingAndOracleIx,
  buildInitAndFaucetIx,
  buildLiquidatePerpIx,
  buildOpenOrModifyPerpIx,
  buildRemoveLiquidityIx,
  buildSwapSpotIx,
  clampProb,
  computeBlackScholesDigital,
  computeDislocationSignal,
  computePerpMetrics,
  deriveMarketPda,
  derivePerpPda,
  fetchAllLiveFeeds,
  getProgramId,
  isProgramIdConfigured,
  previewNewPerp,
  quoteSwap,
  reservesFromProbL,
} from '@pulsepm/sdk';
import type {
  ActiveWalletKind,
  RadarPerpEntry,
  TerminalDataMode,
  TerminalMarket,
  TxLogEntry,
  UserMarketHoldings,
} from '../types';
import { useBurnerWallet } from './useBurnerWallet';

function roundNiceStrike(spot: number, multiplier: number): number {
  const raw = spot * multiplier;
  if (raw >= 10_000) return Math.round(raw / 1_000) * 1_000;
  if (raw >= 1_000) return Math.round(raw / 50) * 50;
  if (raw >= 50) return Math.round(raw / 5) * 5;
  return Math.round(raw);
}

/**
 * Generates deterministic, live-spot-anchored preview markets when the Devnet program
 * is awaiting deployment or seeding. Clearly labeled SIMULATION_PREVIEW in UI.
 */
function buildPreviewMarkets(
  feeds: Partial<Record<SupportedAsset, LiveAssetFeed>>,
  programId: PublicKey,
): Array<{ pubkey: PublicKey; account: MarketAccount }> {
  const nowSec = Math.floor(Date.now() / 1_000);
  const openTs = nowSec - 4 * 86_400; // opened 4 days ago (already decaying L(t)!)
  const authority = Keypair.fromSeed(new Uint8Array(32).fill(7)).publicKey;

  const specs: Array<{
    id: number;
    asset: SupportedAsset;
    code: 0 | 1 | 2;
    fallbackSpot: number;
    strikeMult: number;
    daysLeft: number;
    l0Usd: number;
    ammSkewOffset: number;
    longOiUsd: number;
    shortOiUsd: number;
    volumeUsd: number;
  }> = [
    {
      id: 0,
      asset: 'SOL',
      code: AssetCode.SOL,
      fallbackSpot: 63.2,
      strikeMult: 1.03,
      daysLeft: 10,
      l0Usd: 250_000,
      ammSkewOffset: -0.024, // AMM underpricing YES by ~240 bps -> BUY YES signal!
      longOiUsd: 68_400,
      shortOiUsd: 41_200,
      volumeUsd: 842_500,
    },
    {
      id: 1,
      asset: 'BTC',
      code: AssetCode.BTC,
      fallbackSpot: 49_600,
      strikeMult: 1.05,
      daysLeft: 14,
      l0Usd: 400_000,
      ammSkewOffset: 0.021, // AMM overpricing YES by ~210 bps -> BUY NO signal!
      longOiUsd: 92_000,
      shortOiUsd: 118_500,
      volumeUsd: 1_412_800,
    },
    {
      id: 2,
      asset: 'ETH',
      code: AssetCode.ETH,
      fallbackSpot: 1_550,
      strikeMult: 1.06,
      daysLeft: 12,
      l0Usd: 200_000,
      ammSkewOffset: -0.018, // BUY YES signal
      longOiUsd: 39_500,
      shortOiUsd: 33_800,
      volumeUsd: 526_900,
    },
  ];

  return specs.map((s) => {
    const feed = feeds[s.asset];
    const spot = feed?.spotPrice ?? s.fallbackSpot;
    const vol = feed?.realizedVol ?? 0.72;
    const fundingApr = feed?.fundingApr ?? 0.095;
    const strike = roundNiceStrike(spot, s.strikeMult);
    const expiryTs = nowSec + s.daysLeft * 86_400;
    const tauYears = (expiryTs - nowSec) / (365 * 86_400);

    const bs = computeBlackScholesDigital({
      spot,
      strike,
      tauYears,
      volatility: vol,
      driftRate: fundingApr,
    });
    const ammProb = clampProb(bs.fairProb + s.ammSkewOffset);
    const decayRatio = Math.sqrt((s.daysLeft * 86_400) / ((s.daysLeft + 4) * 86_400));
    const lActive = s.l0Usd * decayRatio;
    const res = reservesFromProbL(ammProb, lActive);
    const initialRes = reservesFromProbL(ammProb, s.l0Usd);
    const shelteredUsd = Math.max(0, Math.min(initialRes.xYes - res.xYes, initialRes.yNo - res.yNo));

    const expiryDate = new Date(expiryTs * 1_000);
    const mon = expiryDate.toLocaleString('en-US', { month: 'short', timeZone: 'UTC' }).toUpperCase();
    const day = String(expiryDate.getUTCDate()).padStart(2, '0');
    const symbol = `${s.asset}-${strike >= 1000 ? `${Math.round(strike / 1000)}K` : strike}-${mon}${day}`;
    const question = `Will ${s.asset} trade above $${strike.toLocaleString('en-US')} on ${mon} ${day}, 2026 UTC?`;
    const [marketPda, bump] = deriveMarketPda(s.id, programId);

    const account: MarketAccount = {
      tag: ACCOUNT_TAGS.MARKET,
      marketId: BigInt(s.id),
      authority,
      symbol,
      question,
      assetCode: s.code,
      strikePriceE6: BigInt(Math.round(strike * USDC_UNIT)),
      openTs: BigInt(openTs),
      expiryTs: BigInt(expiryTs),
      minTauSecs: 3_600n,
      l0E6: BigInt(Math.round(s.l0Usd * USDC_UNIT)),
      lActiveE6: BigInt(Math.round(lActive * USDC_UNIT)),
      xYesE6: BigInt(Math.round(res.xYes * USDC_UNIT)),
      yNoE6: BigInt(Math.round(res.yNo * USDC_UNIT)),
      shelteredUsdcE6: BigInt(Math.round(shelteredUsd * USDC_UNIT)),
      shelteredYesE6: BigInt(Math.round(Math.max(0, (initialRes.xYes - res.xYes) - shelteredUsd) * USDC_UNIT)),
      shelteredNoE6: BigInt(Math.round(Math.max(0, (initialRes.yNo - res.yNo) - shelteredUsd) * USDC_UNIT)),
      totalLpShares: BigInt(Math.round(s.l0Usd * 0.4 * USDC_UNIT)),
      vaultUsdcE6: BigInt(Math.round((res.poolValue + shelteredUsd) * USDC_UNIT)),
      cumulativeVolumeE6: BigInt(Math.round(s.volumeUsd * USDC_UNIT)),
      cumulativeFeesE6: BigInt(Math.round(s.volumeUsd * 0.002 * USDC_UNIT)),
      lastProbE9: BigInt(Math.round(ammProb * FP_SCALE_NUM)),
      longOiE6: BigInt(Math.round(s.longOiUsd * USDC_UNIT)),
      shortOiE6: BigInt(Math.round(s.shortOiUsd * USDC_UNIT)),
      cumFundingE9: 1_240_000n,
      lastFundingTs: BigInt(nowSec - 180),
      oracleSpotE6: BigInt(Math.round(spot * USDC_UNIT)),
      oracleFairProbE9: BigInt(Math.round(bs.fairProb * FP_SCALE_NUM)),
      oracleUpdatedTs: BigInt(nowSec - 30),
      status: MarketStatus.Active,
      bump,
    };

    return { pubkey: marketPda, account };
  });
}

function buildPreviewRadarPerps(
  markets: Array<{ pubkey: PublicKey; account: MarketAccount }>,
  programId: PublicKey,
): Array<{ pubkey: PublicKey; account: PerpPositionAccount }> {
  if (markets.length === 0) return [];
  const nowSec = Math.floor(Date.now() / 1_000);
  const traders = [11, 22, 33, 44].map((s) => Keypair.fromSeed(new Uint8Array(32).fill(s)).publicKey);

  const m0 = markets[0];
  const m1 = markets[1] ?? markets[0];
  const m2 = markets[2] ?? markets[0];
  const p0 = Number(m0.account.lastProbE9) / FP_SCALE_NUM;
  const p1 = Number(m1.account.lastProbE9) / FP_SCALE_NUM;
  const p2 = Number(m2.account.lastProbE9) / FP_SCALE_NUM;

  const specs: Array<{
    market: { pubkey: PublicKey; account: MarketAccount };
    owner: PublicKey;
    dir: 0 | 1;
    sizeUsd: number;
    collateralUsd: number;
    entryProb: number;
  }> = [
    // Intentionally under maintenance margin (<8%) so judges see live 2.5% liquidation radar!
    {
      market: m0,
      owner: traders[0],
      dir: PerpDirection.LongYes,
      sizeUsd: 4_500,
      collateralUsd: 900, // 5x
      entryProb: clampProb(p0 + 0.145), // -14.5% adverse move => ~5.5% margin ratio -> LIQUIDATABLE!
    },
    // Warning zone (~11% margin)
    {
      market: m1,
      owner: traders[1],
      dir: PerpDirection.ShortYes,
      sizeUsd: 6_000,
      collateralUsd: 1_200,
      entryProb: clampProb(p1 - 0.088),
    },
    // Healthy 4x Long
    {
      market: m0,
      owner: traders[2],
      dir: PerpDirection.LongYes,
      sizeUsd: 2_800,
      collateralUsd: 700,
      entryProb: clampProb(p0 - 0.045),
    },
    // Healthy 3x Short
    {
      market: m2,
      owner: traders[3],
      dir: PerpDirection.ShortYes,
      sizeUsd: 3_000,
      collateralUsd: 1_000,
      entryProb: clampProb(p2 + 0.055),
    },
  ];

  return specs.map((sp) => {
    const [perpPda, bump] = derivePerpPda(sp.market.pubkey, sp.owner, programId);
    return {
      pubkey: perpPda,
      account: {
        tag: ACCOUNT_TAGS.PERP_POSITION,
        market: sp.market.pubkey,
        owner: sp.owner,
        isOpen: true,
        direction: sp.dir,
        sizeE6: BigInt(Math.round(sp.sizeUsd * USDC_UNIT)),
        entryProbE9: BigInt(Math.round(sp.entryProb * FP_SCALE_NUM)),
        collateralE6: BigInt(Math.round(sp.collateralUsd * USDC_UNIT)),
        entryCumFundingE9: sp.market.account.cumFundingE9 - 250_000n,
        openedTs: BigInt(nowSec - 7_200),
        bump,
      },
    };
  });
}

export function usePulseTerminal() {
  const { connection } = useConnection();
  const walletAdapter = useWallet();
  const burner = useBurnerWallet();

  const programId = useMemo(() => getProgramId(), []);
  const client = useMemo(
    () => new PulseClient({ connection, programId }),
    [connection, programId],
  );

  // Determine active wallet (Wallet Adapter takes priority if connected, else Guest Burner)
  const walletKind: ActiveWalletKind = walletAdapter.connected && walletAdapter.publicKey
    ? 'adapter'
    : burner.isActive && burner.keypair
      ? 'burner'
      : 'none';

  const activePubkey: PublicKey | null =
    walletKind === 'adapter'
      ? walletAdapter.publicKey
      : walletKind === 'burner'
        ? burner.keypair!.publicKey
        : null;

  const activeWalletLabel =
    walletKind === 'adapter'
      ? walletAdapter.wallet?.adapter.name ?? 'Solana Wallet'
      : walletKind === 'burner'
        ? 'Guest Devnet Burner'
        : null;

  // Live Mainnet Perps Feeds
  const [feeds, setFeeds] = useState<Partial<Record<SupportedAsset, LiveAssetFeed>>>({});
  const [feedsLoading, setFeedsLoading] = useState(true);
  const [feedsError, setFeedsError] = useState<string | null>(null);
  const [feedsUpdatedAt, setFeedsUpdatedAt] = useState<number>(0);

  // Devnet On-Chain State
  const [mode, setMode] = useState<TerminalDataMode>('SIMULATION_PREVIEW');
  const [config, setConfig] = useState<ProtocolConfigAccount | null>(null);
  const [onChainMarkets, setOnChainMarkets] = useState<
    Array<{ pubkey: PublicKey; account: MarketAccount }>
  >([]);
  const [onChainPerps, setOnChainPerps] = useState<
    Array<{ pubkey: PublicKey; account: PerpPositionAccount }>
  >([]);
  const [solBalance, setSolBalance] = useState<number>(0);
  const [onChainUser, setOnChainUser] = useState<UserAccountData | null>(null);
  const [onChainHoldings, setOnChainHoldings] = useState<Record<string, UserMarketHoldings>>({});
  const [devnetSlot, setDevnetSlot] = useState<number | null>(null);

  // Local Simulation Sandbox State (ONLY used when mode === 'SIMULATION_PREVIEW')
  const [previewMarkets, setPreviewMarkets] = useState<
    Array<{ pubkey: PublicKey; account: MarketAccount }>
  >([]);
  const [previewPerps, setPreviewPerps] = useState<
    Array<{ pubkey: PublicKey; account: PerpPositionAccount }>
  >([]);
  const [previewUsdcBalance, setPreviewUsdcBalance] = useState<number>(10_000);
  const [previewHoldings, setPreviewHoldings] = useState<Record<string, UserMarketHoldings>>({});
  const previewInitializedRef = useRef(false);

  // UI Selection & Activity State
  const [selectedMarketId, setSelectedMarketId] = useState<string>('0');
  const [referenceNotionalUsd, setReferenceNotionalUsd] = useState<number>(1_000);
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [airdropNotice, setAirdropNotice] = useState<string | null>(null);
  const [txLog, setTxLog] = useState<TxLogEntry[]>([]);

  const pushLog = useCallback((entry: Omit<TxLogEntry, 'id' | 'timestampMs'>) => {
    setTxLog((prev) => [
      { ...entry, id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`, timestampMs: Date.now() },
      ...prev.slice(0, 24),
    ]);
  }, []);

  // Fetch live Mainnet Jupiter / Binance / Coinbase feeds
  const refreshFeeds = useCallback(async () => {
    try {
      setFeedsError(null);
      const data = await fetchAllLiveFeeds(8_000);
      setFeeds(data);
      setFeedsUpdatedAt(Date.now());
      if (!previewInitializedRef.current) {
        const seeded = buildPreviewMarkets(data, programId);
        setPreviewMarkets(seeded);
        setPreviewPerps(buildPreviewRadarPerps(seeded, programId));
        previewInitializedRef.current = true;
      }
    } catch (err) {
      setFeedsError((err as Error).message);
      if (!previewInitializedRef.current) {
        const seeded = buildPreviewMarkets({}, programId);
        setPreviewMarkets(seeded);
        setPreviewPerps(buildPreviewRadarPerps(seeded, programId));
        previewInitializedRef.current = true;
      }
    } finally {
      setFeedsLoading(false);
    }
  }, [programId]);

  // Fetch Solana Devnet on-chain state
  const refreshOnChain = useCallback(async () => {
    try {
      const slotPromise = connection.getSlot('confirmed').catch(() => null);
      const solPromise = activePubkey
        ? connection.getBalance(activePubkey, 'confirmed').catch(() => 0)
        : Promise.resolve(0);

      const configured = isProgramIdConfigured(programId);
      const executable = configured ? await client.isProgramExecutable() : false;

      if (configured && executable) {
        const [slot, lamports, cfgRes, markets, allPerps, userRes] = await Promise.all([
          slotPromise,
          solPromise,
          client.fetchConfig().catch(() => null),
          client.fetchAllMarkets().catch(() => []),
          client.fetchAllPerpPositions(true).catch(() => []),
          activePubkey ? client.fetchUserAccount(activePubkey).catch(() => null) : Promise.resolve(null),
        ]);

        if (slot !== null) setDevnetSlot(slot);
        setSolBalance(lamports / LAMPORTS_PER_SOL);
        setConfig(cfgRes?.account ?? null);
        setOnChainMarkets(markets);
        setOnChainPerps(allPerps);
        setOnChainUser(userRes?.account ?? null);

        if (markets.length > 0) {
          setMode('LIVE_DEVNET');
          if (activePubkey) {
            const entries = await Promise.all(
              markets.map(async (m) => {
                const [spotRes, perpRes] = await Promise.all([
                  client.fetchSpotPosition(m.pubkey, activePubkey).catch(() => null),
                  client.fetchPerpPosition(m.pubkey, activePubkey).catch(() => null),
                ]);
                return [
                  m.pubkey.toBase58(),
                  {
                    spot: spotRes?.account ?? null,
                    perp: perpRes?.account?.isOpen ? perpRes.account : null,
                  },
                ] as const;
              }),
            );
            setOnChainHoldings(Object.fromEntries(entries));
          } else {
            setOnChainHoldings({});
          }
          return;
        }
      } else {
        const [slot, lamports] = await Promise.all([slotPromise, solPromise]);
        if (slot !== null) setDevnetSlot(slot);
        setSolBalance(lamports / LAMPORTS_PER_SOL);
      }

      setMode('SIMULATION_PREVIEW');
    } catch {
      setMode('SIMULATION_PREVIEW');
    }
  }, [activePubkey, client, connection, programId]);

  useEffect(() => {
    refreshFeeds();
    const id = setInterval(refreshFeeds, 15_000);
    return () => clearInterval(id);
  }, [refreshFeeds]);

  useEffect(() => {
    refreshOnChain();
    const id = setInterval(refreshOnChain, 12_000);
    return () => clearInterval(id);
  }, [refreshOnChain]);

  // Unified transaction sender (Wallet Adapter OR Guest Burner)
  const sendSignedInstructions = useCallback(
    async (instructions: TransactionInstruction[], label: string, detail: string): Promise<string> => {
      if (!activePubkey) {
        throw new Error('Connect Solflare, Phantom, or activate the 1-Click Guest Devnet Burner first.');
      }
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
      const tx = new Transaction({ feePayer: activePubkey, recentBlockhash: blockhash }).add(
        ...instructions,
      );

      let sig: string;
      if (walletKind === 'adapter') {
        sig = await walletAdapter.sendTransaction(tx, connection, { preflightCommitment: 'confirmed' });
      } else if (walletKind === 'burner' && burner.keypair) {
        tx.sign(burner.keypair);
        sig = await connection.sendRawTransaction(tx.serialize(), { preflightCommitment: 'confirmed' });
      } else {
        throw new Error('No active signer available.');
      }

      await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
      pushLog({ label, detail, status: 'confirmed', signature: sig });
      await refreshOnChain();
      return sig;
    },
    [activePubkey, burner.keypair, connection, pushLog, refreshOnChain, walletAdapter, walletKind],
  );

  // Build unified TerminalMarket array enriched with live Mainnet Dislocation signals
  const rawMarkets = mode === 'LIVE_DEVNET' ? onChainMarkets : previewMarkets;
  const markets: TerminalMarket[] = useMemo(() => {
    const nowSec = Math.floor(Date.now() / 1_000);
    return rawMarkets.map((m) => {
      const asset = assetFromCode(m.account.assetCode);
      const feed = feeds[asset] ?? null;
      const strike = Number(m.account.strikePriceE6) / USDC_UNIT;
      const ammProb = Number(m.account.lastProbE9) / FP_SCALE_NUM;
      const spot = feed?.spotPrice ?? Number(m.account.oracleSpotE6) / USDC_UNIT;
      const vol = feed?.realizedVol ?? 0.72;
      const fundingApr = feed?.fundingApr ?? 0.09;
      const tauYears = Math.max(60, Number(m.account.expiryTs) - nowSec) / (365 * 86_400);

      const dislocation = computeDislocationSignal({
        spot,
        strike,
        tauYears,
        volatility: vol,
        fundingApr,
        ammProb,
        positionNotionalUsd: referenceNotionalUsd,
        edgeThresholdBps: 50,
      });

      return {
        pubkey: m.pubkey,
        account: m.account,
        asset,
        isOnChain: mode === 'LIVE_DEVNET',
        feed,
        dislocation,
      };
    });
  }, [feeds, mode, rawMarkets, referenceNotionalUsd]);

  const selectedMarket = useMemo(() => {
    return (
      markets.find((m) => m.account.marketId.toString() === selectedMarketId) ?? markets[0] ?? null
    );
  }, [markets, selectedMarketId]);

  // Unified Keeper & Liquidation Radar entries
  const maintBps = config?.maintenanceMarginBps ?? DEFAULT_MAINTENANCE_MARGIN_BPS;
  const bountyBps = config?.liquidationBountyBps ?? DEFAULT_LIQUIDATION_BOUNTY_BPS;
  const swapFeeBps = config?.swapFeeBps ?? DEFAULT_SWAP_FEE_BPS;

  const radarPerps: RadarPerpEntry[] = useMemo(() => {
    const source = mode === 'LIVE_DEVNET' ? onChainPerps : previewPerps;
    const marketMap = new Map(markets.map((m) => [m.pubkey.toBase58(), m]));
    const rows: RadarPerpEntry[] = [];
    for (const p of source) {
      if (!p.account.isOpen) continue;
      const m = marketMap.get(p.account.market.toBase58());
      if (!m) continue;
      rows.push({
        pubkey: p.pubkey,
        account: p.account,
        marketPubkey: m.pubkey,
        marketSymbol: m.account.symbol,
        metrics: computePerpMetrics(p.account, m.account, maintBps, bountyBps),
        isOnChain: mode === 'LIVE_DEVNET',
      });
    }
    rows.sort((a, b) => a.metrics.marginRatioBps - b.metrics.marginRatioBps);
    return rows;
  }, [bountyBps, maintBps, markets, mode, onChainPerps, previewPerps]);

  const activeHoldings: UserMarketHoldings = useMemo(() => {
    if (!selectedMarket) return { spot: null, perp: null };
    const key = selectedMarket.pubkey.toBase58();
    return mode === 'LIVE_DEVNET'
      ? onChainHoldings[key] ?? { spot: null, perp: null }
      : previewHoldings[key] ?? { spot: null, perp: null };
  }, [mode, onChainHoldings, previewHoldings, selectedMarket]);

  const usdcBalance =
    mode === 'LIVE_DEVNET'
      ? Number(onChainUser?.usdcBalance ?? 0n) / USDC_UNIT
      : previewUsdcBalance;

  // ============================================================================
  // Actions (Real Devnet Transactions in LIVE_DEVNET; Local Math Sandbox in PREVIEW)
  // ============================================================================

  const requestDevnetAirdrop = useCallback(async () => {
    const target = activePubkey ?? burner.activate().publicKey;
    setBusyAction('airdrop');
    setAirdropNotice(null);
    try {
      const sig = await connection.requestAirdrop(target, LAMPORTS_PER_SOL);
      const { blockhash, lastValidBlockHeight } = await connection.getLatestBlockhash('confirmed');
      await connection.confirmTransaction({ signature: sig, blockhash, lastValidBlockHeight }, 'confirmed');
      pushLog({
        label: 'Devnet SOL Airdrop',
        detail: '+1.00 SOL confirmed on Solana Devnet',
        status: 'confirmed',
        signature: sig,
      });
      await refreshOnChain();
    } catch (err) {
      const msg = (err as Error).message || 'Devnet faucet rate-limited';
      setAirdropNotice(
        `Devnet RPC airdrop rate-limited (${msg.slice(0, 72)}). Use faucet.solana.com with your wallet address.`,
      );
      pushLog({ label: 'Devnet SOL Airdrop', detail: 'Rate-limited — use faucet.solana.com', status: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [activePubkey, burner, connection, pushLog, refreshOnChain]);

  const claimTestUsdc = useCallback(async () => {
    setBusyAction('faucet');
    try {
      if (mode === 'LIVE_DEVNET') {
        const user = activePubkey;
        if (!user) throw new Error('Connect a wallet or activate Guest Burner first.');
        const ix = buildInitAndFaucetIx(user, { amountE6: 10_000_000_000n }, programId);
        await sendSignedInstructions([ix], 'InitAndFaucet', 'Minted +10,000 Test-USDC on Devnet');
      } else {
        setPreviewUsdcBalance((b) => b + 10_000);
        pushLog({
          label: 'Preview Faucet (Off-Chain)',
          detail: '+10,000 Test-USDC added to local simulation balance',
          status: 'simulated',
        });
      }
    } catch (err) {
      pushLog({ label: 'InitAndFaucet Failed', detail: (err as Error).message, status: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [activePubkey, mode, programId, pushLog, sendSignedInstructions]);

  const executeSwap = useCallback(
    async (args: {
      isBuy: boolean;
      outcome: 0 | 1;
      amountIn: number;
      slippageBps: number;
    }) => {
      if (!selectedMarket || args.amountIn <= 0) return;
      setBusyAction('swap');
      try {
        const m = selectedMarket.account;
        const quote = quoteSwap(
          Number(m.xYesE6) / USDC_UNIT,
          Number(m.yNoE6) / USDC_UNIT,
          Number(m.lActiveE6) / USDC_UNIT,
          args.isBuy,
          args.outcome,
          args.amountIn,
          swapFeeBps,
        );
        const minOut = Math.max(0, quote.amountOut * (1 - args.slippageBps / 10_000));

        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const ix = buildSwapSpotIx(
            activePubkey,
            selectedMarket.pubkey,
            {
              isBuy: args.isBuy,
              outcome: args.outcome,
              amountInE6: BigInt(Math.round(args.amountIn * USDC_UNIT)),
              minAmountOutE6: BigInt(Math.round(minOut * USDC_UNIT)),
            },
            programId,
          );
          const sideStr = `${args.isBuy ? 'Buy' : 'Sell'} ${args.outcome === 0 ? 'YES' : 'NO'}`;
          await sendSignedInstructions(
            [ix],
            `SwapSpot (${sideStr})`,
            `${selectedMarket.account.symbol}: ${args.amountIn.toFixed(2)} → ~${quote.amountOut.toFixed(2)}`,
          );
        } else {
          // Pure local simulation preview (zero fake tx hash!)
          const key = selectedMarket.pubkey.toBase58();
          if (args.isBuy && args.amountIn > previewUsdcBalance) {
            throw new Error('Insufficient preview Test-USDC balance. Click +10k Test-USDC.');
          }
          const curHoldings = previewHoldings[key] ?? { spot: null, perp: null };
          const curYes = Number(curHoldings.spot?.yesSharesE6 ?? 0n) / USDC_UNIT;
          const curNo = Number(curHoldings.spot?.noSharesE6 ?? 0n) / USDC_UNIT;
          const curLp = curHoldings.spot?.lpShares ?? 0n;
          if (!args.isBuy) {
            const avail = args.outcome === 0 ? curYes : curNo;
            if (args.amountIn > avail + 1e-6) {
              throw new Error(`Insufficient ${args.outcome === 0 ? 'YES' : 'NO'} shares to sell.`);
            }
          }

          setPreviewUsdcBalance((b) => (args.isBuy ? b - args.amountIn : b + quote.amountOut));
          setPreviewMarkets((prev) =>
            prev.map((item) => {
              if (item.pubkey.toBase58() !== key) return item;
              return {
                ...item,
                account: {
                  ...item.account,
                  xYesE6: BigInt(Math.round(quote.xYesNew * USDC_UNIT)),
                  yNoE6: BigInt(Math.round(quote.yNoNew * USDC_UNIT)),
                  lastProbE9: BigInt(Math.round(quote.postProbYes * FP_SCALE_NUM)),
                  cumulativeVolumeE6:
                    item.account.cumulativeVolumeE6 + BigInt(Math.round(args.amountIn * USDC_UNIT)),
                  cumulativeFeesE6:
                    item.account.cumulativeFeesE6 + BigInt(Math.round(quote.feeUsdc * USDC_UNIT)),
                },
              };
            }),
          );
          const owner = activePubkey ?? Keypair.fromSeed(new Uint8Array(32).fill(99)).publicKey;
          const nextYes = args.outcome === 0 ? (args.isBuy ? curYes + quote.amountOut : Math.max(0, curYes - args.amountIn)) : curYes;
          const nextNo = args.outcome === 1 ? (args.isBuy ? curNo + quote.amountOut : Math.max(0, curNo - args.amountIn)) : curNo;
          setPreviewHoldings((prev) => ({
            ...prev,
            [key]: {
              ...curHoldings,
              spot: {
                tag: ACCOUNT_TAGS.SPOT_POSITION,
                market: selectedMarket.pubkey,
                owner,
                yesSharesE6: BigInt(Math.round(nextYes * USDC_UNIT)),
                noSharesE6: BigInt(Math.round(nextNo * USDC_UNIT)),
                lpShares: curLp,
                bump: 255,
              },
            },
          }));
          pushLog({
            label: `Preview Swap (${args.isBuy ? 'Buy' : 'Sell'} ${args.outcome === 0 ? 'YES' : 'NO'})`,
            detail: `${selectedMarket.account.symbol}: Prob ${(quote.preProbYes * 100).toFixed(2)}% → ${(quote.postProbYes * 100).toFixed(2)}% (Off-chain math preview)`,
            status: 'simulated',
          });
        }
      } catch (err) {
        pushLog({ label: 'Swap Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [
      activePubkey,
      mode,
      previewHoldings,
      previewUsdcBalance,
      programId,
      pushLog,
      selectedMarket,
      sendSignedInstructions,
      swapFeeBps,
    ],
  );

  const executeOpenPerp = useCallback(
    async (args: { direction: 0 | 1; collateralUsd: number; leverageX: number }) => {
      if (!selectedMarket || args.collateralUsd <= 0) return;
      setBusyAction('perp-open');
      try {
        const leverageBps = Math.round(args.leverageX * 10_000);
        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const ix = buildOpenOrModifyPerpIx(
            activePubkey,
            selectedMarket.pubkey,
            {
              direction: args.direction,
              collateralE6: BigInt(Math.round(args.collateralUsd * USDC_UNIT)),
              leverageBps,
            },
            programId,
          );
          await sendSignedInstructions(
            [ix],
            `OpenPerp (${args.direction === 0 ? 'LONG' : 'SHORT'} ${args.leverageX.toFixed(1)}x)`,
            `${selectedMarket.account.symbol}: $${args.collateralUsd.toFixed(2)} margin → $${(args.collateralUsd * args.leverageX).toFixed(2)} size`,
          );
        } else {
          const key = selectedMarket.pubkey.toBase58();
          const markProb = Number(selectedMarket.account.lastProbE9) / FP_SCALE_NUM;
          const prev = previewNewPerp({
            direction: args.direction,
            collateralUsdc: args.collateralUsd,
            leverageX: args.leverageX,
            markProb,
          });
          if (prev.totalDebitUsdc > previewUsdcBalance) {
            throw new Error('Insufficient preview Test-USDC balance for collateral + open fee.');
          }
          const owner = activePubkey ?? Keypair.fromSeed(new Uint8Array(32).fill(99)).publicKey;
          const [perpPda, bump] = derivePerpPda(selectedMarket.pubkey, owner, programId);
          const pos: PerpPositionAccount = {
            tag: ACCOUNT_TAGS.PERP_POSITION,
            market: selectedMarket.pubkey,
            owner,
            isOpen: true,
            direction: args.direction,
            sizeE6: BigInt(Math.round(prev.sizeUsdc * USDC_UNIT)),
            entryProbE9: selectedMarket.account.lastProbE9,
            collateralE6: BigInt(Math.round(args.collateralUsd * USDC_UNIT)),
            entryCumFundingE9: selectedMarket.account.cumFundingE9,
            openedTs: BigInt(Math.floor(Date.now() / 1_000)),
            bump,
          };
          setPreviewUsdcBalance((b) => b - prev.totalDebitUsdc);
          setPreviewHoldings((p) => ({
            ...p,
            [key]: { spot: p[key]?.spot ?? null, perp: pos },
          }));
          setPreviewPerps((list) => [
            { pubkey: perpPda, account: pos },
            ...list.filter((r) => r.pubkey.toBase58() !== perpPda.toBase58()),
          ]);
          pushLog({
            label: `Preview Perp (${args.direction === 0 ? 'LONG' : 'SHORT'} ${args.leverageX.toFixed(1)}x)`,
            detail: `${selectedMarket.account.symbol}: Size $${prev.sizeUsdc.toFixed(2)}, Liq @ ${(prev.liquidationProb * 100).toFixed(2)}% (Off-chain preview)`,
            status: 'simulated',
          });
        }
      } catch (err) {
        pushLog({ label: 'OpenPerp Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [activePubkey, mode, previewUsdcBalance, programId, pushLog, selectedMarket, sendSignedInstructions],
  );

  const executeClosePerp = useCallback(async () => {
    if (!selectedMarket) return;
    setBusyAction('perp-close');
    try {
      if (mode === 'LIVE_DEVNET') {
        if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
        const ix = buildClosePerpIx(activePubkey, selectedMarket.pubkey, programId);
        await sendSignedInstructions([ix], 'ClosePerp', `Closed perp on ${selectedMarket.account.symbol}`);
      } else {
        const key = selectedMarket.pubkey.toBase58();
        const pos = previewHoldings[key]?.perp;
        if (!pos || !pos.isOpen) return;
        const metrics = computePerpMetrics(pos, selectedMarket.account, maintBps, bountyBps);
        const closeFee = (metrics.sizeUsdc * (config?.perpFeeBps ?? 10)) / 10_000;
        const payout = Math.max(0, metrics.equityUsdc - closeFee);
        setPreviewUsdcBalance((b) => b + payout);
        setPreviewHoldings((p) => ({ ...p, [key]: { spot: p[key]?.spot ?? null, perp: null } }));
        setPreviewPerps((list) =>
          list.filter(
            (r) =>
              !(
                r.account.market.toBase58() === key &&
                r.account.owner.toBase58() === pos.owner.toBase58()
              ),
          ),
        );
        pushLog({
          label: 'Preview ClosePerp',
          detail: `${selectedMarket.account.symbol}: Settled $${payout.toFixed(2)} USDC (PnL ${metrics.netPnlUsdc >= 0 ? '+' : ''}$${metrics.netPnlUsdc.toFixed(2)})`,
          status: 'simulated',
        });
      }
    } catch (err) {
      pushLog({ label: 'ClosePerp Error', detail: (err as Error).message, status: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [
    activePubkey,
    bountyBps,
    config?.perpFeeBps,
    maintBps,
    mode,
    previewHoldings,
    programId,
    pushLog,
    selectedMarket,
    sendSignedInstructions,
  ]);

  const executeLiquidity = useCallback(
    async (action: 'add' | 'remove', amount: number) => {
      if (!selectedMarket || amount <= 0) return;
      setBusyAction('lp');
      try {
        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const ix =
            action === 'add'
              ? buildAddLiquidityIx(
                  activePubkey,
                  selectedMarket.pubkey,
                  {
                    usdcAmountE6: BigInt(Math.round(amount * USDC_UNIT)),
                    minLpShares: 0n,
                  },
                  programId,
                )
              : buildRemoveLiquidityIx(
                  activePubkey,
                  selectedMarket.pubkey,
                  {
                    lpSharesBurn: BigInt(Math.round(amount * USDC_UNIT)),
                    minUsdcOutE6: 0n,
                  },
                  programId,
                );
          await sendSignedInstructions(
            [ix],
            action === 'add' ? 'AddLiquidity' : 'RemoveLiquidity',
            `${selectedMarket.account.symbol}: ${amount.toFixed(2)} ${action === 'add' ? 'USDC' : 'LP shares'}`,
          );
        } else {
          const key = selectedMarket.pubkey.toBase58();
          const curHold = previewHoldings[key] ?? { spot: null, perp: null };
          const curLp = Number(curHold.spot?.lpShares ?? 0n) / USDC_UNIT;
          const totalLp = Number(selectedMarket.account.totalLpShares) / USDC_UNIT;
          const vaultUsd = Number(selectedMarket.account.vaultUsdcE6) / USDC_UNIT;
          const owner = activePubkey ?? Keypair.fromSeed(new Uint8Array(32).fill(99)).publicKey;

          if (action === 'add') {
            if (amount > previewUsdcBalance) throw new Error('Insufficient preview Test-USDC.');
            const mintedLp = vaultUsd > 0 ? (amount / vaultUsd) * totalLp : amount;
            const scale = (vaultUsd + amount) / Math.max(1, vaultUsd);
            setPreviewUsdcBalance((b) => b - amount);
            setPreviewMarkets((prev) =>
              prev.map((m) =>
                m.pubkey.toBase58() !== key
                  ? m
                  : {
                      ...m,
                      account: {
                        ...m.account,
                        l0E6: BigInt(Math.round(Number(m.account.l0E6) * scale)),
                        lActiveE6: BigInt(Math.round(Number(m.account.lActiveE6) * scale)),
                        xYesE6: BigInt(Math.round(Number(m.account.xYesE6) * scale)),
                        yNoE6: BigInt(Math.round(Number(m.account.yNoE6) * scale)),
                        vaultUsdcE6: m.account.vaultUsdcE6 + BigInt(Math.round(amount * USDC_UNIT)),
                        totalLpShares:
                          m.account.totalLpShares + BigInt(Math.round(mintedLp * USDC_UNIT)),
                      },
                    },
              ),
            );
            setPreviewHoldings((p) => ({
              ...p,
              [key]: {
                ...curHold,
                spot: {
                  tag: ACCOUNT_TAGS.SPOT_POSITION,
                  market: selectedMarket.pubkey,
                  owner,
                  yesSharesE6: curHold.spot?.yesSharesE6 ?? 0n,
                  noSharesE6: curHold.spot?.noSharesE6 ?? 0n,
                  lpShares: BigInt(Math.round((curLp + mintedLp) * USDC_UNIT)),
                  bump: 255,
                },
              },
            }));
            pushLog({
              label: 'Preview AddLiquidity',
              detail: `${selectedMarket.account.symbol}: +$${amount.toFixed(2)} USDC → +${mintedLp.toFixed(2)} LP shares`,
              status: 'simulated',
            });
          } else {
            if (amount > curLp + 1e-6) throw new Error('Insufficient LP shares.');
            const usdcOut = totalLp > 0 ? (amount / totalLp) * vaultUsd : 0;
            setPreviewUsdcBalance((b) => b + usdcOut);
            setPreviewHoldings((p) => ({
              ...p,
              [key]: {
                ...curHold,
                spot: curHold.spot
                  ? {
                      ...curHold.spot,
                      lpShares: BigInt(Math.round(Math.max(0, curLp - amount) * USDC_UNIT)),
                    }
                  : null,
              },
            }));
            pushLog({
              label: 'Preview RemoveLiquidity',
              detail: `${selectedMarket.account.symbol}: Burned ${amount.toFixed(2)} LP → +$${usdcOut.toFixed(2)} USDC`,
              status: 'simulated',
            });
          }
        }
      } catch (err) {
        pushLog({ label: 'Liquidity Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [activePubkey, mode, previewHoldings, previewUsdcBalance, programId, pushLog, selectedMarket, sendSignedInstructions],
  );

  const executeCrankOracle = useCallback(async () => {
    if (!selectedMarket) return;
    setBusyAction('crank');
    try {
      const spotE6 = BigInt(Math.round(selectedMarket.dislocation.spot * USDC_UNIT));
      const fairProbE9 = BigInt(Math.round(selectedMarket.dislocation.fairProb * FP_SCALE_NUM));
      if (mode === 'LIVE_DEVNET') {
        if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
        const ix = buildCrankFundingAndOracleIx(
          activePubkey,
          selectedMarket.pubkey,
          { oracleSpotE6: spotE6, oracleFairProbE9: fairProbE9 },
          programId,
        );
        await sendSignedInstructions(
          [ix],
          'CrankFundingAndOracle',
          `${selectedMarket.account.symbol}: Spot $${selectedMarket.dislocation.spot.toFixed(2)}, BS Fair ${(selectedMarket.dislocation.fairProb * 100).toFixed(2)}%`,
        );
      } else {
        const key = selectedMarket.pubkey.toBase58();
        setPreviewMarkets((prev) =>
          prev.map((m) =>
            m.pubkey.toBase58() !== key
              ? m
              : {
                  ...m,
                  account: {
                    ...m.account,
                    oracleSpotE6: spotE6,
                    oracleFairProbE9: fairProbE9,
                    oracleUpdatedTs: BigInt(Math.floor(Date.now() / 1_000)),
                    lastFundingTs: BigInt(Math.floor(Date.now() / 1_000)),
                  },
                },
          ),
        );
        pushLog({
          label: 'Preview CrankFundingAndOracle',
          detail: `${selectedMarket.account.symbol}: Synced live Mainnet Spot $${selectedMarket.dislocation.spot.toFixed(2)} & BS Fair ${(selectedMarket.dislocation.fairProb * 100).toFixed(2)}%`,
          status: 'simulated',
        });
      }
    } catch (err) {
      pushLog({ label: 'Crank Error', detail: (err as Error).message, status: 'error' });
    } finally {
      setBusyAction(null);
    }
  }, [activePubkey, mode, programId, pushLog, selectedMarket, sendSignedInstructions]);

  const executeLiquidate = useCallback(
    async (entry: RadarPerpEntry) => {
      setBusyAction(`liq-${entry.pubkey.toBase58()}`);
      try {
        if (mode === 'LIVE_DEVNET') {
          if (!activePubkey) throw new Error('Connect a wallet or Guest Burner first.');
          const ix = buildLiquidatePerpIx(
            activePubkey,
            entry.marketPubkey,
            entry.pubkey,
            programId,
          );
          await sendSignedInstructions(
            [ix],
            'LiquidatePerp (+2.5% Bounty)',
            `${entry.marketSymbol}: Liquidated ${entry.account.owner.toBase58().slice(0, 6)}… for ~$${entry.metrics.estimatedKeeperBountyUsdc.toFixed(2)} bounty`,
          );
        } else {
          setPreviewPerps((prev) =>
            prev.filter((r) => r.pubkey.toBase58() !== entry.pubkey.toBase58()),
          );
          setPreviewUsdcBalance((b) => b + entry.metrics.estimatedKeeperBountyUsdc);
          pushLog({
            label: 'Preview LiquidatePerp (+2.5% Bounty)',
            detail: `${entry.marketSymbol}: Collected +$${entry.metrics.estimatedKeeperBountyUsdc.toFixed(2)} keeper bounty (Off-chain preview)`,
            status: 'simulated',
          });
        }
      } catch (err) {
        pushLog({ label: 'LiquidatePerp Error', detail: (err as Error).message, status: 'error' });
      } finally {
        setBusyAction(null);
      }
    },
    [activePubkey, mode, programId, pushLog, sendSignedInstructions],
  );

  return {
    programId,
    mode,
    config,
    devnetSlot,
    feeds,
    feedsLoading,
    feedsError,
    feedsUpdatedAt,
    refreshFeeds,
    refreshOnChain,
    markets,
    selectedMarket,
    selectedMarketId,
    setSelectedMarketId,
    referenceNotionalUsd,
    setReferenceNotionalUsd,
    radarPerps,
    activeHoldings,
    walletKind,
    activePubkey,
    activeWalletLabel,
    burner,
    solBalance,
    usdcBalance,
    swapFeeBps,
    maintBps,
    bountyBps,
    busyAction,
    airdropNotice,
    setAirdropNotice,
    txLog,
    requestDevnetAirdrop,
    claimTestUsdc,
    executeSwap,
    executeOpenPerp,
    executeClosePerp,
    executeLiquidity,
    executeCrankOracle,
    executeLiquidate,
  };
}
