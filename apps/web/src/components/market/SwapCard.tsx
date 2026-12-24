// Buy or sell a Popular token from the member's own wallet through EarlyBirdSwap. The member holds the tokens;
// the contract takes the platform fee (in USDT or BNB) and keeps nothing. Quotes both PancakeSwap V2 and V3.
import { useQuery } from '@tanstack/react-query';
import { useState } from 'react';
import { formatUnits, maxUint256, parseUnits, type Address } from 'viem';
import { useAccount, useBalance, useBytecode, usePublicClient, useReadContract, useWriteContract } from 'wagmi';
import type { PopularRow } from '../../lib/api';
import { ERC20_ABI, EXPLORER, SWAP } from '../../wallet/config';
import { useSafeWrite, useTx } from '../../wallet/hooks';
import { SWAP_ABI, USDT, WBNB, bestQuote, callFor, planOf, routeLabel, type Trade } from '../../wallet/popularSwap';
import { Button, Card, Input, Tabs, cx } from '../ui';
import { useUi } from '../Ui';

const GAS_KEEP = 5n * 10n ** 14n; // ~0.0005 BNB stays for gas

const fmt = (v: bigint, d: number, digits = 6) => {
  const n = Number(formatUnits(v, d));
  return n === 0 ? '0' : n < 10 ** -digits ? n.toExponential(2) : n.toLocaleString('en-US', { maximumFractionDigits: digits });
};

