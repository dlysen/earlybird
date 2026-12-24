// PnL & analytics (spec §7.10 page 6): paper results by profile and exit, and skip analytics
// (what each skip reason's launches did afterwards: reached 2x, or rugged).
import { useQuery } from '@tanstack/react-query';
import { BarChart3 } from 'lucide-react';
import { useState } from 'react';
import { useDemoLane } from '../components/DemoCard';
import { useControl, useHealth } from '../components/Shell';
import { Card, EmptyState, Notice, Section, Spinner, Stat, cx } from '../components/ui';
import { api } from '../lib/api';
import { Bnb, PROFILE_LABEL } from '../lib/trading';
import { WalletGate } from '../wallet/WalletUi';
import { MyPnl } from '../wallet/MyPnl';
import { useRole } from '../wallet/role';

const RANGES = [
  { h: 24, label: '24 h' },
  { h: 24 * 7, label: '7 days' },
  { h: 24 * 30, label: '30 days' },
];

const SKIP_TEXT: Record<string, string> = {
  'lp-removed': 'LP already pulled',
  'lp-drained': 'Pool drained',
  'lp-dev-held': 'Dev holds the LP',
  'lp-moved': 'LP moved to unknown holder',
  'lp-locked': 'LP lock under 30 days',
  'lp-partly-locked': 'LP partly locked',
  'lp-unknown': 'LP not checked',
  'scam-template': 'Known scam contract',
  'red-flag:suffix': 'Red flag: address suffix',
  'red-flag:code': 'Red flag: contract code',
  'red-flag:launcher': 'Red flag: launcher contract',
  'red-flag:token': 'Red flag: token',
  'red-flag:wallet:creator': 'Red flag: creator wallet',
  'red-flag:wallet:lp-adder': 'Red flag: LP adder wallet',
  'red-flag:wallet:funder': 'Red flag: funder wallet',
  'quote-not-bnb': 'Not BNB-quoted',
  'route-not-v2': 'V3 / Infinity pool',
  'too-old': 'Too old when checked',
  mintable: 'Dev can mint',
  'mint-function': 'Has a mint function',
  upgradeable: 'Upgradeable proxy',
  'ran-up': 'Price already ran 3x',
  'few-buyers': 'Too few real buyers yet (bait risk)',
  'bait-seeded': 'Seeded by a known bait wallet',
  'flow-unknown': 'Pool buyers not readable',
  'owner-unknown': 'Owner not checked',
  'buy-tax': 'Buy tax over 10%',
  'sell-tax': 'Sell tax over 10%',
  'round-trip': 'Round trip over 25%',
  'sim-sell': 'Sell failed (honeypot)',
  'sim-approve': 'Approve failed',
  'sim-buy': 'Buy failed',
};

