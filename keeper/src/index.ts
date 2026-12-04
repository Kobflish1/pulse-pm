#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  Transaction,
  sendAndConfirmTransaction,
} from '@solana/web3.js';
import {
  DEFAULT_LIQUIDATION_BOUNTY_BPS,
  DEFAULT_MAINTENANCE_MARGIN_BPS,
  FP_SCALE_NUM,
  type LiveAssetFeed,
  MarketStatus,
  PerpDirection,
  PulseClient,
  type SupportedAsset,
  USDC_UNIT,
  assetFromCode,
  buildCrankFundingAndOracleIx,
  buildLiquidatePerpIx,
  computeDislocationSignal,
  computePerpMetrics,
  explorerAddressUrl,
  explorerTxUrl,
  fetchAllLiveFeeds,
  getProgramId,
  getRpcUrl,
  isProgramIdConfigured,
} from '@pulsepm/sdk';

interface KeeperCliOptions {
  mode: 'once' | 'daemon';
  intervalMs: number;
  rpcUrl: string;
  programId: PublicKey;
  keypairPath?: string;
  dryRun: boolean;
}

function printHelp(): void {
  console.log(`
PulsePM Permissionless Keeper CLI (Solana Devnet)

Usage:
  node dist/index.js [options]

Options:
  --once                Run a single oracle crank + liquidation scan and exit (default)
  --daemon              Run continuously on an interval loop
  --interval <ms>       Daemon polling interval in ms (default: 15000)
  --rpc <url>           Solana RPC URL (default: https://api.devnet.solana.com)
  --program <pubkey>    PulsePM Program ID (default: SDK DEVNET_PROGRAM_ID or PULSEPM_PROGRAM_ID)
  --keypair <path>      Path to Solana JSON keypair file for signing transactions
  --dry-run             Fetch live feeds + Devnet state & compute actions without sending txs
  --help, -h            Show this help message
`);
}

function parseArgs(argv: string[]): KeeperCliOptions {
  let mode: 'once' | 'daemon' = 'once';
  let intervalMs = 15_000;
  let rpcOverride: string | undefined;
  let programOverride: string | undefined;
  let keypairPath: string | undefined;
  let dryRun = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      printHelp();
      process.exit(0);
    } else if (arg === '--once') {
      mode = 'once';
    } else if (arg === '--daemon') {
      mode = 'daemon';
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg === '--interval' && argv[i + 1]) {
      intervalMs = Math.max(2_000, Number(argv[++i]) || 15_000);
    } else if (arg === '--rpc' && argv[i + 1]) {
      rpcOverride = argv[++i];
    } else if (arg === '--program' && argv[i + 1]) {
      programOverride = argv[++i];
    } else if (arg === '--keypair' && argv[i + 1]) {
      keypairPath = argv[++i];
    }
  }

  return {
    mode,
    intervalMs,
    rpcUrl: getRpcUrl(rpcOverride),
    programId: getProgramId(programOverride),
    keypairPath,
    dryRun,
  };
}

function loadKeeperSigner(keypairPath?: string, dryRun = false): Keypair {
  if (keypairPath) {
    const raw = JSON.parse(readFileSync(keypairPath, 'utf8')) as number[];
    return Keypair.fromSecretKey(Uint8Array.from(raw));
  }
  const ephemeral = Keypair.generate();
  if (!dryRun) {
    console.log(
      `[keeper] No --keypair provided; generated ephemeral Devnet keeper: ${ephemeral.publicKey.toBase58()}`,
    );
  }
  return ephemeral;
}

