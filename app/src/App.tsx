import { useCallback, useState } from 'react';
import { ExternalLink } from 'lucide-react';
import { PerpDirection, explorerAddressUrl, explorerTxUrl } from '@pulsepm/sdk';
import { BlinkShareModal } from './components/BlinkShareModal';
import { DeltaHedgeModal } from './components/DeltaHedgeModal';
import { DislocationBanner } from './components/DislocationBanner';
import { GuidedDemoStrip } from './components/GuidedDemoStrip';
import { HeaderWalletBar } from './components/HeaderWalletBar';
import { KeeperRadar } from './components/KeeperRadar';
import { MicrostructureLab } from './components/MicrostructureLab';
import { OrderTicket } from './components/OrderTicket';
import { VerifiedTapeSection } from './components/VerifiedTapeSection';
import verifiedHistory from './data/verified_devnet_history.json';
import { usePulseTerminal } from './hooks/usePulseTerminal';
import type { LabTabId, TerminalMarket } from './types';
import { fmtInt, shortKey } from './utils/format';

const PYTH_SETTLE_TX =
  '3kbSy36sSPfvCCZRPvCkWp2j4cs5ihkHQg3AynE7yL1eMLPfhSQ78ag7PCGNR9aDno9UpEKc5gXXjwxvXehPdexZ';
const CLAIM_TX =
  '3M6YdfpDVh9drgeCs8P77Yc9we2RcfcKAWtmeCNsDAuNC33hi8irLAPY9Uxm69rsUCnfP8JnYccNHHUfN6CG1KNp';
const DIAL_TO_BLINK =
  'https://dial.to/?action=solana-action%3Ahttps%3A%2F%2Fpulsepm-actions.pulsepm-actions.workers.dev%2Fapi%2Factions%2Ftrade%3Fmarket%3D0%26mode%3Dperp%26dir%3Dlong%26lev%3D5%26usd%3D200&cluster=devnet';

