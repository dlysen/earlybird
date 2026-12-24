// A member's own manual buy: a plain PancakeSwap V2 swap of BNB for the token, signed in the member's
// wallet. It does not go through the EarlyBird contract or the bot (the contract only lets the operator
// buy), so the bot does not manage the tokens afterwards: no exits, no stop-loss. At the member's own risk.
import { BSC } from '@lh/chain';
import { useState } from 'react';
import { formatEther, formatUnits, getAddress, isAddress, parseAbi, parseEther, type Address } from 'viem';
import { useAccount, useBalance, usePublicClient, useReadContract } from 'wagmi';
import type { ScoutToken } from '../lib/api';
import { ERC20_ABI, EXPLORER } from '../wallet/config';
import { useSafeWrite, useTx } from '../wallet/hooks';
import { Button, Card, Input } from './ui';
import { useUi } from './Ui';

const ROUTER = BSC.pancakeV2.router as Address;
const WBNB = BSC.WBNB as Address;
const USDT = BSC.USDT as Address;
const ROUTER_ABI = parseAbi([
  'function getAmountsOut(uint256 amountIn, address[] path) view returns (uint256[] amounts)',
  'function swapExactETHForTokensSupportingFeeOnTransferTokens(uint256 amountOutMin, address[] path, address to, uint256 deadline) payable',
]);
/** memecoins often tax buys: the default leaves room for that; the member can change it */
const DEFAULT_SLIPPAGE = 12;
/** BNB kept back for gas when using "max" */
const GAS_KEEP = parseEther('0.0005');

export function OwnBuyCard({ t }: { t: ScoutToken }) {
  const { address } = useAccount();
  const client = usePublicClient();
  const { toast } = useUi();
  const tx = useTx((m, tone) => toast(m, tone));
  const write = useSafeWrite();
  const [bnb, setBnb] = useState('0.001');
  const [slip, setSlip] = useState(String(DEFAULT_SLIPPAGE));
  const [err, setErr] = useState('');
  const [armed, setArmed] = useState(false);
  const token = isAddress(t.token) ? (getAddress(t.token) as Address) : null;
  const bal = useBalance({ address, query: { enabled: !!address } });
  const dec = useReadContract({ address: token ?? undefined, abi: [...ERC20_ABI, ...parseAbi(['function decimals() view returns (uint8)'])], functionName: 'decimals', query: { enabled: !!token } });
  const held = useReadContract({ address: token ?? undefined, abi: ERC20_ABI, functionName: 'balanceOf', args: address ? [address] : undefined, query: { enabled: !!token && !!address, refetchInterval: 15_000 } });
  const blocked = !token ? 'Not a token address' : t.rugged ? 'Rugged: do not buy' : t.status === 'removed' ? 'Removed from Scout' : null;

  /** best of WBNB→token and WBNB→USDT→token on PancakeSwap V2 */
  const quote = async (wei: bigint): Promise<{ path: Address[]; out: bigint } | null> => {
    const paths: Address[][] = [
      [WBNB, token!],
      [WBNB, USDT, token!],
    ];
    let best: { path: Address[]; out: bigint } | null = null;
    for (const path of paths) {
      const r = await client!.readContract({ address: ROUTER, abi: ROUTER_ABI, functionName: 'getAmountsOut', args: [wei, path] }).catch(() => null);
      const out = r?.[r.length - 1];
      if (out && (!best || out > best.out)) best = { path, out };
    }
    return best;
  };

  const buy = async () => {
    setErr('');
    let wei: bigint;
    try {
      wei = parseEther(bnb.trim());
    } catch {
      return setErr('Enter an amount in BNB, e.g. 0.001');
    }
    const s = Number(slip);
    if (wei <= 0n) return setErr('Enter an amount above 0');
    if (!Number.isFinite(s) || s < 0.5 || s > 49) return setErr('Slippage must be between 0.5 and 49 %');
    if (bal.data && wei + GAS_KEEP > bal.data.value) return setErr(`Not enough BNB: you have ${Number(formatEther(bal.data.value)).toFixed(5)}; keep ~0.0005 for gas`);
    const q = await quote(wei);
    if (!q) return setErr('No PancakeSwap V2 route for this token (it may trade elsewhere). Use the PancakeSwap link.');
    const min = (q.out * BigInt(Math.round((100 - s) * 100))) / 10_000n;
    const deadline = BigInt(Math.floor(Date.now() / 1000) + 300);
    void tx.run('own-buy', `Buy ${t.symbol ?? 'token'}`, () =>
      write({ address: ROUTER, abi: ROUTER_ABI, functionName: 'swapExactETHForTokensSupportingFeeOnTransferTokens', args: [min, q.path, address!, deadline], value: wei }),
    );
  };

  const d = (dec.data as number | undefined) ?? 18;
  return (
    <Card title="Or buy it myself (not managed)" subtitle={blocked ?? 'A direct PancakeSwap swap from your own wallet. The bot does not manage these tokens.'}>
      <p className="mb-3 rounded-xl bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-700 dark:text-amber-300">
        Your own trade, not the bot&apos;s: the tokens go to your wallet and EarlyBird does not sell them for you (no take-profit, no stop-loss, no emergency exit). New tokens can lose all their value or block sells. Only buy what you can lose.
      </p>
      {held.data !== undefined && (held.data as bigint) > 0n && (
        <p className="mb-2 text-[12.5px] text-muted">
          You hold {Number(formatUnits(held.data as bigint, d)).toLocaleString(undefined, { maximumFractionDigits: 4 })} {t.symbol ?? ''}
        </p>
      )}
      {!blocked && (
        <div className="space-y-2">
          <div className="flex flex-wrap items-center gap-2">
            <Input className="w-28" inputMode="decimal" value={bnb} onChange={(e) => (setBnb(e.target.value), setErr(''), setArmed(false))} aria-label="BNB to spend" />
            <span className="text-[13px] text-muted">BNB · slippage</span>
            <Input className="w-16" inputMode="decimal" value={slip} onChange={(e) => (setSlip(e.target.value), setErr(''), setArmed(false))} aria-label="Slippage %" />
            <span className="text-[13px] text-muted">%</span>
            <Button
              variant={armed ? 'primary' : 'secondary'}
              busy={tx.busy === 'own-buy'}
              disabled={!address}
              onClick={() => {
                if (!armed) {
                  setArmed(true);
                  setTimeout(() => setArmed(false), 8_000);
                  return;
                }
                setArmed(false);
                void buy();
              }}
            >
              {armed ? 'Confirm: my risk' : 'Buy…'}
            </Button>
          </div>
          {!address && <p className="text-[12.5px] text-muted">Connect your wallet (top right) to buy.</p>}
          {err && <p className="text-[12.5px] text-rose-600 dark:text-rose-400">{err}</p>}
          <p className="text-[12px] text-muted">
            Wallet: {bal.data ? `${Number(formatEther(bal.data.value)).toFixed(5)} BNB` : '–'} ·{' '}
            <a className="hover:underline" href={`https://pancakeswap.finance/swap?outputCurrency=${t.token}&chain=bsc`} target="_blank" rel="noreferrer">
              PancakeSwap
            </a>{' '}
            ·{' '}
            <a className="hover:underline" href={`${EXPLORER}/token/${t.token}`} target="_blank" rel="noreferrer">
              BscScan
            </a>
          </p>
        </div>
      )}
    </Card>
  );
}
