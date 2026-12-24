// Admin pages: open only to the wallet set as COLD_WALLET_ADDRESS on the server.
import { ShieldAlert } from 'lucide-react';
import type { ReactNode } from 'react';
import { useAccount } from 'wagmi';
import { Card } from '../components/ui';
import { useRole } from '../wallet/role';
import { RequireWallet } from './RequireWallet';

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

export function RequireAdmin({ children }: { children: ReactNode }) {
  return (
    <RequireWallet>
      <AdminCheck>{children}</AdminCheck>
    </RequireWallet>
  );
}

function AdminCheck({ children }: { children: ReactNode }) {
  const { address } = useAccount();
  const { isAdmin, adminWallet, loading } = useRole();
  if (loading) return <p className="text-[13px] text-muted">Checking the admin wallet…</p>;
  if (isAdmin) return <>{children}</>;
  return (
    <div className="mx-auto max-w-md pt-6">
      <Card title="Admin only">
        <div className="flex items-start gap-3 text-[13.5px] text-muted">
          <ShieldAlert className="mt-0.5 size-4 shrink-0" aria-hidden />
          <p>
            {adminWallet
              ? `Settings open only for the admin wallet ${short(adminWallet)}. You are connected as ${address ? short(address) : 'another wallet'}. Your own account (approve, risk, gas credit) is under My account.`
              : 'The admin wallet is not known yet: the engine is offline or COLD_WALLET_ADDRESS is not set.'}
          </p>
        </div>
      </Card>
    </div>
  );
}