export function App() {
  const term = usePulseTerminal();
  const [blinkModalOpen, setBlinkModalOpen] = useState(false);
  const [deltaHedgeOpen, setDeltaHedgeOpen] = useState(false);
  const [labTab, setLabTab] = useState<LabTabId>('live');

  const handleRefreshAll = useCallback(() => {
    void term.refreshFeeds();
    void term.refreshOnChain();
  }, [term]);

  const handlePrefillEdge = useCallback(
    (market: TerminalMarket) => {
      const sig = market.dislocation.signal;
      if (sig === 'BUY NO') {
        term.applyPrefill({
          tab: 'spot',
          marketId: market.account.marketId.toString(),
          isBuy: true,
          outcome: 1,
          amountUsd: Math.max(100, Math.round(term.referenceNotionalUsd / 4)),
          sourceLabel: `${market.dislocation.basisEdgeBps} bps · BUY NO`,
        });
      } else {
        term.applyPrefill({
          tab: 'spot',
          marketId: market.account.marketId.toString(),
          isBuy: true,
          outcome: 0,
          amountUsd: Math.max(100, Math.round(term.referenceNotionalUsd / 4)),
          sourceLabel: `+${market.dislocation.basisEdgeBps} bps · BUY YES`,
        });
      }
    },
    [term],
  );

  const handleDemoStep2 = useCallback(() => {
    term.applyPrefill({
      tab: 'perp',
      perpDir: PerpDirection.LongYes,
      leverageX: 5,
      amountUsd: 200,
      sourceLabel: '5x EWMA-Shielded Perp',
    });
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }, [term]);

  const handleDemoStep3 = useCallback(() => {
    setBlinkModalOpen(true);
  }, []);

  const selectedMarketIdNum = term.selectedMarket
    ? Number(term.selectedMarket.account.marketId)
    : 0;
  const selectedSymbol = term.selectedMarket?.account.symbol ?? 'SOL-80-DEC15';

  return (
    <div className="atelier-canvas min-h-screen text-ink-primary">
      <HeaderWalletBar
        mode={term.mode}
        devnetSlot={term.devnetSlot}
        solvency={term.solvency}
        walletKind={term.walletKind}
        activePubkeyStr={term.activePubkey ? term.activePubkey.toBase58() : null}
        activeWalletLabel={term.activeWalletLabel}
        burner={term.burner}
        solBalance={term.solBalance}
        usdcBalance={term.usdcBalance}
        busyAction={term.busyAction}
        airdropNotice={term.airdropNotice}
        onDismissAirdropNotice={() => term.setAirdropNotice(null)}
        onAirdropSol={term.requestDevnetAirdrop}
        onClaimTestUsdc={term.claimTestUsdc}
        onOpenBlinkModal={() => setBlinkModalOpen(true)}
        onRefreshAll={handleRefreshAll}
      />

      <main className="mx-auto max-w-[1440px] space-y-3.5 px-3 py-3 sm:px-5 lg:px-6 lg:py-4">
        {/* Compact Above-the-Fold Broadsheet Masthead + 4-Market Switcher + 4 KPI Tiles */}
        <DislocationBanner
          markets={term.markets}
          selectedMarket={term.selectedMarket}
          solvency={term.solvency}
          onSelectMarket={term.setSelectedMarketId}
          feedsUpdatedAt={term.feedsUpdatedAt}
          feedsLoading={term.feedsLoading}
          referenceNotionalUsd={term.referenceNotionalUsd}
          onPrefillEdge={handlePrefillEdge}
          onOpenDeltaHedge={() => setDeltaHedgeOpen(true)}
        />

        {/* Primary 2-Column Editorial Spread: Chart (8/12) + Order Ticket (4/12) — 100% ABOVE 1440x900 FOLD */}
        <div className="grid grid-cols-1 items-stretch gap-3.5 lg:grid-cols-12">
          <div className="lg:col-span-8">
            <MicrostructureLab
              mode={term.mode}
              programId={term.programId}
              selectedMarket={term.selectedMarket}
              activePubkey={term.activePubkey}
              activeMarketTape={term.activeMarketTape}
              pythPrices={term.pythPrices}
              controlledTab={labTab}
              onTabChange={setLabTab}
            />
          </div>
          <div className="lg:col-span-4">
            <OrderTicket
              mode={term.mode}
              market={term.selectedMarket}
              holdings={term.activeHoldings}
              solvency={term.solvency}
              usdcBalance={term.usdcBalance}
              swapFeeBps={term.swapFeeBps}
              perpFeeBps={term.perpFeeBps}
              maintBps={term.maintBps}
              bountyBps={term.bountyBps}
              targetPartialMarginBps={term.targetPartialMarginBps}
              needsAtomicOnboarding={term.needsAtomicOnboarding}
              prefill={term.orderPrefill}
              busyAction={term.busyAction}
              onReferenceNotionalChange={term.setReferenceNotionalUsd}
              onSwap={term.executeSwap}
              onOpenPerp={term.executeOpenPerp}
              onClosePerp={term.executeClosePerp}
              onLiquidity={term.executeLiquidity}
              onHarvestSheltered={term.executeHarvestSheltered}
              onMintMerge={term.executeMintMerge}
              onClaimSettled={term.executeClaimSettled}
            />
          </div>
        </div>

        {/* Below-the-Fold Editorial Sections (Clean visual continuity, zero sliced header cards) */}
        <VerifiedTapeSection
          selectedMarketId={selectedMarketIdNum}
          selectedSymbol={selectedSymbol}
          activeMarketTape={term.activeMarketTape}
        />

        <GuidedDemoStrip
          mode={term.mode}
          progress={term.demoProgress}
          needsAtomicOnboarding={term.needsAtomicOnboarding}
          onTriggerStep1={term.claimTestUsdc}
          onTriggerStep2={handleDemoStep2}
          onTriggerStep3={handleDemoStep3}
        />

        <KeeperRadar
          mode={term.mode}
          markets={term.markets}
          selectedMarket={term.selectedMarket}
          radarPerps={term.radarPerps}
          solvency={term.solvency}
          maintBps={term.maintBps}
          targetPartialMarginBps={term.targetPartialMarginBps}
          busyAction={term.busyAction}
          txLog={term.txLog}
          onCrankOracle={term.executeCrankOracle}
          onLiquidate={term.executeLiquidate}
          onAdlDeleverage={term.executeAdlDeleverage}
          onResolvePyth={term.executeResolvePyth}
        />

        {/* Editorial Proof & Bespoke Relief Colophon Card */}
        <section className="paper-sheet overflow-hidden rounded-2xl">
          <div className="grid grid-cols-1 items-center lg:grid-cols-12">
            <div className="space-y-2.5 p-5 sm:p-6 lg:col-span-7">
              <div className="text-xs font-bold uppercase tracking-[0.12em] text-atelier-emerald">
                Architecture &amp; Verified Proof
              </div>
              <h2 className="font-display text-xl font-semibold tracking-tight text-ink-primary sm:text-2xl">
                Flash-shielded 5x binary perps and dynamic Gaussian pools on Solana.
              </h2>
              <p className="text-sm leading-relaxed text-ink-muted">
                Compiled into a single 290.1 KB pure-native Rust SBF binary with zero Anchor, zero floating-point arithmetic, zero panics, and zero unsafe blocks. Continuous liquidity decay cuts LP expiry LVR by 48.08% versus static curves and 46.84% versus standard CPMMs.
              </p>
              <div className="flex flex-wrap items-center gap-2 pt-1 text-xs font-semibold">
                <a
                  href={explorerAddressUrl(term.programId.toBase58())}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg bg-atelier-emeraldTint px-3 py-1.5 text-atelier-emerald hover:bg-[#d7eae4]"
                >
                  <span>Program {shortKey(term.programId.toBase58(), 4)}</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
                <a
                  href={explorerTxUrl(PYTH_SETTLE_TX)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg bg-atelier-cobaltTint px-3 py-1.5 text-atelier-cobalt hover:bg-[#dce5f6]"
                >
                  <span>Pyth Settlement TX</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
                <a
                  href={explorerTxUrl(CLAIM_TX)}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg bg-linen-folio px-3 py-1.5 text-ink-primary hover:bg-linen-well"
                >
                  <span>Winning Payout TX</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
                <a
                  href={DIAL_TO_BLINK}
                  target="_blank"
                  rel="noreferrer"
                  className="inline-flex items-center gap-1 rounded-lg bg-linen-folio px-3 py-1.5 text-ink-primary hover:bg-linen-well"
                >
                  <span>Live dial.to Blink</span>
                  <ExternalLink className="h-3 w-3" />
                </a>
                <button
                  type="button"
                  onClick={() => setDeltaHedgeOpen(true)}
                  className="inline-flex items-center gap-1 rounded-lg bg-linen-folio px-3 py-1.5 text-atelier-cobalt hover:bg-atelier-cobaltTint"
                >
                  <span>Open Δ-Hedge Composer</span>
                </button>
              </div>
            </div>
            <div className="h-44 overflow-hidden lg:col-span-5 lg:h-full">
              <img
                src="./hero-relief.webp"
                alt="Sculpted Gaussian probability bell-curve relief representing PulsePM dynamic liquidity"
                className="h-full w-full object-cover object-center"
              />
            </div>
          </div>
        </section>

        {/* Discreet Broadsheet Footer with Single-Snapshot Provenance */}
        <footer className="flex flex-wrap items-center justify-between gap-2 px-1 pt-2 pb-4 text-xs text-ink-muted hairline-top">
          <span>
            PulsePM v2 · Pure-Native Solana Rust (290.1 KB · 0 floats · 0 unsafe) · $0 mainnet funds at risk
          </span>
          <span className="font-mono tabular-nums">
            Indexed slot #{fmtInt(term.devnetSlot ?? verifiedHistory.snapshotSlot)} ·{' '}
            {fmtInt(verifiedHistory.totalVerifiedDevnetTxs)} verified Devnet txs · Oracles: Pyth v2, Coinbase, Binance, Jupiter
          </span>
        </footer>
      </main>

      <BlinkShareModal
        open={blinkModalOpen}
        markets={term.markets}
        selectedMarket={term.selectedMarket}
        onClose={() => setBlinkModalOpen(false)}
        onApplyDeepLink={term.applyPrefill}
        onBlinkCopied={term.markDemoBlinkShared}
      />

      <DeltaHedgeModal
        open={deltaHedgeOpen}
        market={term.selectedMarket}
        defaultNotionalUsd={term.referenceNotionalUsd}
        busyAction={term.busyAction}
        onClose={() => setDeltaHedgeOpen(false)}
        onExecuteCompleteSetArb={term.executeCompleteSetArb}
      />
    </div>
  );
}
