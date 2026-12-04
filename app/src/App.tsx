import { useCallback } from 'react';
import { DislocationBanner } from './components/DislocationBanner';
import { HeaderWalletBar } from './components/HeaderWalletBar';
import { KeeperRadar } from './components/KeeperRadar';
import { MicrostructureLab } from './components/MicrostructureLab';
import { OrderTicket } from './components/OrderTicket';
import { usePulseTerminal } from './hooks/usePulseTerminal';

export function App() {
  const term = usePulseTerminal();

  const handleRefreshAll = useCallback(() => {
    void term.refreshFeeds();
    void term.refreshOnChain();
  }, [term]);

  return (
    <div className="terminal-canvas min-h-screen text-slate-100">
      <HeaderWalletBar
        mode={term.mode}
        devnetSlot={term.devnetSlot}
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
        onRefreshAll={handleRefreshAll}
      />

      <main className="mx-auto max-w-[1600px] space-y-3 px-4 py-3 lg:px-6">
        {/* Panel 1: Market Selector + Live Jupiter Perps Dislocation Banner */}
        <DislocationBanner
          markets={term.markets}
          selectedMarket={term.selectedMarket}
          onSelectMarket={term.setSelectedMarketId}
          feedsUpdatedAt={term.feedsUpdatedAt}
          feedsLoading={term.feedsLoading}
          referenceNotionalUsd={term.referenceNotionalUsd}
        />

        {/* Panel 2 & 3: Microstructure/LVR Lab (Left 7 cols) + Interactive Order Ticket (Right 5 cols) */}
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-12">
          <div className="lg:col-span-7 xl:col-span-8">
            <MicrostructureLab
              programId={term.programId}
              selectedMarket={term.selectedMarket}
              activePubkey={term.activePubkey}
            />
          </div>
          <div className="lg:col-span-5 xl:col-span-4">
            <OrderTicket
              mode={term.mode}
              market={term.selectedMarket}
              holdings={term.activeHoldings}
              usdcBalance={term.usdcBalance}
              swapFeeBps={term.swapFeeBps}
              maintBps={term.maintBps}
              bountyBps={term.bountyBps}
              busyAction={term.busyAction}
              onReferenceNotionalChange={term.setReferenceNotionalUsd}
              onSwap={term.executeSwap}
              onOpenPerp={term.executeOpenPerp}
              onClosePerp={term.executeClosePerp}
              onLiquidity={term.executeLiquidity}
            />
          </div>
        </div>

        {/* Panel 4: Permissionless Keeper & Liquidation Radar */}
        <KeeperRadar
          mode={term.mode}
          selectedMarket={term.selectedMarket}
          radarPerps={term.radarPerps}
          maintBps={term.maintBps}
          busyAction={term.busyAction}
          txLog={term.txLog}
          onCrankOracle={term.executeCrankOracle}
          onLiquidate={term.executeLiquidate}
        />

        {/* Minimal Institutional Footer */}
        <footer className="flex flex-wrap items-center justify-between gap-2 border-t border-slate-800/70 pt-3 pb-6 font-mono text-[11px] text-slate-500">
          <span>
            PulsePM · Pure Native Solana SBF Rust Program · Paradigm Dynamic pm-AMM + 5x Linear Probability Perps
          </span>
          <span>
            Live Feeds: Jupiter Perps API · Binance Futures · Coinbase Spot · Cluster: Solana Devnet
          </span>
        </footer>
      </main>
    </div>
  );
}

export default App;
