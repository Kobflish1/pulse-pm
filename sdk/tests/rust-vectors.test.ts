import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  decodeProtocolConfig,
  decodeUserAccount,
  decodeMarket,
  decodeSpotPosition,
  decodePerpPosition,
  encodeInitConfigData,
  encodeInitAndFaucetData,
  encodeCreateMarketData,
  encodeSwapSpotData,
  encodeAddLiquidityData,
  encodeRemoveLiquidityData,
  encodeOpenOrModifyPerpData,
  encodeClosePerpData,
  encodeCrankFundingAndOracleData,
  encodeLiquidatePerpData,
  encodeResolveMarketData,
  encodeClaimSettledData,
} from '../dist/index.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const vectorsPath = path.resolve(__dirname, '../../program/test_vectors.json');

function hexToU8(hex: string): Uint8Array {
  return Uint8Array.from(Buffer.from(hex, 'hex'));
}

function u8ToHex(u8: Uint8Array): string {
  return Buffer.from(u8).toString('hex');
}

test('Rust <-> TypeScript byte-for-byte account decoding parity (all 5 accounts)', () => {
  const v = JSON.parse(fs.readFileSync(vectorsPath, 'utf8'));

  const cfg = decodeProtocolConfig(hexToU8(v.accounts.ProtocolConfig.hex));
  assert.equal(cfg.marketCount, BigInt(v.accounts.ProtocolConfig.fields.market_count));
  assert.equal(cfg.insuranceVaultUsdc, BigInt(v.accounts.ProtocolConfig.fields.insurance_vault_usdc));
  assert.equal(cfg.swapFeeBps, v.accounts.ProtocolConfig.fields.swap_fee_bps);
  assert.equal(cfg.perpFeeBps, v.accounts.ProtocolConfig.fields.perp_fee_bps);
  assert.equal(cfg.maxLeverageX, v.accounts.ProtocolConfig.fields.max_leverage_x);
  assert.equal(cfg.maintenanceMarginBps, v.accounts.ProtocolConfig.fields.maintenance_margin_bps);
  assert.equal(cfg.liquidationBountyBps, v.accounts.ProtocolConfig.fields.liquidation_bounty_bps);
  assert.equal(cfg.bump, v.accounts.ProtocolConfig.fields.bump);

  const usr = decodeUserAccount(hexToU8(v.accounts.UserAccount.hex));
  assert.equal(usr.usdcBalance, BigInt(v.accounts.UserAccount.fields.usdc_balance));
  assert.equal(usr.totalFaucetClaimed, BigInt(v.accounts.UserAccount.fields.total_faucet_claimed));
  assert.equal(usr.totalTrades, BigInt(v.accounts.UserAccount.fields.total_trades));
  assert.equal(usr.totalLiquidations, BigInt(v.accounts.UserAccount.fields.total_liquidations));
  assert.equal(usr.bump, v.accounts.UserAccount.fields.bump);

  const mkt = decodeMarket(hexToU8(v.accounts.Market.hex));
  assert.equal(mkt.marketId, BigInt(v.accounts.Market.fields.market_id));
  assert.equal(mkt.symbol, v.accounts.Market.fields.symbol);
  assert.equal(mkt.question, v.accounts.Market.fields.question);
  assert.equal(mkt.assetCode, v.accounts.Market.fields.asset_code);
  assert.equal(mkt.strikePriceE6, BigInt(v.accounts.Market.fields.strike_price_e6));
  assert.equal(mkt.openTs, BigInt(v.accounts.Market.fields.open_ts));
  assert.equal(mkt.expiryTs, BigInt(v.accounts.Market.fields.expiry_ts));
  assert.equal(mkt.minTauSecs, BigInt(v.accounts.Market.fields.min_tau_secs));
  assert.equal(mkt.l0E6, BigInt(v.accounts.Market.fields.l0_e6));
  assert.equal(mkt.lActiveE6, BigInt(v.accounts.Market.fields.l_active_e6));
  assert.equal(mkt.xYesE6, BigInt(v.accounts.Market.fields.x_yes_e6));
  assert.equal(mkt.yNoE6, BigInt(v.accounts.Market.fields.y_no_e6));
  assert.equal(mkt.shelteredUsdcE6, BigInt(v.accounts.Market.fields.sheltered_usdc_e6));
  assert.equal(mkt.shelteredYesE6, BigInt(v.accounts.Market.fields.sheltered_yes_e6));
  assert.equal(mkt.shelteredNoE6, BigInt(v.accounts.Market.fields.sheltered_no_e6));
  assert.equal(mkt.totalLpShares, BigInt(v.accounts.Market.fields.total_lp_shares));
  assert.equal(mkt.vaultUsdcE6, BigInt(v.accounts.Market.fields.vault_usdc_e6));
  assert.equal(mkt.cumulativeVolumeE6, BigInt(v.accounts.Market.fields.cumulative_volume_e6));
  assert.equal(mkt.cumulativeFeesE6, BigInt(v.accounts.Market.fields.cumulative_fees_e6));
  assert.equal(mkt.lastProbE9, BigInt(v.accounts.Market.fields.last_prob_e9));
  assert.equal(mkt.longOiE6, BigInt(v.accounts.Market.fields.long_oi_e6));
  assert.equal(mkt.shortOiE6, BigInt(v.accounts.Market.fields.short_oi_e6));
  assert.equal(mkt.cumFundingE9, BigInt(v.accounts.Market.fields.cum_funding_e9));
  assert.equal(mkt.lastFundingTs, BigInt(v.accounts.Market.fields.last_funding_ts));
  assert.equal(mkt.oracleSpotE6, BigInt(v.accounts.Market.fields.oracle_spot_e6));
  assert.equal(mkt.oracleFairProbE9, BigInt(v.accounts.Market.fields.oracle_fair_prob_e9));
  assert.equal(mkt.oracleUpdatedTs, BigInt(v.accounts.Market.fields.oracle_updated_ts));
  assert.equal(mkt.status, v.accounts.Market.fields.status);
  assert.equal(mkt.bump, v.accounts.Market.fields.bump);

  const spot = decodeSpotPosition(hexToU8(v.accounts.SpotPosition.hex));
  assert.equal(spot.yesSharesE6, BigInt(v.accounts.SpotPosition.fields.yes_shares_e6));
  assert.equal(spot.noSharesE6, BigInt(v.accounts.SpotPosition.fields.no_shares_e6));
  assert.equal(spot.lpShares, BigInt(v.accounts.SpotPosition.fields.lp_shares));
  assert.equal(spot.bump, v.accounts.SpotPosition.fields.bump);

  const perp = decodePerpPosition(hexToU8(v.accounts.PerpPosition.hex));
  assert.equal(perp.isOpen, true);
  assert.equal(perp.direction, v.accounts.PerpPosition.fields.direction);
  assert.equal(perp.sizeE6, BigInt(v.accounts.PerpPosition.fields.size_e6));
  assert.equal(perp.entryProbE9, BigInt(v.accounts.PerpPosition.fields.entry_prob_e9));
  assert.equal(perp.collateralE6, BigInt(v.accounts.PerpPosition.fields.collateral_e6));
  assert.equal(perp.entryCumFundingE9, BigInt(v.accounts.PerpPosition.fields.entry_cum_funding_e9));
  assert.equal(perp.openedTs, BigInt(v.accounts.PerpPosition.fields.opened_ts));
  assert.equal(perp.bump, v.accounts.PerpPosition.fields.bump);
});