function fmtUsd(v: number): string {
  return `$${v.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
}

function fmtPct(v: number): string {
  return `${(v * 100).toFixed(2)}%`;
}

function logFeedsTable(feeds: Record<SupportedAsset, LiveAssetFeed>): void {
  console.log('\n[feeds] Live Mainnet Perps & Spot Telemetry:');
  for (const sym of ['SOL', 'BTC', 'ETH'] as const) {
    const f = feeds[sym];
    const jupUtil =
      f.jupiter?.longUtilizationPct !== undefined
        ? ` | Jup Util L:${f.jupiter.longUtilizationPct.toFixed(1)}% S:${(f.jupiter.shortUtilizationPct ?? 0).toFixed(1)}%`
        : '';
    const cbDelta =
      f.coinbaseSpot !== null
        ? ` | CB Spot: ${fmtUsd(f.coinbaseSpot)}`
        : '';
    console.log(
      `  • ${sym.padEnd(3)} Spot: ${fmtUsd(f.spotPrice).padStart(10)} (${f.priceChange24hPct >= 0 ? '+' : ''}${f.priceChange24hPct.toFixed(2)}%)` +
        ` | Funding APR: ${f.fundingApr >= 0 ? '+' : ''}${fmtPct(f.fundingApr)}` +
        ` | Vol(7d/30d): ${fmtPct(f.realizedVol7d)}/${fmtPct(f.realizedVol30d)}` +
        `${cbDelta}${jupUtil} | Sources: [${f.sourcesOnline.join(', ')}]`,
    );
  }
}

export interface CycleSummary {
  marketsScanned: number;
  cranksSubmitted: number;
  positionsScanned: number;
  liquidationsExecuted: number;
  estimatedBountyUsdc: number;
}

async function runKeeperCycle(
  client: PulseClient,
  signer: Keypair,
  opts: KeeperCliOptions,
): Promise<CycleSummary> {
  const ts = new Date().toISOString();
  console.log(`\n══════════════════════════════════════════════════════════════════════`);
  console.log(`[keeper] Cycle start @ ${ts}`);
  console.log(`[keeper] RPC: ${opts.rpcUrl}`);
  console.log(`[keeper] Program: ${opts.programId.toBase58()} (${explorerAddressUrl(opts.programId)})`);
  console.log(`[keeper] Signer:  ${signer.publicKey.toBase58()} | Mode: ${opts.dryRun ? 'DRY-RUN' : 'LIVE TX'}`);

  // 1. Always pull real-time Mainnet Jupiter Perps + Binance Perps + Coinbase spot/funding/vol feeds
  const feeds = await fetchAllLiveFeeds(8_000);
  logFeedsTable(feeds);

  const summary: CycleSummary = {
    marketsScanned: 0,
    cranksSubmitted: 0,
    positionsScanned: 0,
    liquidationsExecuted: 0,
    estimatedBountyUsdc: 0,
  };

  // 2. Check Devnet program availability
  const configured = isProgramIdConfigured(opts.programId);
  const executable = configured ? await client.isProgramExecutable() : false;
  if (!configured || !executable) {
    console.log(
      `\n[devnet] Program ${opts.programId.toBase58()} is not yet deployed/configured on Devnet.`,
    );
    console.log(
      `[devnet] Update DEVNET_PROGRAM_ID in sdk/src/config.ts (or pass --program <PUBKEY>) once deployed_devnet.json arrives.`,
    );
    return summary;
  }

  // Ensure keeper has SOL if sending real transactions
  let hasGas = true;
  if (!opts.dryRun) {
    const lamports = await client.connection.getBalance(signer.publicKey, 'confirmed');
    console.log(`[keeper] Signer Devnet SOL balance: ${(lamports / LAMPORTS_PER_SOL).toFixed(4)} SOL`);
    if (lamports < 0.01 * LAMPORTS_PER_SOL) {
      console.log(`[keeper] Attempting Devnet SOL airdrop for keeper gas...`);
      try {
        const airdropSig = await client.connection.requestAirdrop(
          signer.publicKey,
          LAMPORTS_PER_SOL,
        );
        await client.connection.confirmTransaction(airdropSig, 'confirmed');
        console.log(`[keeper] Airdrop confirmed: ${explorerTxUrl(airdropSig)}`);
      } catch (err) {
        hasGas = false;
        console.warn(
          `[keeper] Devnet airdrop rate-limited (${(err as Error).message}). Fund ${signer.publicKey.toBase58()} at https://faucet.solana.com or pass --dry-run.`,
        );
      }
    }
  }

  // 3. Fetch on-chain config, markets, and open perp positions
  const [configRes, markets, perpPositions] = await Promise.all([
    client.fetchConfig(),
    client.fetchAllMarkets(),
    client.fetchAllPerpPositions(true),
  ]);

  const maintBps = configRes?.account.maintenanceMarginBps ?? DEFAULT_MAINTENANCE_MARGIN_BPS;
  const bountyBps = configRes?.account.liquidationBountyBps ?? DEFAULT_LIQUIDATION_BOUNTY_BPS;

  summary.marketsScanned = markets.length;
  summary.positionsScanned = perpPositions.length;
  console.log(
    `\n[devnet] Loaded ${markets.length} Market(s) and ${perpPositions.length} open PerpPosition(s).`,
  );

  const marketByKey = new Map<string, (typeof markets)[number]>();
  const nowSec = Math.floor(Date.now() / 1_000);

  // 4. Crank Funding, Dynamic L(t) decay & Black-Scholes Perp-Implied Oracle for every active market
  for (const m of markets) {
    marketByKey.set(m.pubkey.toBase58(), m);
    if (m.account.status !== MarketStatus.Active) continue;

    const asset = assetFromCode(m.account.assetCode);
    const feed = feeds[asset];
    const strikeUsd = Number(m.account.strikePriceE6) / USDC_UNIT;
    const ammProb = Number(m.account.lastProbE9) / FP_SCALE_NUM;
    const tauSecs = Math.max(60, Number(m.account.expiryTs) - nowSec);
    const tauYears = tauSecs / (365 * 86_400);

    const analysis = computeDislocationSignal({
      spot: feed.spotPrice,
      strike: strikeUsd,
      tauYears,
      volatility: feed.realizedVol,
      fundingApr: feed.fundingApr,
      ammProb,
    });

    const oracleSpotE6 = BigInt(Math.round(feed.spotPrice * USDC_UNIT));
    const oracleFairProbE9 = BigInt(Math.round(analysis.fairProb * FP_SCALE_NUM));

    console.log(
      `[crank] #${m.account.marketId.toString()} ${m.account.symbol.padEnd(14)} | Spot ${fmtUsd(feed.spotPrice)} vs Strike ${fmtUsd(strikeUsd)}` +
        ` | BS Fair ${fmtPct(analysis.fairProb)} vs AMM ${fmtPct(ammProb)}` +
        ` | Edge: ${analysis.basisEdgeBps >= 0 ? '+' : ''}${analysis.basisEdgeBps} bps (${analysis.signal})`,
    );

    const ix = buildCrankFundingAndOracleIx(
      signer.publicKey,
      m.pubkey,
      { oracleSpotE6, oracleFairProbE9 },
      opts.programId,
    );

    if (opts.dryRun || !hasGas) {
      console.log(
        `  ↳ [dry-run] CrankFundingAndOracle ready -> market=${m.pubkey.toBase58()} spotE6=${oracleSpotE6} fairProbE9=${oracleFairProbE9}`,
      );
    } else {
      try {
        const tx = new Transaction().add(ix);
        const sig = await sendAndConfirmTransaction(client.connection, tx, [signer], {
          commitment: 'confirmed',
        });
        summary.cranksSubmitted += 1;
        console.log(`  ↳ [cranked] TX: ${explorerTxUrl(sig)}`);
      } catch (err) {
        console.error(`  ↳ [crank-error] ${(err as Error).message}`);
      }
    }
  }

  // 5. Re-fetch markets after cranks (so latest funding & mark prob are used for liquidation check)
  if (summary.cranksSubmitted > 0) {
    const refreshed = await client.fetchAllMarkets();
    for (const m of refreshed) {
      marketByKey.set(m.pubkey.toBase58(), m);
    }
  }

  // 6. Scan all open PerpPositions for maintenance margin violations and liquidate permissionlessly
  for (const p of perpPositions) {
    const m = marketByKey.get(p.account.market.toBase58());
    if (!m || m.account.status !== MarketStatus.Active) continue;

    const metrics = computePerpMetrics(p.account, m.account, maintBps, bountyBps);
    const sideLabel = p.account.direction === PerpDirection.LongYes ? 'LONG YES' : 'SHORT YES';
    console.log(
      `[perp] ${m.account.symbol.padEnd(12)} | Trader ${p.account.owner.toBase58().slice(0, 8)}...` +
        ` | ${sideLabel.padEnd(9)} ${fmtUsd(metrics.sizeUsdc)} @ ${fmtPct(metrics.entryProb)}` +
        ` | Equity ${fmtUsd(metrics.equityUsdc)} (Margin ${(metrics.marginRatioBps / 100).toFixed(2)}% vs Maint ${(maintBps / 100).toFixed(2)}%)` +
        ` | ${metrics.isLiquidatable ? '⚠ LIQUIDATABLE!' : 'HEALTHY'}`,
    );

    if (!metrics.isLiquidatable) continue;

    const liqIx = buildLiquidatePerpIx(
      signer.publicKey,
      m.pubkey,
      p.pubkey,
      opts.programId,
    );

    if (opts.dryRun || !hasGas) {
      console.log(
        `  ↳ [dry-run] WOULD LIQUIDATE perp=${p.pubkey.toBase58()} for est. bounty ${fmtUsd(metrics.estimatedKeeperBountyUsdc)}`,
      );
      summary.estimatedBountyUsdc += metrics.estimatedKeeperBountyUsdc;
    } else {
      try {
        const tx = new Transaction().add(liqIx);
        const sig = await sendAndConfirmTransaction(client.connection, tx, [signer], {
          commitment: 'confirmed',
        });
        summary.liquidationsExecuted += 1;
        summary.estimatedBountyUsdc += metrics.estimatedKeeperBountyUsdc;
        console.log(
          `  ↳ [LIQUIDATED] Earned ~${fmtUsd(metrics.estimatedKeeperBountyUsdc)} bounty! TX: ${explorerTxUrl(sig)}`,
        );
      } catch (err) {
        console.error(`  ↳ [liquidate-error] ${(err as Error).message}`);
      }
    }
  }

  console.log(
    `\n[keeper] Cycle complete: markets=${summary.marketsScanned}, cranks=${summary.cranksSubmitted}, perps=${summary.positionsScanned}, liquidations=${summary.liquidationsExecuted}, estBounty=${fmtUsd(summary.estimatedBountyUsdc)}`,
  );
  return summary;
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  const connection = new Connection(opts.rpcUrl, 'confirmed');
  const client = new PulseClient({ connection, programId: opts.programId });
  const signer = loadKeeperSigner(opts.keypairPath, opts.dryRun);

  if (opts.mode === 'once') {
    await runKeeperCycle(client, signer, opts);
    return;
  }

  let running = true;
  const stop = () => {
    console.log('\n[keeper] Received shutdown signal. Exiting cleanly...');
    running = false;
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  console.log(`[keeper] Starting daemon loop every ${opts.intervalMs}ms (Ctrl+C to stop)`);
  while (running) {
    try {
      await runKeeperCycle(client, signer, opts);
    } catch (err) {
      console.error(`[keeper] Cycle error: ${(err as Error).message}`);
    }
    if (!running) break;
    await new Promise((resolve) => setTimeout(resolve, opts.intervalMs));
  }
}

main().catch((err) => {
  console.error('[keeper] Fatal error:', err);
  process.exit(1);
});
