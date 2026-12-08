import React, { useMemo, useState } from 'react';
import { MARKETS } from '@/data/frozenSnapshot';
import { TopBar } from '@/components/TopBar';
import { HeroBand } from '@/components/HeroBand';
import { WorkspaceBand, type DeskMode } from '@/components/WorkspaceBand';
import { GaussianLabBand } from '@/components/GaussianLabBand';
import { PerpOracleBand } from '@/components/PerpOracleBand';
import { BlinksAndSpecBand } from '@/components/BlinksAndSpecBand';
import { DevnetProofBand } from '@/components/DevnetProofBand';
import { FooterBar } from '@/components/FooterBar';

const DEMO_SIGNER_PUBKEY = '7ouQNZxVsktdw43UoPdaoafnMAkeEyxuBcHhcHGKCHgv';

export const App: React.FC = () => {
  const [activeMarketId, setActiveMarketId] = useState<number>(0);
  const [deskMode, setDeskMode] = useState<DeskMode>('spot');
  const [spotSide, setSpotSide] = useState<'yes' | 'no'>('yes');
  const [spotSizeUsd, setSpotSizeUsd] = useState<number>(150);
  const [perpDir, setPerpDir] = useState<'long' | 'short'>('long');
  const [perpMarginUsd, setPerpMarginUsd] = useState<number>(100);
  const [perpLeverage, setPerpLeverage] = useState<number>(5);
  const [walletDrawerOpen, setWalletDrawerOpen] = useState<boolean>(false);
  const [walletAddress, setWalletAddress] = useState<string | null>(null);

  const activeMarket = useMemo(
    () => MARKETS.find((m) => m.marketId === activeMarketId) ?? MARKETS[0],
    [activeMarketId],
  );

  const handleConnectWallet = async (
    provider: 'phantom' | 'solflare' | 'devnet-preview',
  ) => {
    const win = window as unknown as {
      solana?: { isPhantom?: boolean; connect?: () => Promise<{ publicKey: { toString(): string } }> };
      solflare?: { connect?: () => Promise<void>; publicKey?: { toString(): string } };
    };
    try {
      if (provider === 'phantom' && win.solana?.isPhantom && win.solana.connect) {
        const resp = await win.solana.connect();
        setWalletAddress(resp.publicKey.toString());
        setWalletDrawerOpen(false);
        return;
      }
      if (provider === 'solflare' && win.solflare?.connect) {
        await win.solflare.connect();
        if (win.solflare.publicKey) {
          setWalletAddress(win.solflare.publicKey.toString());
          setWalletDrawerOpen(false);
          return;
        }
      }
    } catch {
      // Fallback cleanly to read-only preview address when extension declines
    }
    setWalletAddress(DEMO_SIGNER_PUBKEY);
    setWalletDrawerOpen(false);
  };

  const handleFocusTrade = () => {
    const el = document.getElementById('trade');
    if (el) {
      el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    }
  };

  return (
    <div className="min-h-screen bg-canvas text-ink flex flex-col">
      <TopBar
        activeMarket={activeMarket}
        walletAddress={walletAddress}
        walletDrawerOpen={walletDrawerOpen}
        onSelectMarket={setActiveMarketId}
        onToggleWalletDrawer={setWalletDrawerOpen}
        onConnectDemoWallet={handleConnectWallet}
        onDisconnectWallet={() => setWalletAddress(null)}
      />

      <main className="flex-1">
        {/* Band 1: 100 */}
        <HeroBand onFocusTrade={handleFocusTrade} />

        {/* Band 2: 42/58 */}
        <WorkspaceBand
          activeMarket={activeMarket}
          deskMode={deskMode}
          spotSide={spotSide}
          spotSizeUsd={spotSizeUsd}
          perpDir={perpDir}
          perpMarginUsd={perpMarginUsd}
          perpLeverage={perpLeverage}
          onSelectMarket={setActiveMarketId}
          onChangeDeskMode={setDeskMode}
          onChangeSpotSide={setSpotSide}
          onChangeSpotSize={setSpotSizeUsd}
          onChangePerpDir={setPerpDir}
          onChangePerpMargin={setPerpMarginUsd}
          onChangePerpLeverage={setPerpLeverage}
        />

        {/* Band 3: 64/36 */}
        <GaussianLabBand />

        {/* Band 4: 34/66 */}
        <PerpOracleBand />

        {/* Band 5: 25/25/25/25 */}
        <BlinksAndSpecBand />

        {/* Band 6: 50/50 */}
        <DevnetProofBand />
      </main>

      <FooterBar />
    </div>
  );
};

export default App;
