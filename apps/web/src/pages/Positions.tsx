// Positions (spec §7.10 page 2), Phase 5 = paper only. Sell / emergency buttons arrive with the
// authenticated control routes in Phase 6.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronRight, Layers, Wallet, XCircle } from 'lucide-react';
import { useState, type MouseEvent } from 'react';
import { Link } from 'react-router';
import { useControl, useHealth } from '../components/Shell';
import { useUi } from '../components/Ui';
import { RetrySellButton } from '../components/RetrySellButton';
import { DemoCard, useDemoLane } from '../components/DemoCard';
import { TradingControls } from '../components/TradingControls';
import { WalletBalances } from '../components/WalletBalances';
import { Badge, Card, EmptyState, Notice, Section, Spinner, Stat, Tabs, cx } from '../components/ui';
import { api, controlToken, type Position } from '../lib/api';
import { TokenLinks } from '../components/TokenLinks';
import { bscscan, clockTime } from '../lib/format';
import { Bnb, Pct, ProfileBadge, StatusBadge, exitLabel, holdTime, mult } from '../lib/trading';
import { MyPositions, WalletGate } from '../wallet/WalletUi';
import { useRole } from '../wallet/role';

type Book = 'all' | 'live' | 'scout';
const BOOKS: { key: Book; label: string }[] = [
  { key: 'all', label: 'All' },
  { key: 'live', label: 'Live feed' },
  { key: 'scout', label: 'Scout' },
];
const BOOK_SUB: Record<Book, string> = { all: 'all positions', live: 'from the live feed (sniper)', scout: 'Scout tokens' };

function AllPositions() {
  const bnbUsd = useHealth().data?.engine?.bnbUsd;
  // demo mode: the same page, fed by its lane instead of the real book (lanes are not streamed, so poll faster)
  const control = useControl();
  const demo = useDemoLane();
  const ready = !control.isPending; // never flash the real book before we know which one to show
  const open = useQuery({ queryKey: ['positions', 'open', demo], queryFn: () => api.positions('open', 100, 'real', demo), refetchInterval: demo ? 5_000 : 15_000, enabled: ready });
  const recent = useQuery({ queryKey: ['positions', 'all', demo], queryFn: () => api.positions(undefined, 60, 'real', demo), refetchInterval: demo ? 10_000 : 30_000, enabled: ready });
  // real money still in the market while demo mode is on: always shown
  const real = useQuery({ queryKey: ['positions', 'open', 'real'], queryFn: () => api.positions('open'), refetchInterval: 15_000, enabled: !!demo });
  const realOpen = demo ? (real.data?.positions ?? []).filter((p) => p.mode === 'LIVE') : [];
  const shadow = useQuery({ queryKey: ['positions', 'shadow'], queryFn: () => api.positions(undefined, 40, 'shadow'), refetchInterval: 30_000 });
  const pnl = useQuery({ queryKey: ['pnl', 24, 'book', demo], queryFn: () => api.pnl(24, 'real', demo), refetchInterval: 30_000, enabled: ready });

  const [book, setBook] = useState<Book>('all');
  const inBook = (p: Position) => book === 'all' || (book === 'scout') === (p.profile === 'scout');
  const openRows = (open.data?.positions ?? []).filter(inBook);
  const closed = (recent.data?.positions ?? []).filter((p) => p.status !== 'open' && inBook(p));
  const unreal = openRows.reduce((s, p) => s + p.pnlBnb, 0);
  const n = (b: Book) => (open.data?.positions ?? []).filter((p) => b === 'all' || (b === 'scout') === (p.profile === 'scout')).length;

  return (
    <>
      <Section className="pt-4">
        <Notice tone="info">
          {demo
            ? 'Demo mode: these are simulated trades on real launches (real prices, taxes and gas), not real money. Real fills would often be worse, because a real buy can trigger the dev to pull the liquidity.'
            : 'PAPER positions are simulated (real taxes, gas and pool math). LIVE positions are real: their sells are signed and sent. Close sells 100% of what is left on the next block.'}
        </Notice>
      </Section>
      <Section className="pt-3">
        <DemoCard />
        {!demo && (
          <div className="grid gap-3 pt-3 lg:grid-cols-2">
            <TradingControls book="sniper" />
            <TradingControls book="scout" />
          </div>
        )}
      </Section>
      {realOpen.length > 0 && (
        <Section className="pt-3">
          <h2 className="mb-2 text-[13px] font-semibold uppercase tracking-wide text-muted">Real positions still open</h2>
          <PositionList rows={realOpen} bnbUsd={bnbUsd} />
        </Section>
      )}
      {demo && real.isError && (
        <Section className="pt-3">
          <Notice tone="danger">Could not check for open real positions: {real.error.message}</Notice>
        </Section>
      )}
      <Section className="pt-3">
        <WalletBalances />
      </Section>
      <Section className="grid grid-cols-2 gap-3 pt-3 lg:grid-cols-4">
        <Stat label="Open" value={open.data ? openRows.length : '–'} sub={BOOK_SUB[book]} icon={<Layers />} />
        <Stat label="Open PnL" value={open.data ? <Bnb v={unreal} bnbUsd={bnbUsd} signed /> : '–'} sub="marked every block" />
        <Stat label="Realized 24 h" value={pnl.data ? <Bnb v={pnl.data.realizedBnb} bnbUsd={bnbUsd} signed /> : '–'} sub={pnl.data ? `${pnl.data.closed} closed · gas ${pnl.data.gasBnb.toFixed(6)} BNB` : ''} icon={<Wallet />} />
        <Stat label="Win rate 24 h" value={pnl.data && pnl.data.closed ? `${Math.round((pnl.data.wins / pnl.data.closed) * 100)}%` : '–'} sub={pnl.data ? `${pnl.data.wins} of ${pnl.data.closed}` : ''} />
      </Section>

      <Tabs tabs={BOOKS.map((b) => ({ key: b.key, label: `${b.label} ${open.data ? n(b.key) : ''}`.trim() }))} value={book} onChange={setBook} />
      <Section className="pt-4">
        <h2 className="mb-2 text-[13px] font-semibold uppercase tracking-wide text-muted">Open</h2>
        {open.isPending ? (
          <Spinner label="Loading positions" />
        ) : open.isError ? (
          <Notice tone="danger">Could not load positions: {open.error.message}</Notice>
        ) : openRows.length === 0 ? (
          <Card>
            <EmptyState icon={<Layers />} title="No open positions">
              {demo && book !== 'scout'
                ? 'The next simulated buy shows here, usually within minutes.'
                : book === 'scout'
                ? 'Buy a Scout token from Watch → Scout tokens. Its position shows here, with its own sell orders.'
                : 'The paper bot buys launches that pass the Safe or Relaxed rules (LP burned or locked 30+ days, no mint, not a scam template, taxes under 10%). Most launches fail them.'}
            </EmptyState>
          </Card>
        ) : (
          <PositionList rows={openRows} bnbUsd={bnbUsd} demo={demo} />
        )}
      </Section>

      <Section className="pt-6">
        <h2 className="mb-2 text-[13px] font-semibold uppercase tracking-wide text-muted">Recently closed</h2>
        {closed.length === 0 ? <p className="text-[13px] text-muted">None yet.</p> : <PositionList rows={closed} bnbUsd={bnbUsd} demo={demo} />}
      </Section>

      <Section className={cx('pt-6 pb-8', demo && 'hidden')}>
        <details>
          <summary className="mb-2 cursor-pointer text-[13px] font-semibold uppercase tracking-wide text-muted">
            Shadow lanes ({shadow.data?.positions.filter((p) => p.status === 'open').length ?? 0} open) · not real, what-ifs on skipped launches
          </summary>
          {(shadow.data?.positions.length ?? 0) === 0 ? <p className="text-[13px] text-muted">None yet.</p> : <PositionList rows={shadow.data!.positions} bnbUsd={bnbUsd} />}
        </details>
      </Section>
    </>
  );
}

