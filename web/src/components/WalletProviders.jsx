import { useEffect, useRef } from 'react';
import { ConnectionProvider, WalletProvider } from '@solana/wallet-adapter-react';
import {
  WalletModalProvider,
  WalletMultiButton,
  useWalletModal,
} from '@solana/wallet-adapter-react-ui';
import { PhantomWalletAdapter } from '@solana/wallet-adapter-phantom';
import { SolflareWalletAdapter } from '@solana/wallet-adapter-solflare';
import '@solana/wallet-adapter-react-ui/styles.css';
import { DEVNET_ENABLED, DEVNET_RPC_URL, devnetRpcFetch } from '../devnet/config';

// Paper wallet connections retain their existing endpoint; enabled trading uses a devnet-only RPC boundary.
const endpoint = DEVNET_ENABLED
  ? DEVNET_RPC_URL
  : (import.meta.env.VITE_RPC_URL ?? 'http://127.0.0.1:8899');
const connectionConfig = DEVNET_ENABLED
  ? { commitment: 'confirmed', disableRetryOnRateLimit: true, fetch: devnetRpcFetch }
  : undefined;
const wallets = [new PhantomWalletAdapter(), new SolflareWalletAdapter()];

export default function WalletProviders({ children }) {
  return (
    <ConnectionProvider endpoint={endpoint} config={connectionConfig}>
      <WalletProvider wallets={wallets} autoConnect={!DEVNET_ENABLED}>
        <WalletModalProvider>{children}</WalletModalProvider>
      </WalletProvider>
    </ConnectionProvider>
  );
}

function AutoOpenWalletModal({ open }) {
  const { setVisible } = useWalletModal();
  const opened = useRef(false);
  useEffect(() => {
    if (open && !opened.current) {
      opened.current = true;
      setVisible(true);
    }
  }, [open, setVisible]);
  return null;
}

export function WalletPromptButton({ autoOpen = false }) {
  return (
    <WalletProviders>
      <AutoOpenWalletModal open={autoOpen} />
      <WalletMultiButton />
    </WalletProviders>
  );
}