test('Rust <-> TypeScript byte-for-byte instruction encoding parity (all 12 instructions)', () => {
  const v = JSON.parse(fs.readFileSync(vectorsPath, 'utf8'));

  assert.equal(
    u8ToHex(encodeInitConfigData({ swapFeeBps: 20, perpFeeBps: 10, maxLeverageX: 5, maintenanceMarginBps: 800, liquidationBountyBps: 250 })),
    v.instructions.InitConfig.hex,
  );
  assert.equal(
    u8ToHex(encodeInitAndFaucetData({ amountE6: 10_000_000_000n })),
    v.instructions.InitAndFaucet.hex,
  );
  assert.equal(
    u8ToHex(encodeCreateMarketData({
      marketId: 0n,
      symbol: 'SOL-165-DEC15',
      question: 'Will SOL trade >= $165.00 by Dec 15, 2026 00:00 UTC?',
      assetCode: 0,
      strikePriceE6: 165_000_000n,
      expiryTs: 1_797_292_800n,
      minTauSecs: 3600n,
      initialL0E6: 10_000_000_000n,
      initialProbE9: 550_000_000n,
    })),
    v.instructions.CreateMarket.hex,
  );
  assert.equal(
    u8ToHex(encodeSwapSpotData({ isBuy: true, outcome: 0, amountInE6: 250_000_000n, minAmountOutE6: 200_000_000n })),
    v.instructions.SwapSpot.hex,
  );
  assert.equal(
    u8ToHex(encodeAddLiquidityData({ usdcAmountE6: 1_000_000_000n, minLpShares: 900_000_000n })),
    v.instructions.AddLiquidity.hex,
  );
  assert.equal(
    u8ToHex(encodeRemoveLiquidityData({ lpSharesBurn: 500_000_000n, minUsdcOutE6: 400_000_000n })),
    v.instructions.RemoveLiquidity.hex,
  );
  assert.equal(
    u8ToHex(encodeOpenOrModifyPerpData({ direction: 0, collateralE6: 100_000_000n, leverageBps: 50_000 })),
    v.instructions.OpenOrModifyPerp.hex,
  );
  assert.equal(u8ToHex(encodeClosePerpData()), v.instructions.ClosePerp.hex);
  assert.equal(
    u8ToHex(encodeCrankFundingAndOracleData({ oracleSpotE6: 158_420_000n, oracleFairProbE9: 520_000_000n })),
    v.instructions.CrankFundingAndOracle.hex,
  );
  assert.equal(u8ToHex(encodeLiquidatePerpData()), v.instructions.LiquidatePerp.hex);
  assert.equal(
    u8ToHex(encodeResolveMarketData({ outcome: 1, settledSpotE6: 170_000_000n })),
    v.instructions.ResolveMarket.hex,
  );
  assert.equal(u8ToHex(encodeClaimSettledData()), v.instructions.ClaimSettled.hex);
});
