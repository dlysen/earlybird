// The connected user's own trade history and PnL, read from the EarlyBird contract's events:
// Joined (USDT in), Paid / PayoutDeferred (USDT out), Abandoned (written off), Bought (which token).
import { useQuery } from '@tanstack/react-query';
import { type Address, createPublicClient, getAddress, http, parseEventLogs, type PublicClient } from 'viem';
import { useAccount, usePublicClient } from 'wagmi';
import { Badge, Card, EmptyState, Notice, Spinner, Stat } from '../components/ui';
import { api } from '../lib/api';
import { ABI, CHAIN, CHAIN_ID, EXECUTOR, EXPLORER } from './config';
import { errText, usePositions, useUserState } from './hooks';
import { fmt, short } from './math';

const env = import.meta.env;
/** First block to read events from (the executor's deploy block). Public BSC RPCs cap log ranges, so set it. */
const FROM_BLOCK = BigInt((env.VITE_EXECUTOR_FROM_BLOCK as string | undefined) || '0');
/**
 * eth_getLogs needs an RPC that allows it: bsc-dataseed refuses every range and thirdweb (viem's default)
 * caps the response, so mainnet reads logs from publicnode (CORS open, ranges up to ~5000 blocks).
 * Public nodes keep only ~37 h of logs; older history needs a server-side index.
 */
const LOGS_RPC = (env.VITE_LOGS_RPC_URL as string | undefined) || (CHAIN_ID === 56 ? 'https://bsc-rpc.publicnode.com' : undefined);
const LOG_CHUNK = 4_000n;
const logsClient: PublicClient | undefined = LOGS_RPC ? (createPublicClient({ chain: CHAIN, transport: http(LOGS_RPC) }) as PublicClient) : undefined;

/** Every executor log since the deploy block, read in chunks and cached for the session (new blocks only after the first read). */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const cache = { to: FROM_BLOCK - 1n, logs: [] as { eventName: string; args: any; transactionHash: `0x${string}` }[] };
async function executorLogs(client: PublicClient) {
  const head = await client.getBlockNumber({ cacheTime: 0 });
  for (let from = cache.to + 1n; from <= head; from += LOG_CHUNK) {
    const to = from + LOG_CHUNK - 1n < head ? from + LOG_CHUNK - 1n : head;
    const raw = await client.getLogs({ address: EXECUTOR!, fromBlock: from, toBlock: to });
    cache.logs.push(...(parseEventLogs({ abi: ABI, logs: raw, strict: false }) as unknown as typeof cache.logs));
    cache.to = to;
  }
  return cache.logs;
}

export type LotRow = {
  lotId: bigint;
  token?: Address;
  usdtIn: bigint;
  usdtOut: bigint;
  deferred: bigint;
  abandoned: boolean;
  joinedTx: `0x${string}`;
};

export function useMyHistory() {
  const { address } = useAccount();
  const client = usePublicClient();
  return useQuery({
    queryKey: ['eb-history', EXECUTOR, address],
    enabled: !!address && !!client && !!EXECUTOR,
    refetchInterval: 30_000,
    queryFn: async (): Promise<LotRow[]> => {
      // mainnet: the engine's event index via the API (public RPCs keep only ~37 h of logs)
      if (CHAIN_ID !== 31337) {
        const h = await api.userHistory(address!, CHAIN_ID);
        return h.lots.map((l) => ({
          lotId: BigInt(l.lotId),
          token: l.token ? getAddress(l.token) : undefined,
          usdtIn: BigInt(l.usdtIn),
          usdtOut: BigInt(l.usdtOut),
          deferred: BigInt(l.deferred),
          abandoned: l.abandoned,
          joinedTx: l.joinedTx as `0x${string}`,
        }));
      }
      // local test node: read the chain directly (anvil keeps every log)
      const all = await executorLogs((logsClient ?? client) as PublicClient);
      const me = address!.toLowerCase();
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const mine = (name: string) => all.filter((l) => l.eventName === name && String((l.args as any).user ?? '').toLowerCase() === me) as any[];
      const [joined, paid, deferred, abandoned] = [mine('Joined'), mine('Paid'), mine('PayoutDeferred'), mine('Abandoned')];
      const rows = new Map<bigint, LotRow>();
      for (const e of joined) {
        const id = e.args.lotId!;
        const r = rows.get(id) ?? { lotId: id, usdtIn: 0n, usdtOut: 0n, deferred: 0n, abandoned: false, joinedTx: e.transactionHash };
        r.usdtIn += e.args.usdtIn ?? 0n;
        rows.set(id, r);
      }
      for (const e of paid) {
        const r = rows.get(e.args.lotId!);
        if (r) r.usdtOut += e.args.usdt ?? 0n;
      }
      for (const e of deferred) {
        const r = rows.get(e.args.lotId!);
        if (r) {
          r.usdtOut += e.args.usdt ?? 0n;
          r.deferred += e.args.usdt ?? 0n;
        }
      }
      for (const e of abandoned) {
        const r = rows.get(e.args.lotId!);
        if (r) r.abandoned = true;
      }
      const ids = [...rows.keys()];
      if (ids.length) {
        const want = new Set(ids);
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const bought = all.filter((l) => l.eventName === 'Bought' && want.has((l.args as any).lotId)) as any[];
        for (const e of bought) {
          const r = rows.get(e.args.lotId!);
          if (r && e.args.token) r.token = getAddress(e.args.token);
        }
      }
      return [...rows.values()].sort((a, b) => (a.lotId < b.lotId ? 1 : -1));
    },
  });
}

