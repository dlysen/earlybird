// Private pages: a connected wallet (on the right chain) is required before the page renders.
// Live feed and Scout stay public. This is a dashboard gate, not server-side auth: the API's read
// routes are still open on the LAN, and every write to the bot still needs the API token.
import { Lock } from 'lucide-react';
import type { ReactNode } from 'react';
import { useAccount, useChainId } from 'wagmi';
import { Card } from '../components/ui';
import { CHAIN } from '../wallet/config';
import { ConnectButton, WrongChain } from '../wallet/WalletUi';

export function RequireWallet({ children }: { children: ReactNode }) {
  const { isConnected, isConnecting, isReconnecting } = useAccount();
  const chainId = useChainId();
  if (isConnecting || isReconnecting) return <p className="text-[13px] text-muted">Checking your wallet…</p>;
  if (!isConnected)
    return (
      <div className="mx-auto max-w-md pt-6">
        <Card title="Connect your wallet">
          <div className="mb-4 flex items-start gap-3 text-[13.5px] text-muted">
            <Lock className="mt-0.5 size-4 shrink-0" aria-hidden />
            <p>This page is for EarlyBird members. Connect your wallet on {CHAIN.name} to open it. The Live feed and Scout tokens stay open to everyone.</p>
          </div>
          <ConnectButton />
        </Card>
      </div>
    );
  if (chainId !== CHAIN.id) return <WrongChain />;
  return <>{children}</>;
}
