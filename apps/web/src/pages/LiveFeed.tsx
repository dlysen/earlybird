// Live feed (spec §7.10 page 1): history from MariaDB, new launches pushed over /ws by useLive().
import { useInfiniteQuery, useQuery } from '@tanstack/react-query';
import { ChevronRight, Radio } from 'lucide-react';
import { useEffect, useMemo, useState } from 'react';
import { Link } from 'react-router';
import { useHealth } from '../components/Shell';
import { TradingControls } from '../components/TradingControls';
import { Badge, Button, Card, EmptyState, Notice, Section, Spinner, Stat, cx } from '../components/ui';
import { useUi } from '../components/Ui';
import { api, type Launch, type LaunchSource, type OwnershipFilter, type SafetyFilter } from '../lib/api';
import { LP_LABEL, LP_TONE, SAFETY_BADGE, fmtUsdCompact, fmtUsdPrice, pctChange, quoteUsd, safetyOf } from '../lib/safety';
import {
  ALL_SOURCES, OWNERSHIP_FILTERS, SOURCE_LABEL, SOURCE_TONE, ago, bscscan, clockTime, fmtAmount, liquidityBnb, ownershipBadge, quoteSymbol, short,
} from '../lib/format';

const PAGE = 100;

/** Re-render every few seconds so "12s ago" stays true. */
function useNow(ms = 5000) {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), ms);
    return () => clearInterval(t);
  }, [ms]);
  return now;
}

const sum = (r: Partial<Record<LaunchSource, number>> | undefined) => Object.values(r ?? {}).reduce((a, b) => a + (b ?? 0), 0);

