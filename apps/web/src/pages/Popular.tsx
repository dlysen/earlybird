// Popular tokens: the top 20 established coins on BNB Chain, to hold long term. Price and 24 h change from
// Binance, the daily trend regime, and the market's Fear & Greed. Buying happens on the token page.
import { useQuery } from '@tanstack/react-query';
import { ArrowDown, ArrowUp, ArrowUpDown } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { FearGreed } from '../components/market/FearGreed';
import { fmtPrice } from '../components/market/PriceChart';
import { REGIME_HELP, RegimeBadge } from '../components/market/RegimeBadge';
import { Card, Notice, PageHeader, Section, Spinner } from '../components/ui';
import { api, type PopularRow } from '../lib/api';

const pct = (v: number | null) =>
  v == null ? '–' : <span className={v >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}>{v >= 0 ? '+' : ''}{v.toFixed(2)}%</span>;

const vol = (v: number | null) => (v == null ? '–' : v >= 1e9 ? `$${(v / 1e9).toFixed(2)}B` : `$${(v / 1e6).toFixed(1)}M`);

export function SentimentCards() {
  const s = useQuery({ queryKey: ['sentiment'], queryFn: api.sentiment, refetchInterval: 5 * 60_000 });
  return (
    <div className="grid gap-4 md:grid-cols-2">
      <Card title="Fear & Greed" subtitle="Crypto market mood today (alternative.me). Extreme fear has often been a better time to buy than extreme greed.">
        {s.isLoading ? <Spinner /> : <FearGreed s={s.data?.fearGreed ?? null} />}
      </Card>
      <Card title="Market regime" subtitle={`Bitcoin's daily trend leads the market. ${REGIME_HELP}`}>
        {s.isLoading ? (
          <Spinner />
        ) : s.data?.btcRegime ? (
          <div className="flex items-center gap-3">
            <RegimeBadge r={s.data.btcRegime.regime} />
            <div className="text-[12.5px] text-muted">
              <p className="num">BTC {fmtPrice(s.data.btcRegime.price)} · EMA50 {fmtPrice(s.data.btcRegime.ema50)} · EMA200 {fmtPrice(s.data.btcRegime.ema200)}</p>
              <p>EMA50 {s.data.btcRegime.ema50Slope >= 0 ? 'rising' : 'falling'} {(Math.abs(s.data.btcRegime.ema50Slope) * 100).toFixed(1)}% over 10 days</p>
            </div>
          </div>
        ) : (
          <p className="text-[13px] text-muted">Regime unavailable right now.</p>
        )}
      </Card>
    </div>
  );
}

type SortKey = 'rank' | 'price' | 'change24h' | 'volume24h';

/** Click a header: highest first, click again: lowest first, a third time: back to the default order. */
function SortTh({ k, sort, onSort, children, className }: { k: SortKey; sort: { key: SortKey; desc: boolean }; onSort: (k: SortKey) => void; children: string; className?: string }) {
  const on = sort.key === k;
  const Icon = !on ? ArrowUpDown : sort.desc ? ArrowDown : ArrowUp;
  return (
    <th className={className} aria-sort={on ? (sort.desc ? 'descending' : 'ascending') : 'none'}>
      <button type="button" onClick={() => onSort(k)} className={`inline-flex items-center gap-1 uppercase ${on ? 'text-ink' : ''}`}>
        {children}
        <Icon size={12} className={on ? '' : 'opacity-40'} />
      </button>
    </th>
  );
}

export function Popular() {
  const q = useQuery({ queryKey: ['popular'], queryFn: api.popular, refetchInterval: 30_000 });
  const [sort, setSort] = useState<{ key: SortKey; desc: boolean }>({ key: 'rank', desc: false });
  const onSort = (k: SortKey) =>
    setSort((s) => (s.key !== k ? { key: k, desc: true } : s.desc ? { key: k, desc: false } : { key: 'rank', desc: false }));
  const rows = (q.data?.tokens ?? []).map((t, i) => ({ t, rank: i + 1 }));
  if (sort.key !== 'rank') {
    const key = sort.key;
    rows.sort((a, b) => {
      const x = a.t[key];
      const y = b.t[key];
      if (x == null) return 1; // missing values always last
      if (y == null) return -1;
      return sort.desc ? y - x : x - y;
    });
  }
  return (
    <>
      <PageHeader description="Established coins to hold, not launches to flip. Buy them from your own wallet through PancakeSwap: you hold the tokens; EarlyBird takes a small fee per swap." />
      <Section className="space-y-4">
        <SentimentCards />
        {q.isError && <Notice tone="danger">Prices unavailable right now. Try again in a minute.</Notice>}
        <Card title="Top 20 on BNB Chain" subtitle="Price and 24 h change from Binance; the regime is each coin's daily trend." flush>
          {q.isLoading ? (
            <div className="card-body">
              <Spinner />
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="th-table">
                <thead>
                  <tr>
                    <th>#</th>
                    <th>Token</th>
                    <SortTh k="price" sort={sort} onSort={onSort} className="text-right">Price</SortTh>
                    <SortTh k="change24h" sort={sort} onSort={onSort} className="text-right">24 h</SortTh>
                    <SortTh k="volume24h" sort={sort} onSort={onSort} className="hidden text-right md:table-cell">Volume 24 h</SortTh>
                    <th>Regime</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map(({ t, rank }: { t: PopularRow; rank: number }) => (
                    <tr key={t.symbol}>
                      <td className="text-muted">{rank}</td>
                      <td>
                        <Link to={`/popular/${t.symbol}`} className="font-bold hover:underline">
                          {t.symbol}
                        </Link>
                        <span className="ml-2 text-[12px] text-muted">{t.name}</span>
                      </td>
                      <td className="num text-right">{t.price == null ? '–' : `$${fmtPrice(t.price)}`}</td>
                      <td className="num text-right">{pct(t.change24h)}</td>
                      <td className="num hidden text-right md:table-cell">{vol(t.volume24h)}</td>
                      <td>
                        <RegimeBadge r={t.regime} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Card>
        <p className="px-1 text-[12px] text-muted">Not financial advice. Prices move; established coins can still fall a long way.</p>
      </Section>
    </>
  );
}