function AllPnl() {
  const [hours, setHours] = useState(24);
  const bnbUsd = useHealth().data?.engine?.bnbUsd;
  const demo = useDemoLane();
  const ready = !useControl().isPending;
  const pnl = useQuery({ queryKey: ['pnl', hours, 'book', demo], queryFn: () => api.pnl(hours, 'real', demo), refetchInterval: 30_000, enabled: ready });
  const shadow = useQuery({ queryKey: ['pnl', hours, 'shadow'], queryFn: () => api.pnl(hours, 'shadow'), refetchInterval: 60_000 });
  const skips = useQuery({ queryKey: ['skips', hours], queryFn: () => api.skips(hours), refetchInterval: 60_000 });
  const d = pnl.data;

  return (
    <>
      {demo && (
        <Section className="pt-4">
          <Notice tone="info">Demo mode: these results are simulated trades, not real money. Turn it off on the Positions page.</Notice>
        </Section>
      )}
      <Section className="pt-4">
        <div role="tablist" aria-label="Range" className="tabs-pills no-scrollbar pb-1">
          {RANGES.map((r) => (
            <button key={r.h} type="button" role="tab" aria-selected={hours === r.h} className={cx(hours === r.h && 'is-active')} onClick={() => setHours(r.h)}>
              {r.label}
            </button>
          ))}
        </div>
      </Section>
      {pnl.isPending ? (
        <Spinner label="Loading PnL" />
      ) : pnl.isError ? (
        <Section className="pt-3"><Notice tone="danger">Could not load PnL: {pnl.error.message}</Notice></Section>
      ) : (
        <>
          <Section className="grid grid-cols-2 gap-3 pt-3 lg:grid-cols-4">
            <Stat label="Realized" value={<Bnb v={d!.realizedBnb} bnbUsd={bnbUsd} signed />} sub={`${d!.closed} closed, incl. gas`} />
            <Stat label="Win rate" value={d!.closed ? `${Math.round((d!.wins / d!.closed) * 100)}%` : '–'} sub={`${d!.wins} of ${d!.closed}`} />
            <Stat label="Open" value={<Bnb v={d!.unrealizedBnb} bnbUsd={bnbUsd} signed />} sub={`${d!.open} positions, marked now`} />
            <Stat label="Spent / gas" value={<Bnb v={d!.spentBnb} bnbUsd={bnbUsd} />} sub={`gas ${d!.gasBnb.toFixed(6)} BNB · avg hold ${d!.avgHoldMin === null ? '–' : `${Math.round(d!.avgHoldMin)} min`}`} />
          </Section>
          <Section className="grid gap-4 pt-4 lg:grid-cols-2">
            <GroupCard title="By profile" rows={d!.byProfile} bnbUsd={bnbUsd} label={(k) => (k === demo ? 'Demo' : (PROFILE_LABEL[k] ?? k))} />
            <GroupCard title="By exit" rows={d!.byExit} bnbUsd={bnbUsd} label={(k) => ({ 'take-profit': 'Take profit', 'stop-loss': 'Stop loss', trailing: 'Trailing', time: 'Time', emergency: 'Emergency', manual: 'Manual', recovered: 'Recovered (was trapped)', trapped: 'Trapped' })[k] ?? k} />
          </Section>
        </>
      )}
      <Section className="pt-4">
        <Card
          title="Shadow lanes"
          subtitle="The same buy and exit plan run on launches the real rules skipped. Shadow: any LP ignores the LP rules; Shadow: open also ignores mint function, upgradeable and unknown owner. Scams, rugs and honeypots are never shadowed."
          flush
        >
          {shadow.isPending ? (
            <Spinner label="Loading" />
          ) : shadow.isError ? (
            <p className="px-5 pb-5 text-[13px] text-muted">Could not load: {shadow.error.message}</p>
          ) : (
            <>
              <p className="px-5 pb-3 text-[13px] text-muted">
                {shadow.data.open} open now (<Bnb v={shadow.data.unrealizedBnb} bnbUsd={bnbUsd} signed />) · {shadow.data.closed} closed, realized{' '}
                <Bnb v={shadow.data.realizedBnb} bnbUsd={bnbUsd} signed />
              </p>
              <LaneTable rows={shadow.data.byProfile} bnbUsd={bnbUsd} />
            </>
          )}
        </Card>
      </Section>
      <Section className="pt-4 pb-8">
        <Card title="Why launches were skipped" subtitle="Deciding reason per launch, and what those launches did afterwards (from the price and LP checks)" flush>
          {skips.isPending ? (
            <Spinner label="Loading" />
          ) : skips.isError ? (
            <p className="px-5 pb-5 text-[13px] text-muted">Could not load: {skips.error.message}</p>
          ) : skips.data.evaluated === 0 ? (
            <EmptyState icon={<BarChart3 />} title="No decisions yet">Every launch check records an entry decision; they show up here.</EmptyState>
          ) : (
            <table className="th-table">
              <thead>
                <tr>
                  <th>Reason</th>
                  <th className="text-right">Launches</th>
                  <th className="text-right">Reached 2x later</th>
                  <th className="text-right">Rugged later</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td className="font-semibold">Entered (paper buy)</td>
                  <td className="num text-right">{skips.data.entered}</td>
                  <td />
                  <td />
                </tr>
                {skips.data.reasons.map((r) => (
                  <tr key={r.reason}>
                    <td>
                      {SKIP_TEXT[r.reason] ?? r.reason}
                      <span className="ml-1.5 font-mono text-[11px] text-muted">{r.reason}</span>
                    </td>
                    <td className="num text-right">{r.n}</td>
                    <td className="num text-right">{r.reached2x} <span className="text-muted">({pct(r.reached2x, r.n)})</span></td>
                    <td className="num text-right">{r.rugged} <span className="text-muted">({pct(r.rugged, r.n)})</span></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </Card>
      </Section>
    </>
  );
}

const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '–');

function LaneTable({ rows, bnbUsd }: { rows: Record<string, { n: number; wins: number; pnlBnb: number }>; bnbUsd: number | undefined }) {
  const entries = Object.entries(rows);
  if (!entries.length) return <p className="px-5 pb-5 text-[13px] text-muted">No shadow positions closed in this range yet.</p>;
  return (
    <table className="th-table">
      <thead>
        <tr>
          <th>Lane</th>
          <th className="text-right">Closed</th>
          <th className="text-right">Win rate</th>
          <th className="text-right">PnL</th>
        </tr>
      </thead>
      <tbody>
        {entries.map(([k, g]) => (
          <tr key={k}>
            <td>{PROFILE_LABEL[k] ?? k}</td>
            <td className="num text-right">{g.n}</td>
            <td className="num text-right">{pct(g.wins, g.n)}</td>
            <td className="text-right"><Bnb v={g.pnlBnb} bnbUsd={bnbUsd} signed /></td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function GroupCard({ title, rows, bnbUsd, label }: { title: string; rows: Record<string, { n: number; wins: number; pnlBnb: number }>; bnbUsd: number | undefined; label: (k: string) => string }) {
  const entries = Object.entries(rows);
  return (
    <Card title={title} flush>
      {entries.length === 0 ? (
        <p className="px-5 pb-5 text-[13px] text-muted">No closed positions in this range.</p>
      ) : (
        <table className="th-table">
          <thead>
            <tr>
              <th />
              <th className="text-right">Closed</th>
              <th className="text-right">Win rate</th>
              <th className="text-right">PnL</th>
            </tr>
          </thead>
          <tbody>
            {entries.map(([k, g]) => (
              <tr key={k}>
                <td>{label(k)}</td>
                <td className="num text-right">{g.n}</td>
                <td className="num text-right">{pct(g.wins, g.n)}</td>
                <td className="text-right"><Bnb v={g.pnlBnb} bnbUsd={bnbUsd} signed /></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </Card>
  );
}

/** Admin (owner wallet): the whole bot. Everyone else: only their own share, from the contract. */
export function PnlPage() {
  const { isAdmin } = useRole();
  if (isAdmin) return <AllPnl />;
  return (
    <Section className="pt-4 pb-8">
      <WalletGate title="Your PnL" why="Connect your wallet to see every trade the bot ran for you and what it made or lost.">
        <MyPnl />
      </WalletGate>
    </Section>
  );
}
