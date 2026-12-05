import './polyfills';
import './index.css';

import { StrictMode, useCallback, useMemo } from 'react';
import { createRoot } from 'react-dom/client';
import type { WalletError } from '@solana/wallet-adapter-base';
import { ConnectionProvider, WalletProvider } from '@solana/wallet-adapter-react';
import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom';
import { SolflareWalletAdapter } from '@solana/wallet-adapter-solflare';
import { getRpcUrl } from '@pulsepm/sdk';
import { App } from './App';

function Root() {
  const endpoint = useMemo(() => getRpcUrl(), []);
  const wallets = useMemo(
    () => [new SolflareWalletAdapter(), new PhantomWalletAdapter()],
    [],
  );

  const connectionConfig = useMemo(
    () => ({ commitment: 'confirmed' as const, disableRetryOnRateLimit: true }),
    [],
  );

  const handleWalletError = useCallback((error: WalletError) => {
    // Wallet rejection / not-ready notices are surfaced gracefully in HeaderWalletBar without console noise
    if (error.name === 'WalletConnectionError' || error.name === 'WalletNotReadyError') {
      return;
    }
  }, []);

  return (
    <ConnectionProvider endpoint={endpoint} config={connectionConfig}>
      <WalletProvider wallets={wallets} autoConnect onError={handleWalletError}>
        <App />
      </WalletProvider>
    </ConnectionProvider>
  );
}

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <Root />
  </StrictMode>,
);