export function LiveFeed() {
  const [source, setSource] = useState<LaunchSource | undefined>();
  const [owner, setOwner] = useState<OwnershipFilter | undefined>(() => (localStorage.getItem('lh.feed.owner') as OwnershipFilter | null) ?? undefined);
  const pickOwner = (f: OwnershipFilter | undefined) => {
    setOwner(f);
    if (f) localStorage.setItem('lh.feed.owner', f);
    else localStorage.removeItem('lh.feed.owner');
  };
  const [safety, setSafety] = useState<SafetyFilter | undefined>(() => (localStorage.getItem('lh.feed.safety') as SafetyFilter | null) ?? undefined);
  const pickSafety = (f: SafetyFilter | undefined) => {
    setSafety(f);
    if (f) localStorage.setItem('lh.feed.safety', f);
    else localStorage.removeItem('lh.feed.safety');
  };
  const { live } = useUi();
  const health = useHealth();
  const bnbUsd = health.data?.engine?.bnbUsd;
  const now = useNow();

  const stats = useQuery({ queryKey: ['stats'], queryFn: api.stats, refetchInterval: 60_000 });
  // First page lives under ['launches', source, owner] so useLive() can prepend/patch it; older pages are appended below.
  const first = useQuery({
    queryKey: ['launches', source ?? 'all', owner ?? 'all', safety ?? 'all'],
    queryFn: () => api.launches({ source, ownership: owner, safety, limit: PAGE }),
    // A launch can load a moment before its checks are pushed; poll until fresh rows are filled in.
    refetchInterval: (q) =>
      q.state.data?.launches.some((l) => (!l.ownership || !l.checks) && Date.now() - Date.parse(l.detectedAt) < 120_000) ? 5_000 : false,
  });
  const older = useInfiniteQuery({
    queryKey: ['older', source ?? 'all', owner ?? 'all', safety ?? 'all', first.data?.launches.at(-1)?.detectedAt],
    enabled: false,
    initialPageParam: first.data?.launches.at(-1)?.detectedAt,
    queryFn: ({ pageParam }) => api.launches({ source, ownership: owner, safety, before: pageParam, limit: PAGE }),
    getNextPageParam: (last) => (last.launches.length < PAGE ? undefined : last.launches.at(-1)?.detectedAt),
  });

  const rows = useMemo(() => {
    const seen = new Set<string>();
    const out: Launch[] = [];
    for (const l of [...(first.data?.launches ?? []), ...(older.data?.pages.flatMap((p) => p.launches) ?? [])]) {
      if (seen.has(l.id)) continue;
      seen.add(l.id);
      out.push(l);
    }
    return out;
  }, [first.data, older.data]);

  const canLoadMore = (first.data?.launches.length ?? 0) >= PAGE && (older.data ? older.hasNextPage : true);
  const loadMore = () => (older.data ? older.fetchNextPage() : older.refetch());

  const last24 = stats.data?.last24h;
  const topSource = last24 ? (Object.entries(last24) as [LaunchSource, number][]).sort((a, b) => b[1] - a[1])[0] : undefined;

  return (
    <>
      <Section className="grid grid-cols-2 gap-3 pt-4 lg:grid-cols-4">
        <Stat label="Last hour" value={stats.data ? sum(stats.data.lastHour) : '–'} sub="launches passed the gates" />
        <Stat label="Last 24 h" value={stats.data ? sum(last24) : '–'} sub={topSource ? `most from ${SOURCE_LABEL[topSource[0]]}` : 'no launches yet'} />
        <Stat label="This session" value={live.liveCount} sub={live.state === 'open' ? 'pushed live' : 'stream offline'} tone={live.state === 'open' ? 'ok' : 'danger'} icon={<Radio />} />
        <Stat label="BNB price" value={bnbUsd ? `$${fmtAmount(bnbUsd, 2)}` : '–'} sub="from V2 WBNB/USDT" />
      </Section>

      <Section className="pt-3">
        <TradingControls book="sniper" />
      </Section>

      <Section className="pt-2">
        <div role="tablist" aria-label="Source" className="tabs-pills no-scrollbar pb-1 pt-1">
          <button type="button" role="tab" aria-selected={!source} className={cx(!source && 'is-active')} onClick={() => setSource(undefined)}>
            All
          </button>
          {ALL_SOURCES.filter((s) => s !== 'mempool').map((s) => (
            <button key={s} type="button" role="tab" aria-selected={source === s} className={cx(source === s && 'is-active')} onClick={() => setSource(s)}>
              {SOURCE_LABEL[s]}
              {last24?.[s] ? <span className="ml-1 opacity-60">{last24[s]}</span> : null}
            </button>
          ))}
        </div>
        <div role="tablist" aria-label="Owner" className="tabs-pills no-scrollbar pb-1 pt-1">
          {OWNERSHIP_FILTERS.map((f) => (
            <button key={f.label} type="button" role="tab" aria-selected={owner === f.value} className={cx(owner === f.value && 'is-active')} onClick={() => pickOwner(f.value)}>
              {f.label}
            </button>
          ))}
        </div>
        <div role="tablist" aria-label="Safety" className="tabs-pills no-scrollbar pb-1 pt-1">
          {SAFETY_FILTERS.map((f) => (
            <button key={f.label} type="button" role="tab" aria-selected={safety === f.value} className={cx(safety === f.value && 'is-active')} onClick={() => pickSafety(f.value)} title={f.title}>
              {f.label}
            </button>
          ))}
        </div>
      </Section>

      <Section className="pt-2 pb-8">
        {first.isPending ? (
          <Spinner label="Loading launches" />
        ) : first.isError ? (
          <Notice tone="danger">Could not load launches: {first.error.message}. Is the API running?</Notice>
        ) : rows.length === 0 ? (
          <Card>
            {owner || safety ? (
              <EmptyState icon={<Radio />} title="No launches match these filters">
                Tokens are checked at detection and again over the first hour, so a launch can move into this filter later.
              </EmptyState>
            ) : (
              <EmptyState icon={<Radio />} title="No launches yet">
                Start the engine (<code>pnpm engine</code>); every launch that passes the quote and liquidity gates shows up here as it lands.
              </EmptyState>
            )}
          </Card>
        ) : (
          <>
            {/* desktop */}
            <Card flush className="hidden overflow-x-auto lg:block">
              <table className="th-table">
                <thead>
                  <tr>
                    <th>Symbol / time</th>
                    <th>Source</th>
                    <th>Token</th>
                    <th className="text-right">Liquidity</th>
                    <th className="text-right">Price</th>
                    <th className="text-right">MCap</th>
                    <th>LP</th>
                    <th>Owner</th>
                    <th>Safety</th>
                    <th>Links</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((l) => (
                    <DesktopRow key={l.id} l={l} bnbUsd={bnbUsd} now={now} />
                  ))}
                </tbody>
              </table>
            </Card>
            {/* phones */}
            <div className="list list-inset lg:hidden">
              {rows.map((l) => (
                <MobileRow key={l.id} l={l} bnbUsd={bnbUsd} now={now} />
              ))}
            </div>
            {canLoadMore && (
              <div className="mt-4 flex justify-center">
                <Button onClick={() => void loadMore()} busy={older.isFetching}>
                  Load older
                </Button>
              </div>
            )}
          </>
        )}
      </Section>
    </>
  );
}

