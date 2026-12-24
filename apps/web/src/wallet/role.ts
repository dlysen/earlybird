// Who is looking. Any connected wallet is a user. The admin is ONLY the wallet set as
// COLD_WALLET_ADDRESS in the server's .env (the engine reports it in /health, so changing .env and
// restarting changes the admin; nothing is baked into the build). Admin unlocks the admin views
// (Settings, all positions, whole-bot PnL, kill switch); every write to the bot still needs the API token,
// which the API checks.
import { useQuery } from '@tanstack/react-query';
import { useAccount } from 'wagmi';
import { api } from '../lib/api';

export function useRole() {
  const { address, isConnected } = useAccount();
  const h = useQuery({ queryKey: ['health'], queryFn: api.health, refetchInterval: 15_000, retry: false });
  const adminWallet = h.data?.engine?.live?.cold ?? null;
  const isAdmin = !!address && !!adminWallet && adminWallet.toLowerCase() === address.toLowerCase();
  return { address, isConnected, isAdmin, adminWallet, loading: h.isPending };
}
