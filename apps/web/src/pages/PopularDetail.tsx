// One Popular token: chart with EMA 20/50/200, RSI and MACD, its regime, the market mood and the swap card.
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft } from 'lucide-react';
import { useState } from 'react';
import { Link, useParams } from 'react-router';
import { PriceChart, fmtPrice } from '../components/market/PriceChart';
import { RegimeBadge } from '../components/market/RegimeBadge';
import { SwapCard } from '../components/market/SwapCard';
import { Card, EmptyState, Notice, Section, Spinner, Tabs } from '../components/ui';
import { api, type CandleInterval } from '../lib/api';
import { EXPLORER } from '../wallet/config';
import { SentimentCards } from './Popular';

const INTERVALS: { key: CandleInterval; label: string }[] = [
  { key: '15m', label: '15m' },
  { key: '1h', label: '1H' },
  { key: '4h', label: '4H' },
  { key: '1d', label: '1D' },
  { key: '1w', label: '1W' },
];

export function PopularDetail() {
  const { symbol = '' } = useParams();
  const [iv, setIv] = useState<CandleInterval>('4h');
  const list = useQuery({ queryKey: ['popular'], queryFn: api.popular, refetchInterval: 30_000 });
  const c = useQuery({ queryKey: ['candles', symbol, iv], queryFn: () => api.candles(symbol, iv), refetchInterval: iv === '15m' ? 30_000 : 60_000 });
  const t = list.data?.tokens.find((x) => x.symbol.toUpperCase() === symbol.toUpperCase());

  if (list.isSuccess && !t)
    return (
      <Section>
        <EmptyState title="Not a popular token">
          Pick one from the{' '}
          <Link className="underline" to="/popular">
            list
          </Link>
          .
        </EmptyState>
      </Section>
    );

  return (
    <Section className="space-y-4">
      <Link to="/popular" className="inline-flex items-center gap-1 text-[13px] text-muted hover:underline">
        <ArrowLeft size={14} /> Popular tokens
      </Link>
      {t && (
        <div className="flex flex-wrap items-end gap-x-4 gap-y-1">
          <h1 className="text-[22px] font-extrabold">{t.symbol}</h1>
          <span className="text-muted">{t.name}</span>
          <span className="num text-[20px] font-bold">{t.price == null ? '–' : `$${fmtPrice(t.price)}`}</span>
          {t.change24h != null && (
            <span className={`num font-bold ${t.change24h >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>
              {t.change24h >= 0 ? '+' : ''}
              {t.change24h.toFixed(2)}% 24 h
            </span>
          )}
          <RegimeBadge r={t.regime} />
          <a className="text-[12px] text-muted underline" href={`${EXPLORER}/token/${t.address}`} target="_blank" rel="noreferrer">
            {t.native ? 'WBNB' : 'contract'} {t.address.slice(0, 6)}…{t.address.slice(-4)}
          </a>
        </div>
      )}
      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_360px]">
        <Card title="Chart" subtitle="Candles with EMA 20 / 50 / 200, RSI 14 and MACD 12 26 9 (Binance prices)." actions={<Tabs tabs={INTERVALS} value={iv} onChange={setIv} />}>
          {c.isLoading ? <Spinner /> : c.isError || !c.data ? <Notice tone="danger">Chart data unavailable right now.</Notice> : <PriceChart candles={c.data.candles} interval={iv} />}
        </Card>
        <div className="space-y-4">{t ? <SwapCard t={t} /> : <Spinner />}</div>
      </div>
      <SentimentCards />
    </Section>
  );
}