function Liquidity({ l, bnbUsd }: { l: Launch; bnbUsd: number | undefined }) {
  const bnb = liquidityBnb(l, bnbUsd);
  const sym = quoteSymbol(l.quote);
  const raw = l.liquidityQuote === null ? undefined : Number(BigInt(l.liquidityQuote)) / 1e18;
  if (raw === undefined) return <span className="text-muted">–</span>;
  return (
    <span className="num" title={sym === 'USDT' && bnb !== undefined ? `≈ ${fmtAmount(bnb)} BNB` : undefined}>
      {fmtAmount(raw)} <span className="text-muted">{sym}</span>
    </span>
  );
}

const SAFETY_FILTERS: { label: string; value: SafetyFilter | undefined; title: string }[] = [
  { label: 'Any safety', value: undefined, title: 'Every launch' },
  { label: 'Safe', value: 'safe', title: 'Renounced or no owner, no mint, not upgradeable, not a known scam template, LP burned or locked 30+ days' },
  { label: 'Risky', value: 'risky', title: 'Checked, but at least one rule fails' },
  { label: 'Rugged', value: 'rugged', title: 'Liquidity pulled, or the pool drained (e.g. forged tokens dumped in)' },
  { label: 'Checking', value: 'pending', title: 'Not checked yet' },
];

function usdPer(l: Launch, bnbUsd: number | undefined): number | undefined {
  return quoteUsd(quoteSymbol(l.quote), bnbUsd);
}

function mcapUsd(l: Launch, bnbUsd: number | undefined): string {
  const u = usdPer(l, bnbUsd);
  const m = l.checks?.mcapNow;
  return u !== undefined && m != null ? fmtUsdCompact(m * u) : '–';
}

