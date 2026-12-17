// On-chain state for the connected user, plus a transaction runner with toasts.
import { useQueryClient } from '@tanstack/react-query';
import { useCallback, useRef, useState } from 'react';
import { type Address, BaseError, ContractFunctionRevertedError, type Hash, zeroAddress } from 'viem';
import { useAccount, useBalance, usePublicClient, useReadContracts, useWriteContract } from 'wagmi';
import { ABI, ERC20_ABI, EXECUTOR } from './config';

const EX = EXECUTOR ?? zeroAddress;
const LOT_SCAN = 200; // newest lots read per refresh

export type UserState = ReturnType<typeof useUserState>;

export function useUserState() {
  const { address } = useAccount();
  const u = address ?? zeroAddress;
  const on = !!address && !!EXECUTOR;

  const core = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: EX, abi: ABI, functionName: 'USDT' },
      { address: EX, abi: ABI, functionName: 'MIN_WALLET_USDT' },
      { address: EX, abi: ABI, functionName: 'feePerTrade' },
      { address: EX, abi: ABI, functionName: 'paused' },
      { address: EX, abi: ABI, functionName: 'lotCount' },
      { address: EX, abi: ABI, functionName: 'accounts', args: [u] },
      { address: EX, abi: ABI, functionName: 'tradesLeft', args: [u] },
      { address: EX, abi: ABI, functionName: 'nextTradeSize', args: [u] },
      { address: EX, abi: ABI, functionName: 'claimable', args: [u] },
    ],
    query: { enabled: !!EXECUTOR, refetchInterval: 10_000 },
  });
  const [usdt, floor, fee, paused, lotCount, acct, tradesLeft, next, claimable] = core.data ?? [];

  const tok = useReadContracts({
    allowFailure: false,
    contracts: [
      { address: usdt ?? zeroAddress, abi: ERC20_ABI, functionName: 'balanceOf', args: [u] },
      { address: usdt ?? zeroAddress, abi: ERC20_ABI, functionName: 'allowance', args: [u, EX] },
    ],
    query: { enabled: on && !!usdt, refetchInterval: 10_000 },
  });
  const [usdtBal, allowance] = tok.data ?? [];
  const bnb = useBalance({ address, query: { enabled: !!address, refetchInterval: 15_000 } });

  const account = acct
    ? {
        riskBps: acct[0],
        maxTradesPerDay: acct[1],
        tradesInWindow: acct[2],
        windowStart: acct[3],
        lastBuy: acct[4],
        active: acct[5],
        gasCredit: acct[6],
        trades: acct[7],
      }
    : undefined;

  return {
    address,
    connected: on,
    loading: core.isLoading || tok.isLoading,
    error: core.error ?? tok.error,
    usdt: usdt as Address | undefined,
    floor,
    fee,
    paused,
    lotCount,
    account,
    joined: !!account && account.riskBps > 0,
    tradesLeft,
    nextSize: next?.[0],
    skip: next?.[1],
    claimable,
    usdtBal,
    allowance,
    bnb: bnb.data?.value,
  };
}

export type Position = {
  lotId: bigint;
  idx: number;
  token: Address;
  symbol: string;
  decimals: number;
  shares: bigint;
  /** undefined until read */
  tokens: bigint | undefined;
  users: number;
};

/** Open lots the user holds a share of (newest LOT_SCAN lots). */
export function usePositions(lotCount: bigint | undefined) {
  const { address } = useAccount();
  const ids: bigint[] = [];
  if (lotCount) for (let i = lotCount; i >= 1n && ids.length < LOT_SCAN; i--) ids.push(i);

  const lots = useReadContracts({
    allowFailure: true,
    contracts: ids.map((id) => ({ address: EX, abi: ABI, functionName: 'lot' as const, args: [id] as const })),
    query: { enabled: !!address && ids.length > 0, refetchInterval: 15_000 },
  });

  const mine: { lotId: bigint; idx: number; token: Address; shares: bigint; users: number }[] = [];
  lots.data?.forEach((r, k) => {
    if (r.status !== 'success' || !address) return;
    const [token, , , users, shares, open] = r.result;
    if (open === 0n) return;
    const idx = users.findIndex((x) => x.toLowerCase() === address.toLowerCase());
    if (idx < 0 || !shares[idx]) return;
    mine.push({ lotId: ids[k]!, idx, token, shares: shares[idx]!, users: users.length });
  });

  // amounts and token names in separate batches: a token with a broken symbol() must not hide the amount
  const amounts = useReadContracts({
    allowFailure: true,
    contracts: mine.map((m) => ({ address: EX, abi: ABI, functionName: 'tokensOf' as const, args: [m.lotId, BigInt(m.idx)] as const })),
    query: { enabled: mine.length > 0, refetchInterval: 15_000 },
  });
  const meta = useReadContracts({
    allowFailure: true,
    contracts: mine.flatMap((m) => [
      { address: m.token, abi: ERC20_ABI, functionName: 'symbol' as const },
      { address: m.token, abi: ERC20_ABI, functionName: 'decimals' as const },
    ]),
    query: { enabled: mine.length > 0, staleTime: Infinity },
  });

  const fresh: Position[] = mine.map((m, i) => {
    const t = amounts.data?.[i];
    const s = meta.data?.[i * 2];
    const d = meta.data?.[i * 2 + 1];
    return {
      ...m,
      tokens: t?.status === 'success' ? (t.result as bigint) : undefined,
      symbol: s?.status === 'success' && s.result ? String(s.result).slice(0, 12) : `${m.token.slice(0, 6)}…`,
      decimals: d?.status === 'success' ? Number(d.result) : 18,
    };
  });
  // A failed batch comes back as "every item failed", not as a query error (allowFailure). Treat that as
  // an outage: say so and keep the last good list, so a flaky RPC never shows "no positions".
  const allFailed = !!lots.data?.length && lots.data.every((r) => r.status === 'failure');
  const last = useRef<Position[]>([]);
  if (lots.data && !allFailed) last.current = fresh;
  const positions = allFailed ? last.current : fresh;
  const failure = allFailed ? (lots.data![0] as { error: Error }).error : null;
  return { positions, loading: lotCount === undefined || lots.isLoading || amounts.isLoading, error: lots.error ?? failure ?? amounts.error };
}

