import { useCallback, useEffect, useState } from 'react';
import { Keypair } from '@solana/web3.js';

const STORAGE_KEY = 'pulsepm_devnet_burner_v1';

function loadSavedKeypair(): Keypair | null {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const arr = JSON.parse(raw) as number[];
    if (!Array.isArray(arr) || arr.length !== 64) return null;
    return Keypair.fromSecretKey(Uint8Array.from(arr));
  } catch {
    return null;
  }
}

export interface BurnerWalletState {
  keypair: Keypair | null;
  isActive: boolean;
  activate: () => Keypair;
  deactivate: () => void;
  reset: () => Keypair;
}

/**
 * 1-Click Guest Devnet Burner Wallet persisted in localStorage.
 * Lets judges test real Devnet transactions with zero wallet extension friction.
 */
export function useBurnerWallet(): BurnerWalletState {
  const [keypair, setKeypair] = useState<Keypair | null>(null);
  const [isActive, setIsActive] = useState(false);

  useEffect(() => {
    const saved = loadSavedKeypair();
    if (saved) {
      setKeypair(saved);
    }
  }, []);

  const activate = useCallback(() => {
    const existing = loadSavedKeypair();
    const kp = existing ?? Keypair.generate();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(kp.secretKey)));
    } catch {
      // ignore storage quota errors
    }
    setKeypair(kp);
    setIsActive(true);
    return kp;
  }, []);

  const deactivate = useCallback(() => {
    setIsActive(false);
  }, []);

  const reset = useCallback(() => {
    const kp = Keypair.generate();
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(Array.from(kp.secretKey)));
    } catch {
      // ignore
    }
    setKeypair(kp);
    setIsActive(true);
    return kp;
  }, []);

  return { keypair, isActive, activate, deactivate, reset };
}