const signed = (v: bigint) => `${v > 0n ? '+' : v < 0n ? '−' : ''}${fmt(v < 0n ? -v : v, 18, 2)}`;

export function MyPnl() {
  const h = useMyHistory();
  const s = useUserState();
  const { positions } = usePositions(s.lotCount);
  const open = new Set(positions.map((p) => p.lotId));
  const rows = h.data ?? [];
  const closed = rows.filter((r) => !open.has(r.lotId));
  const realized = closed.reduce((a, r) => a + (r.usdtOut - r.usdtIn), 0n);
  const wins = closed.filter((r) => r.usdtOut > r.usdtIn).length;
  const invested = closed.reduce((a, r) => a + r.usdtIn, 0n);
  const openIn = rows.filter((r) => open.has(r.lotId)).reduce((a, r) => a + r.usdtIn, 0n);

  return (
    <div className="space-y-3">
      {h.error && <Notice tone="danger">Could not read your trades: {errText(h.error)}</Notice>}
      <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
        <Stat label="Realized PnL" value={`${signed(realized)} USDT`} sub={`${closed.length} closed trades`} tone={realized >= 0n ? 'ok' : 'danger'} />
        <Stat label="Win rate" value={closed.length ? `${Math.round((wins / closed.length) * 100)}%` : '—'} sub={`${wins} won · ${closed.length - wins} lost`} />
        <Stat label="Closed volume" value={`${fmt(invested, 18, 2)} USDT`} sub="USDT the bot used for you" />
        <Stat label="Open" value={`${open.size}`} sub={`${fmt(openIn, 18, 2)} USDT in open trades`} />
      </div>
      <Card title="My trades" subtitle="Each pooled trade you joined: what went in, what came back. Updated every 30 s.">
        {h.isLoading ? (
          <Spinner label="Reading your trades" />
        ) : rows.length === 0 ? (
          <EmptyState title="No trades yet">When the bot buys a launch for you, it shows here with its result.</EmptyState>
        ) : (
          <div className="overflow-x-auto">
            <table className="table w-full text-[13px]">
              <thead>
                <tr>
                  <th className="text-left">Trade</th>
                  <th className="text-left">Token</th>
                  <th className="text-right">In</th>
                  <th className="text-right">Out</th>
                  <th className="text-right">PnL</th>
                  <th className="text-right">Status</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => {
                  const isOpen = open.has(r.lotId);
                  const pnl = r.usdtOut - r.usdtIn;
                  return (
                    <tr key={r.lotId.toString()}>
                      <td>
                        <a className="link num" href={`${EXPLORER}/tx/${r.joinedTx}`} target="_blank" rel="noreferrer">
                          #{r.lotId.toString()}
                        </a>
                      </td>
                      <td className="num">
                        {r.token ? (
                          <a className="link" href={`${EXPLORER}/token/${r.token}`} target="_blank" rel="noreferrer">
                            {short(r.token)}
                          </a>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="num text-right">{fmt(r.usdtIn, 18, 2)}</td>
                      <td className="num text-right">{fmt(r.usdtOut, 18, 2)}</td>
                      <td className={`num text-right ${isOpen ? 'text-muted' : pnl >= 0n ? 'text-emerald-500' : 'text-rose-500'}`}>{isOpen ? '—' : signed(pnl)}</td>
                      <td className="text-right">
                        {r.abandoned ? (
                          <Badge tone="danger">Written off</Badge>
                        ) : isOpen ? (
                          <Badge tone="info">Open</Badge>
                        ) : r.deferred > 0n ? (
                          <Badge tone="warn">To claim</Badge>
                        ) : (
                          <Badge tone="ok">Closed</Badge>
                        )}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </Card>
    </div>
  );
}