export function SwapCard({ t }: { t: PopularRow }) {
  const { address } = useAccount();
  const client = usePublicClient();
  const { toast } = useUi();
  const tx = useTx(toast);
  const write = useSafeWrite();
  const { writeContractAsync } = useWriteContract();
  const isBnb = t.address.toLowerCase() === WBNB.toLowerCase();
  const [side, setSide] = useState<'buy' | 'sell'>('buy');
  const [base, setBase] = useState<'USDT' | 'BNB'>('USDT');
  const [amount, setAmount] = useState('');
  const [slip, setSlip] = useState('1');
  const [err, setErr] = useState('');

  const effBase = isBnb ? 'USDT' : base;
  const tokenAddr = t.address as Address;
  // what the member pays with
  const payNative = isBnb ? side === 'sell' : side === 'buy' && effBase === 'BNB';
  const payToken: Address = side === 'buy' ? (isBnb ? USDT : effBase === 'BNB' ? WBNB : USDT) : tokenAddr;
  const payDec = side === 'buy' ? 18 : t.decimals;
  const paySym = side === 'buy' ? effBase : t.symbol;
  const getDec = side === 'buy' ? t.decimals : 18;
  const getSym = side === 'buy' ? t.symbol : effBase;

  // the address in the build must hold the contract: a swap sent to an empty address would lose the BNB
  const code = useBytecode({ address: SWAP, query: { enabled: !!SWAP, refetchInterval: 60_000 } });
  const live = !!SWAP && !!code.data && code.data !== '0x';
  const feeBps = useReadContract({ address: SWAP, abi: SWAP_ABI, functionName: 'feeBps', query: { enabled: !!SWAP } });
  const paused = useReadContract({ address: SWAP, abi: SWAP_ABI, functionName: 'paused', query: { enabled: !!SWAP } });
  const bnb = useBalance({ address, query: { enabled: !!address, refetchInterval: 15_000 } });
  const bal = useReadContract({ address: payToken, abi: ERC20_ABI, functionName: 'balanceOf', args: address ? [address] : undefined, query: { enabled: !!address && !payNative, refetchInterval: 15_000 } });
  const allow = useReadContract({ address: payToken, abi: ERC20_ABI, functionName: 'allowance', args: address && SWAP ? [address, SWAP] : undefined, query: { enabled: !!address && !!SWAP && !payNative } });
  const have = payNative ? bnb.data?.value : (bal.data as bigint | undefined);

  let amountIn: bigint | null = null;
  try {
    amountIn = amount.trim() ? parseUnits(amount.trim(), payDec) : null;
  } catch {
    amountIn = null;
  }
  const fee = Number(feeBps.data ?? 30);
  const trade: Trade | null = amountIn && amountIn > 0n ? { side, token: tokenAddr, base: effBase, amountIn } : null;
  const quote = useQuery({
    queryKey: ['popular-quote', side, tokenAddr, effBase, amountIn?.toString(), fee],
    queryFn: () => bestQuote(client!, trade!, fee),
    enabled: !!client && !!trade,
    refetchInterval: 15_000,
    staleTime: 10_000,
  });
  const q = quote.data;
  const needApprove = !payNative && amountIn != null && (allow.data as bigint | undefined) !== undefined && (allow.data as bigint) < amountIn;

  const sym = (a: Address) => (a.toLowerCase() === USDT.toLowerCase() ? 'USDT' : a.toLowerCase() === WBNB.toLowerCase() ? 'BNB' : a.toLowerCase() === tokenAddr.toLowerCase() ? t.symbol : `${a.slice(0, 6)}…`);

  const approve = () =>
    void tx.run('approve', `Approve ${paySym}`, () => writeContractAsync({ address: payToken, abi: ERC20_ABI, functionName: 'approve', args: [SWAP!, maxUint256] }));

  const swap = async () => {
    setErr('');
    if (!SWAP || !live) return setErr('The swap contract is not deployed yet.');
    if (!amountIn || amountIn <= 0n) return setErr(`Enter an amount in ${paySym}`);
    const s = Number(slip);
    if (!Number.isFinite(s) || s < 0.1 || s > 10) return setErr('Slippage must be between 0.1 and 10 %');
    if (have !== undefined && amountIn + (payNative ? GAS_KEEP : 0n) > have) return setErr(`Not enough ${paySym}${payNative ? ' (keep ~0.0005 BNB for gas)' : ''}`);
    if (payNative ? false : (bnb.data?.value ?? 0n) < GAS_KEEP / 2n) return setErr('You need a little BNB for gas');
    const fresh = await bestQuote(client!, { side, token: tokenAddr, base: effBase, amountIn }, fee);
    if (!fresh) return setErr('No PancakeSwap route returned a price. Try a smaller amount.');
    const c = callFor(fresh, amountIn, Math.round(s * 100), BigInt(Math.floor(Date.now() / 1000) + 300));
    const ok = await tx.run('swap', `${side === 'buy' ? 'Buy' : 'Sell'} ${t.symbol}`, () =>
      write({ address: SWAP, abi: SWAP_ABI, functionName: c.functionName, args: c.args, value: c.value }),
    );
    if (ok) setAmount('');
  };

  const plan = trade ? planOf(trade) : null;
  const max = () => {
    if (have === undefined) return;
    const v = payNative ? (have > GAS_KEEP ? have - GAS_KEEP : 0n) : have;
    setAmount(formatUnits(v, payDec));
  };

  return (
    <Card
      title={`Buy or sell ${t.symbol}`}
      subtitle={`From your own wallet: you hold the ${t.symbol}, not the bot. Fee ${(fee / 100).toFixed(2)}% in ${isBnb ? 'BNB' : 'USDT or BNB'}, routed through PancakeSwap V2 or V3, whichever pays more.`}
    >
      <div className="space-y-3">
        <Tabs tabs={[{ key: 'buy', label: 'Buy' }, { key: 'sell', label: 'Sell' }]} value={side} onChange={(v) => { setSide(v); setAmount(''); }} />
        {!isBnb && (
          <div className="flex items-center gap-2 text-[13px]">
            <span className="text-muted">{side === 'buy' ? 'Pay with' : 'Receive'}</span>
            {(['USDT', 'BNB'] as const).map((b) => (
              <button key={b} type="button" onClick={() => setBase(b)} className={cx('tag', base === b ? 'tone-brand' : 'tone-neutral')}>
                {b}
              </button>
            ))}
          </div>
        )}
        <div>
          <div className="mb-1 flex justify-between text-[12px] text-muted">
            <span>You pay ({paySym})</span>
            {address && have !== undefined && (
              <button type="button" className="underline" onClick={max}>
                Balance {fmt(have, payDec)}
              </button>
            )}
          </div>
          <Input inputMode="decimal" placeholder="0.0" value={amount} onChange={(e) => setAmount(e.target.value)} />
        </div>
        <div className="rounded-xl bg-surface-2 px-3 py-2.5 text-[13px]">
          {!trade ? (
            <p className="text-muted">Enter an amount to see the best route.</p>
          ) : quote.isLoading ? (
            <p className="text-muted">Finding the best route…</p>
          ) : !q ? (
            <p className="text-rose-600 dark:text-rose-400">No route returned a price for this amount.</p>
          ) : (
            <div className="space-y-1">
              <p>
                You get about <span className="num font-bold">{fmt(q.out, getDec)}</span> {getSym}
              </p>
              <p className="text-[12px] text-muted">
                Fee {fmt(q.fee, 18)} {plan?.fn === 'buy' ? (plan.tokenIn.toLowerCase() === WBNB.toLowerCase() ? 'BNB' : 'USDT') : plan?.tokenOut.toLowerCase() === WBNB.toLowerCase() ? 'BNB' : 'USDT'} · {routeLabel(q.route, sym)}
              </p>
              <p className="text-[12px] text-muted">
                Minimum after {slip}% slippage: {fmt((q.out * BigInt(10_000 - Math.round(Number(slip || '1') * 100))) / 10_000n, getDec)} {getSym}
              </p>
            </div>
          )}
        </div>
        <div className="flex items-center gap-2 text-[12.5px]">
          <span className="text-muted">Slippage %</span>
          <Input className="w-20" inputMode="decimal" value={slip} onChange={(e) => setSlip(e.target.value)} />
        </div>
        {(!SWAP || (code.isFetched && !live)) && <div className="rounded-xl bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-700 dark:text-amber-300">Quotes only: the EarlyBird swap contract is not deployed yet.</div>}
        {paused.data === true && <div className="rounded-xl bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-700 dark:text-amber-300">Swaps are paused by the admin.</div>}
        {err && <p className="text-[12.5px] text-rose-600 dark:text-rose-400">{err}</p>}
        {!address ? (
          <p className="text-[13px] text-muted">Connect your wallet to swap.</p>
        ) : needApprove ? (
          <Button className="w-full" onClick={approve} disabled={!!tx.busy || !live}>
            {tx.busy === 'approve' ? 'Approving…' : `Approve ${paySym}`}
          </Button>
        ) : (
          <Button className="w-full" onClick={() => void swap()} disabled={!!tx.busy || !live || paused.data === true || !q}>
            {tx.busy === 'swap' ? 'Swapping…' : `${side === 'buy' ? 'Buy' : 'Sell'} ${t.symbol}`}
          </Button>
        )}
        {live && SWAP && (
          <p className="text-[11.5px] text-muted">
            Contract{' '}
            <a className="underline" href={`${EXPLORER}/address/${SWAP}`} target="_blank" rel="noreferrer">
              {SWAP.slice(0, 8)}…{SWAP.slice(-6)}
            </a>
            . It never holds your tokens between trades. If a pool can only fill part of your order, the unused part comes back to you (the fee on it is not refunded).
          </p>
        )}
      </div>
    </Card>
  );
}