function PositionList({ rows, bnbUsd, demo = null }: { rows: Position[]; bnbUsd: number | undefined; demo?: string | null }) {
  return (
    <>
      <Card flush className="hidden overflow-x-auto lg:block">
        <table className="th-table">
          <thead>
            <tr>
              <th>Symbol / opened</th>
              <th>Profile</th>
              <th className="text-right">Cost</th>
              <th className="text-right">Now</th>
              <th className="text-right">Peak</th>
              <th className="text-right">PnL</th>
              <th>TP</th>
              <th>Status</th>
              <th>Exit / held</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((p) => {
              const e = exitLabel(p.exitReason);
              return (
                <tr key={p.id}>
                  <td className="whitespace-nowrap">
                    <Link to={`/position/${p.id}`} className="block text-[13px] font-semibold text-brand hover:underline">
                      {p.symbol ?? p.token.slice(0, 10)}
                    </Link>
                    <span className="flex items-center gap-2">
                      <span className="num text-[11.5px] text-muted">{clockTime(p.openedAt)}</span>
                      <TokenLinks links={p.links} token={p.token} />
                    </span>
                  </td>
                  <td>
                    {!(demo && p.profile === demo) && <ProfileBadge profile={p.profile} exitMode={p.exitMode} />}
                    {demo && <Badge tone="info">DEMO</Badge>}
                    {p.mode === 'LIVE' && <Badge tone="danger">LIVE</Badge>}
                  </td>
                  <td className="text-right">
                    <Bnb v={p.costBnb} bnbUsd={bnbUsd} />
                  </td>
                  <td className="num text-right">{mult(p.lastMultiple)}</td>
                  <td className="num text-right">{mult(p.peakMultiple)}</td>
                  <td className="text-right">
                    <Bnb v={p.pnlBnb} bnbUsd={bnbUsd} signed />
                    <span className="block text-[11.5px]">
                      <Pct v={p.pnlPct} />
                    </span>
                  </td>
                  <td className="num">{p.profile?.startsWith('shadow-') ? p.rungsHit : `${p.rungsHit}/2`}</td>
                  <td>
                    <StatusBadge p={p} />
                  </td>
                  <td className="text-[12.5px]">
                    <span title={e.detail}>{p.status === 'open' ? `${Math.round(p.openFraction * 100)}% held` : e.label}</span>
                    <span className="block text-[11.5px] text-muted">{holdTime(p)}</span>
                    <TxLinks p={p} />
                    <CloseButton p={p} />
                    <RetrySellButton p={p} />
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
      <div className="list list-inset lg:hidden">
        {rows.map((p) => (
          <Link key={p.id} to={`/position/${p.id}`} className="list-item">
            <div className="list-body">
              <p className="list-title flex items-center gap-2">
                <span className="font-semibold">{p.symbol ?? p.token.slice(0, 10)}</span>
                <TokenLinks links={p.links} token={p.token} inLink />
                {!(demo && p.profile === demo) && <ProfileBadge profile={p.profile} exitMode={p.exitMode} />}
                    {demo && <Badge tone="info">DEMO</Badge>}
                {p.mode === 'LIVE' && <Badge tone="danger">LIVE</Badge>}
                <StatusBadge p={p} />
              </p>
              <p className="list-sub mt-1 flex flex-wrap items-center gap-x-1.5">
                <Bnb v={p.pnlBnb} bnbUsd={bnbUsd} signed /> · <Pct v={p.pnlPct} /> · now {mult(p.lastMultiple)} · {holdTime(p)}
              </p>
              {p.status !== 'open' && <p className="list-sub mt-0.5">{exitLabel(p.exitReason).label}</p>}
              <TxLinks p={p} />
              <CloseButton p={p} />
                    <RetrySellButton p={p} />
            </div>
            <ChevronRight className="list-chevron" />
          </Link>
        ))}
      </div>
    </>
  );
}

/**
 * Admin close: sell 100% of what is left (re-simulated, next block). Real-book positions only; shadow
 * lanes are analysis and follow their own exits. LIVE = a real sell through the signer.
 */
function CloseButton({ p }: { p: Position }) {
  const c = useControl();
  const demo = useDemoLane();
  const qc = useQueryClient();
  const { toast } = useUi();
  const m = useMutation({
    mutationFn: () => api.sell(p.id, 100),
    onSuccess: (r) => toast(r.ok ? `Close queued: ${r.message}` : `Not closed: ${r.message}`, r.ok ? 'success' : 'danger'),
    onError: (e: Error) => toast(`Not closed: ${e.message}`, 'danger'),
    onSettled: () => setTimeout(() => void qc.invalidateQueries({ queryKey: ['positions'] }), 1_500),
  });
  if (p.status !== 'open' || (p.profile?.startsWith('shadow-') && p.profile !== demo)) return null;
  const why = !c.data?.controlEnabled ? 'Control is off on the API' : !controlToken.get() ? 'Save the API token in Settings first' : undefined;
  const name = p.symbol ?? p.token.slice(0, 10);
  const close = (e: MouseEvent) => {
    e.preventDefault(); // the mobile row is a link
    e.stopPropagation();
    if (window.confirm(`Close ${name}: sell 100% of what is left on the next block?${p.mode === 'LIVE' ? '\n\nLIVE: this sends a real sell transaction.' : ''}`)) m.mutate();
  };
  return (
    <button type="button" title={why} className="btn btn-danger btn-xs mt-1.5" disabled={!!why || m.isPending} onClick={close}>
      <XCircle className="size-3.5" aria-hidden /> {m.isPending ? 'Closing…' : 'Close'}
    </button>
  );
}

/**
 * BscScan links for a LIVE position's buy and sells. Rendered as buttons, not <a>, because the mobile
 * row is itself a link (no nested anchors); a click opens BscScan without following the row.
 */
function TxLinks({ p }: { p: Position }) {
  if (p.mode !== 'LIVE') return null;
  const txs = [...(p.entryTx ? [{ label: 'Buy', h: p.entryTx }] : []), ...(p.exitTxs ?? []).map((h, i, a) => ({ label: a.length > 1 ? `Sell ${i + 1}` : 'Sell', h }))];
  if (!txs.length) return null;
  const open = (e: MouseEvent, h: string) => {
    e.preventDefault();
    e.stopPropagation();
    window.open(bscscan.tx(h), '_blank', 'noopener,noreferrer');
  };
  return (
    <span className="mt-1 flex flex-wrap gap-x-2 gap-y-0.5 text-[11.5px]">
      {txs.map((t) => (
        <button key={t.h} type="button" title={t.h} className="num text-brand hover:underline" onClick={(e) => open(e, t.h)}>
          {t.label} {t.h.slice(0, 8)}…{t.h.slice(-4)} ↗
        </button>
      ))}
    </span>
  );
}

/** Admin (owner wallet): the whole bot. Everyone else: only their own share, from the contract. */
export function Positions() {
  const { isAdmin } = useRole();
  if (isAdmin) return <AllPositions />;
  return (
    <Section className="pt-4 pb-8">
      <WalletGate title="Your positions" why="Connect your wallet to see your share of each trade the bot opened for you, and exit any of them yourself.">
        <MyPositions />
      </WalletGate>
    </Section>
  );
}