/** Readable message from a viem error (revert name, user rejection, or the short message). */
export function errText(e: unknown): string {
  if (e instanceof BaseError) {
    const rev = e.walk((x) => x instanceof ContractFunctionRevertedError);
    if (rev instanceof ContractFunctionRevertedError) {
      const n = rev.data?.errorName;
      if (n) return ERR_TEXT[n] ?? n;
    }
    if (/rejected|denied/i.test(e.shortMessage)) return 'Cancelled.';
    const d = (e as BaseError & { details?: string }).details;
    return clip(d && !/execution reverted/i.test(d) ? `${e.shortMessage.split('\n')[0]} (${d})` : e.shortMessage);
  }
  return clip((e as Error)?.message ?? String(e));
}

const clip = (t: string) => (t.length > 160 ? `${t.slice(0, 157)}…` : t);

const ERR_TEXT: Record<string, string> = {
  BadRisk: 'That risk / trade limit is not allowed.',
  MinOut: 'The price moved past your limit. Try again.',
  DeadPosition: 'This position can no longer be sold.',
  BadLot: 'Position not found.',
  NotAllowed: 'Not allowed for this wallet.',
  BadValue: 'Amount must be above 0.',
};

/** Runs a write, waits for the receipt, toasts, and refreshes every read.
 *  `phase` says what it waits for (the wallet, or the block); `cancel()` frees the page if a wallet never answers
 *  or the transaction went to another network, and a late answer from a cancelled run is ignored. */
export function useTx(toast: (m: string, tone?: 'success' | 'danger') => void) {
  const client = usePublicClient();
  const qc = useQueryClient();
  const [busy, setBusy] = useState<string | null>(null);
  const [phase, setPhase] = useState<'wallet' | 'block' | null>(null);
  const gen = useRef(0);

  const cancel = useCallback(() => {
    gen.current++;
    setBusy(null);
    setPhase(null);
  }, []);

  const run = useCallback(
    async (key: string, label: string, send: () => Promise<Hash>) => {
      const my = ++gen.current;
      const live = () => gen.current === my;
      setBusy(key);
      setPhase('wallet');
      try {
        const hash = await send();
        if (!live()) return false;
        setPhase('block');
        toast(`${label}: sent, waiting for the block…`);
        let r;
        try {
          r = await client!.waitForTransactionReceipt({ hash, timeout: 90_000 });
        } catch (e) {
          if (e instanceof Error && e.name === 'WaitForTransactionReceiptTimeoutError')
            throw new Error(`not seen on ${client!.chain?.name ?? 'this network'} after 90 s. Check that your wallet uses the same network and RPC as this page.`);
          throw e;
        }
        if (!live()) return false;
        if (r.status !== 'success') throw new Error('The transaction reverted.');
        toast(`${label}: done`, 'success');
        await qc.invalidateQueries();
        return true;
      } catch (e) {
        if (live()) toast(`${label}: ${errText(e)}`, 'danger');
        return false;
      } finally {
        if (live()) {
          setBusy(null);
          setPhase(null);
        }
      }
    },
    [client, qc, toast],
  );
  return { run, busy, phase, cancel };
}

/**
 * writeContract with our own gas limit: estimate + 30 %. A node's exact estimate can run out of gas
 * (the 63/64 rule and the 2300-gas reentrancy sentry on token / BNB transfers), and not every wallet pads it.
 */
export function useSafeWrite() {
  const client = usePublicClient();
  const { address } = useAccount();
  const { writeContractAsync } = useWriteContract();
  return useCallback(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    async (params: any): Promise<Hash> => {
      const est = await client!.estimateContractGas({ ...params, account: address });
      return writeContractAsync({ ...params, gas: (est * 13n) / 10n });
    },
    [client, address, writeContractAsync],
  );
}