function Price({ l, bnbUsd }: { l: Launch; bnbUsd: number | undefined }) {
  const c = l.checks;
  const u = usdPer(l, bnbUsd);
  if (!c || c.priceNow === null || u === undefined) return <span className="text-muted">–</span>;
  const ch = pctChange(c.priceNow, c.priceLaunch);
  const peak = pctChange(c.priceMax, c.priceLaunch);
  return (
    <span className="num whitespace-nowrap" title={`Launch ${fmtUsdPrice((c.priceLaunch ?? 0) * u)} · peak ${fmtUsdPrice((c.priceMax ?? 0) * u)}${peak !== null ? ` (${peak >= 0 ? '+' : ''}${peak.toFixed(0)}%)` : ''}`}>
      {fmtUsdPrice(c.priceNow * u)}
      {ch !== null && Math.abs(ch) >= 0.5 && (
        <span className={cx('ml-1 text-[11.5px]', ch >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400')}>
          {ch >= 0 ? '+' : ''}
          {ch.toFixed(0)}%
        </span>
      )}
    </span>
  );
}

function LpBadge({ l }: { l: Launch }) {
  const c = l.checks;
  if (!c) return <span className="text-muted">–</span>;
  const pct = (bps: number | null) => (bps === null ? '' : ` ${(bps / 100).toFixed(0)}%`);
  const title =
    c.lp === 'removed'
      ? 'Liquidity pulled by the LP holder'
      : c.lp === 'drained'
        ? c.supplyForged
          ? 'Forged tokens dumped into the pool: it holds more than the total supply'
          : 'Pool drained: BNB side fell over 90% from its peak'
      : `burned${pct(c.lpBurnedBps)} · locked${pct(c.lpLockedBps)} · dev${pct(c.lpDevBps)}`;
  return (
    <span title={title} className="whitespace-nowrap">
      <Badge tone={LP_TONE[c.lp]}>{LP_LABEL[c.lp]}</Badge>
    </span>
  );
}

function SafetyBadge({ l }: { l: Launch }) {
  const s = safetyOf(l);
  const b = SAFETY_BADGE[s.verdict];
  const title = [...s.reasons.map((r) => `✗ ${r}`), ...s.good.map((g) => `✓ ${g}`)].join('\n') || undefined;
  return (
    <span title={title} className="whitespace-nowrap">
      <Badge tone={b.tone}>{b.label}</Badge>
    </span>
  );
}

function OwnerBadge({ l, now }: { l: Launch; now: number }) {
  const b = ownershipBadge(l.ownership, l.detectedAt, now);
  return (
    <span title={b.title} className="whitespace-nowrap">
      <Badge tone={b.tone}>{b.label}</Badge>
    </span>
  );
}

/** Token symbol (from the contract; name on hover). Blank until the first check reads it. */
function Symbol({ l }: { l: Launch }) {
  const sym = l.checks?.symbol;
  if (!sym) return <span className="block text-[13px] font-semibold text-muted">…</span>;
  return (
    <span className="block max-w-[9rem] truncate text-[13px] font-semibold text-ink" title={l.checks?.name ?? undefined}>
      {sym}
    </span>
  );
}

function DesktopRow({ l, bnbUsd, now }: { l: Launch; bnbUsd: number | undefined; now: number }) {
  return (
    <tr>
      <td className="whitespace-nowrap">
        <Symbol l={l} />
        <span className="num block text-[12px]">{clockTime(l.detectedAt)}</span>
        <span className="block text-[11px] text-muted">{ago(l.detectedAt, now)}</span>
      </td>
      <td>
        <Badge tone={SOURCE_TONE[l.source]}>{SOURCE_LABEL[l.source]}</Badge>
      </td>
      <td>
        <Link to={`/launch/${encodeURIComponent(l.id)}`} className="whitespace-nowrap font-mono text-[12.5px] font-semibold text-brand hover:underline">
          {short(l.token, 8, 6)}
        </Link>
      </td>
      <td className="whitespace-nowrap text-right">
        <Liquidity l={l} bnbUsd={bnbUsd} />
      </td>
      <td className="whitespace-nowrap text-right">
        <Price l={l} bnbUsd={bnbUsd} />
      </td>
      <td className="num whitespace-nowrap text-right">{mcapUsd(l, bnbUsd)}</td>
      <td>
        <LpBadge l={l} />
      </td>
      <td>
        <OwnerBadge l={l} now={now} />
      </td>
      <td>
        <SafetyBadge l={l} />
      </td>
      <td className="whitespace-nowrap text-[12.5px]">
        <a className="text-muted hover:text-ink" href={bscscan.token(l.token)} target="_blank" rel="noreferrer">
          token
        </a>
        {l.txHash && (
          <>
            {' · '}
            <a className="text-muted hover:text-ink" href={bscscan.tx(l.txHash)} target="_blank" rel="noreferrer">
              tx
            </a>
          </>
        )}
      </td>
    </tr>
  );
}

function MobileRow({ l, bnbUsd, now }: { l: Launch; bnbUsd: number | undefined; now: number }) {
  return (
    <Link to={`/launch/${encodeURIComponent(l.id)}`} className="list-item">
      <div className="list-body">
        <p className="list-title flex items-center gap-2">
          <Badge tone={SOURCE_TONE[l.source]}>{SOURCE_LABEL[l.source]}</Badge>
          <Symbol l={l} />
          <span className="truncate font-mono text-[12px] text-muted">{short(l.token)}</span>
          <SafetyBadge l={l} />
        </p>
        <p className="list-sub mt-1 flex flex-wrap items-center gap-x-1.5">
          <Liquidity l={l} bnbUsd={bnbUsd} /> · <Price l={l} bnbUsd={bnbUsd} /> · <span className="num">mcap {mcapUsd(l, bnbUsd)}</span> · {ago(l.detectedAt, now)}
        </p>
        <p className="mt-1 flex flex-wrap gap-1">
          <OwnerBadge l={l} now={now} />
          <LpBadge l={l} />
        </p>
      </div>
      <ChevronRight className="list-chevron" />
    </Link>
  );
}
