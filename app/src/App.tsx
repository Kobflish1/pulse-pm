import { useCallback, useState } from 'react';
import { PerpDirection } from '@pulsepm/sdk';
import { BlinkShareModal } from './components/BlinkShareModal';
import { DeltaHedgeModal } from './components/DeltaHedgeModal';
import { DislocationBanner } from './components/DislocationBanner';
import { GuidedDemoStrip } from './components/GuidedDemoStrip';
import { HeaderWalletBar } from './components/HeaderWalletBar';
import { KeeperRadar } from './components/KeeperRadar';
import { MicrostructureLab } from './components/MicrostructureLab';
import { OrderTicket } from './components/OrderTicket';
import { usePulseTerminal } from './hooks/usePulseTerminal';
import type { LabTabId, TerminalMarket } from './types';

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
          sourceLabel: `Dislocation Edge (${market.dislocation.basisEdgeBps} bps · BUY NO)`,
        });
      } else {
        term.applyPrefill({
          tab: 'spot',
          marketId: market.account.marketId.toString(),
          isBuy: true,
          outcome: 0,
          amountUsd: Math.max(100, Math.round(term.referenceNotionalUsd / 4)),
          sourceLabel: `Dislocation Edge (+${market.dislocation.basisEdgeBps} bps · BUY YES)`,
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
      sourceLabel: 'Guided Demo Step 2 (5x EWMA-Shielded Perp)',
    });
  }, [term]);

  const handleDemoStep3 = useCallback(() => {
    setBlinkModalOpen(true);
  }, []);

  return (
    <div className="terminal-canvas min-h-screen text-slate-100">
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

      <main className="mx-auto max-w-[1600px] space-y-3 px-3 py-3 sm:px-4 lg:px-6">
        {/* 3-Step Guided Live Devnet Demo Strip (compact & dismissible) */}
        <GuidedDemoStrip
          mode={term.mode}
          progress={term.demoProgress}
          needsAtomicOnboarding={term.needsAtomicOnboarding}
          onTriggerStep1={term.claimTestUsdc}
          onTriggerStep2={handleDemoStep2}
          onTriggerStep3={handleDemoStep3}
        />

        {/* Market Selector (4 Markets incl. Pyth Proof) + Actionable Dislocation Banner */}
        <DislocationBanner
          markets={term.markets}
          selectedMarket={term.selectedMarket}
          onSelectMarket={term.setSelectedMarketId}
          feedsUpdatedAt={term.feedsUpdatedAt}
          feedsLoading={term.feedsLoading}
          referenceNotionalUsd={term.referenceNotionalUsd}
          onPrefillEdge={handlePrefillEdge}
          onOpenDeltaHedge={() => setDeltaHedgeOpen(true)}
        />

        {/* Primary Focused 2-Column Institutional Workspace */}
        <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-12">
          <div className="lg:col-span-7 xl:col-span-8">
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
          <div className="lg:col-span-5 xl:col-span-4">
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

        {/* Collapsible Keeper, Partial Liq, ADL & Pyth Settlement Radar */}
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

        {/* Minimal Institutional Footer */}
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/70 pt-3 pb-6 font-mono text-[10.5px] text-slate-500">
          <span>
            PulsePM v2 · Pure-Native Agave SBF Rust (0 floats / 0 panics / 0 unsafe) · Dynamic pm-AMM + 5x EWMA Binary Perps
          </span>
          <span>
            Oracles: Pyth Solana Receiver v2 · Jupiter Perps · Binance · Coinbase · Solana Actions v2.2.1
          </span>
        </footer>
      </main>

      {/* Honest Jupiter Perps Δ-Hedge Composer Modal */}
      <DeltaHedgeModal
        open={deltaHedgeOpen}
        market={term.selectedMarket}
        defaultNotionalUsd={term.referenceNotionalUsd}
        busyAction={term.busyAction}
        onClose={() => setDeltaHedgeOpen(false)}
        onExecuteCompleteSetArb={term.executeCompleteSetArb}
      />

      {/* Solana Actions v2.2 Blink & Universal Terminal Deep-Link Modal */}
      <BlinkShareModal
        open={blinkModalOpen}
        markets={term.markets}
        selectedMarket={term.selectedMarket}
        onClose={() => setBlinkModalOpen(false)}
        onApplyDeepLink={term.applyPrefill}
        onBlinkCopied={term.markDemoBlinkShared}
      />
    </div>
  );
}

export default App;
