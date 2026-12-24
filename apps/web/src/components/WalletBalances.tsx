// Hot + cold wallet balances (LIVE). Self-contained: reads the engine health the Shell already polls,
// so it can be dropped on any page: <WalletBalances /> (grid of two cards) or <WalletBalances compact />.
import { ExternalLink, Flame, Snowflake } from 'lucide-react';
import type { ReactNode } from 'react';
import { bscscan } from '../lib/format';
import { Bnb } from '../lib/trading';
import { useHealth } from './Shell';
import { Stat } from './ui';

const short = (a: string) => `${a.slice(0, 6)}…${a.slice(-4)}`;

function Addr({ a }: { a: string }) {
  return (
    <a href={bscscan.address(a)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-[11.5px] hover:underline" title={a}>
      {short(a)} <ExternalLink className="size-3" aria-hidden />
    </a>
  );
}

/** How many LIVE buys the hot wallet still covers above its gas reserve (gas per buy not counted). */
export function tradesLeft(balance: number | null, size: number | null, reserve: number | null): number | null {
  if (balance === null || !size) return null;
  return Math.max(0, Math.floor((balance - (reserve ?? 0)) / size + 1e-9));
}

export function WalletBalances({ compact = false, className = '' }: { compact?: boolean; className?: string }) {
  const engine = useHealth().data?.engine;
  const live = engine?.live;
  const bnbUsd = engine?.bnbUsd;

  if (!live?.hot && !live?.cold) {
    return compact ? null : (
      <div className={className}>
        <Stat label="Wallets" value="–" sub={engine ? 'Set HOT_WALLET_ADDRESS / COLD_WALLET_ADDRESS in .env to see their balances' : 'engine offline'} icon={<Flame />} />
      </div>
    );
  }
  const watchOnly = !live.configured; // PAPER: balances only, the bot trades nothing from these

  const hot = live.hotBalanceBnb;
  const cold = live.coldBalanceBnb ?? null;
  const left = watchOnly ? null : tradesLeft(hot, live.sizeBnb, live.reserveBnb ?? null);
  const low = left !== null && left < 1;
  const hotSub: ReactNode = !live.hot ? (
    'HOT_WALLET_ADDRESS not set'
  ) : (
    <>
      <Addr a={live.hot} />
      {watchOnly && <span className="ml-1.5">· watch only (PAPER)</span>}
      {left !== null && (
        <span className={low ? 'ml-1.5 font-semibold text-rose-600 dark:text-rose-400' : 'ml-1.5'}>
          · {low ? 'too low to trade, top up' : `≈ ${left} trade${left === 1 ? '' : 's'} left`}
        </span>
      )}
    </>
  );
  const coldSub: ReactNode = live.cold ? (
    <>
      <Addr a={live.cold} /> <span className="ml-1.5">· profits / withdrawals</span>
    </>
  ) : (
    'not reported by this engine (rebuild)'
  );

  if (compact) {
    return (
      <div className={`flex flex-wrap items-center gap-x-4 gap-y-1 text-[12.5px] ${className}`}>
        <span className="inline-flex items-center gap-1.5">
          <Flame className="size-3.5 text-orange-500" aria-hidden /> Hot {hot === null ? '–' : <Bnb v={hot} bnbUsd={bnbUsd} />}
          {low && <span className="font-semibold text-rose-600 dark:text-rose-400">low</span>}
        </span>
        <span className="inline-flex items-center gap-1.5">
          <Snowflake className="size-3.5 text-sky-500" aria-hidden /> Cold {cold === null ? '–' : <Bnb v={cold} bnbUsd={bnbUsd} />}
        </span>
      </div>
    );
  }

  return (
    <div className={`grid grid-cols-1 gap-3 sm:grid-cols-2 ${className}`}>
      <Stat label="Hot wallet" value={hot === null ? '–' : <Bnb v={hot} bnbUsd={bnbUsd} />} sub={hotSub} tone={low ? 'danger' : 'warn'} icon={<Flame />} />
      <Stat label="Cold wallet" value={cold === null ? '–' : <Bnb v={cold} bnbUsd={bnbUsd} />} sub={coldSub} tone="info" icon={<Snowflake />} />
    </div>
  );
}
