// One paper position: numbers, exit plan progress and its trades.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, Siren } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useRole } from '../wallet/role';
import { useControl, useHealth } from '../components/Shell';
import { useUi } from '../components/Ui';
import { Badge, Card, Notice, Section, Spinner } from '../components/ui';
import { useDemoLane } from '../components/DemoCard';
import { RetrySellButton } from '../components/RetrySellButton';
import { api, controlToken, DEMO_LANE_LABEL, type DemoLane, type Position, type SellOrder, type SellOrderIn } from '../lib/api';
import { TokenLinks } from '../components/TokenLinks';
import { bscscan } from '../lib/format';
import { Bnb, Pct, ProfileBadge, StatusBadge, exitLabel, holdTime, mult } from '../lib/trading';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[130px_1fr] gap-3 border-b border-line/70 py-2.5 last:border-b-0">
      <dt className="text-[12.5px] font-semibold text-muted">{label}</dt>
      <dd className="min-w-0 break-all text-[13.5px]">{children}</dd>
    </div>
  );
}

export function PositionDetail() {
  const { id = '' } = useParams();
  const { isAdmin } = useRole();
  const demo = useDemoLane();
  const q = useQuery({ queryKey: ['position', id], queryFn: () => api.position(id), refetchInterval: 10_000 });
  const bnbUsd = useHealth().data?.engine?.bnbUsd;
  if (q.isPending) return <Spinner label="Loading position" />;
  if (q.isError) return <Section className="pt-4"><Notice tone="danger">Could not load: {q.error.message}</Notice></Section>;
  const p = q.data.position;
  const e = exitLabel(p.exitReason);
  return (
    <>
      <Section className="flex flex-wrap items-center gap-2 pt-4">
        <Link to="/positions" className="btn btn-ghost btn-sm">
          <ArrowLeft /> Positions
        </Link>
        <span className="text-[15px] font-semibold">{p.symbol ?? p.token}</span>
        <TokenLinks links={p.links} token={p.token} />
        <ProfileBadge profile={p.profile} exitMode={p.exitMode} />
        <StatusBadge p={p} />
        <Badge tone={p.mode === 'LIVE' ? 'danger' : 'neutral'}>{p.mode}</Badge>
      </Section>
      <Section className="grid gap-4 pt-3 pb-8 lg:grid-cols-[1fr_1.2fr]">
        <Card title="Position">
          <dl>
            <Row label="Token">
              <a className="font-mono text-[12.5px] text-brand hover:underline" href={bscscan.token(p.token)} target="_blank" rel="noreferrer">{p.token}</a>
            </Row>
            {p.launchId && (
              <Row label="Launch">
                <Link className="text-brand hover:underline" to={`/launch/${encodeURIComponent(p.launchId)}`}>safety checks & price</Link>
              </Row>
            )}
            <Row label="Cost"><Bnb v={p.costBnb} bnbUsd={bnbUsd} /></Row>
            <Row label="Proceeds"><Bnb v={p.proceedsBnb} bnbUsd={bnbUsd} /></Row>
            <Row label="Gas"><Bnb v={p.gasBnb} bnbUsd={bnbUsd} /></Row>
            <Row label="PnL">
              <Bnb v={p.pnlBnb} bnbUsd={bnbUsd} signed /> <Pct v={p.pnlPct} />
            </Row>
            <Row label="Now / peak">{mult(p.lastMultiple)} / {mult(p.peakMultiple)}</Row>
            <Row label="Held">{Math.round(p.openFraction * 100)}% · {holdTime(p)}</Row>
            <Row label="Taxes">buy {(p.buyTaxBps ?? 0) / 100}% · sell {(p.sellTaxBps ?? 0) / 100}%</Row>
            {p.profile === 'scout' && p.exitMode !== 'auto' ? (
              <Row label="Exits">manual: you sell; only the emergency exits run on their own</Row>
            ) : (
              <Row label="Take profit">{p.profile && p.profile in DEMO_LANE_LABEL ? DEMO_LANE_LABEL[p.profile as DemoLane] : <>{p.rungsHit} of 2 rungs (50% at 2x, 25% at 4x, rest trails 30%)</>}</Row>
            )}
            {p.status !== 'open' && (
              <Row label="Exit">
                {e.label}
                {e.detail && <span className="text-muted"> · {e.detail}</span>}
              </Row>
            )}
          </dl>
        </Card>
        {!isAdmin && (
          <Card title="Managed by the bot" className="lg:col-span-2">
            <p className="text-[13px] text-muted">
              The bot runs this position's exits. A buy you asked for is its own position; on a live-feed buy shared by several members the amounts are the whole trade. To leave early, use{' '}
              <b>Exit</b> on your position in <Link to="/positions" className="font-medium underline">Positions</Link>; your payout goes straight to your wallet.
            </p>
          </Card>
        )}
        {isAdmin && p.status === 'open' && (!p.profile?.startsWith('shadow-') || p.profile === demo) && <Actions p={p} />}
        {isAdmin && p.profile === 'scout' && <SellOrdersCard p={p} />}
        {isAdmin && p.status === 'open' && p.profile === 'scout' && <ExitModeCard p={p} />}
        {p.status === 'trapped' && !p.profile?.startsWith('shadow-') && (
          <div className="pt-2">
            <RetrySellButton p={p} className="btn btn-ghost btn-sm" />
          </div>
        )}
        <Card title="Trades" flush>
          <table className="th-table">
            <thead>
              <tr>
                <th>Time</th>
                <th>Side</th>
                <th className="text-right">BNB</th>
                <th className="text-right">Multiple</th>
                <th>Why</th>
              </tr>
            </thead>
            <tbody>
              {q.data.trades.map((t) => (
                <tr key={t.id}>
                  <td className="num whitespace-nowrap text-[12.5px]">{new Date(t.at).toLocaleTimeString()}</td>
                  <td>
                    <Badge tone={t.side === 'buy' ? 'info' : 'neutral'}>{t.side === 'buy' ? 'Buy' : 'Sell'}</Badge>
                  </td>
                  <td className="text-right">
                    <Bnb v={t.quoteBnb} bnbUsd={bnbUsd} />
                    <span className="block text-[11px] text-muted">gas {t.gasBnb.toFixed(7)}</span>
                  </td>
                  <td className="num text-right">{mult(t.multiple)}</td>
                  <td className="text-[12.5px]">
                    {exitLabel(t.reason).label}
                    {t.detail && <span className="block text-[11.5px] text-muted">{t.detail}</span>}
                    {t.txHash && (
                      <a href={bscscan.tx(t.txHash)} target="_blank" rel="noreferrer" className="num block text-[11.5px] text-brand hover:underline">
                        tx {t.txHash.slice(0, 10)}…{t.txHash.slice(-6)}
                      </a>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </Card>
      </Section>
    </>
  );
}

/** Manual exits: the engine re-simulates the sell and fills it on the next block (LIVE: a real sell tx). */
function Actions({ p }: { p: Position }) {
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const m = useMutation({
    mutationFn: (a: { pct: number; emergency: boolean }) => (a.emergency ? api.emergency(p.id) : api.sell(p.id, a.pct)),
    onSuccess: (r) => toast(r.ok ? `Sell queued: ${r.message}` : `Not sold: ${r.message}`, r.ok ? 'success' : 'danger'),
    onError: (e: Error) => toast(`Not sold: ${e.message}`, 'danger'),
    onSettled: () => {
      setTimeout(() => void qc.invalidateQueries({ queryKey: ['position', p.id] }), 1_500);
      void qc.invalidateQueries({ queryKey: ['positions'] });
    },
  });
  const why = !c.data?.controlEnabled ? 'Control is off on the API (API_TOKEN not set)' : !controlToken.get() ? 'Save the API token in Settings first' : null;
  const name = p.symbol ?? p.token.slice(0, 10);
  const go = (pct: number, emergency = false) => {
    const q = emergency
      ? `EMERGENCY: sell all of ${name} on the next block, without re-simulating?`
      : `Sell ${pct}% of what is left of ${name}? (${p.mode === 'LIVE' ? 'LIVE: a real sell transaction' : 'paper'})`;
    if (window.confirm(q)) m.mutate({ pct, emergency });
  };
  return (
    <Card title="Sell" subtitle={why ?? (p.mode === 'LIVE' ? 'LIVE: real sell transactions through the signer.' : 'Paper sells: re-simulated first, filled at the next block’s reserves.')} className="lg:col-span-2">
      <div className="flex flex-wrap gap-2">
        {[25, 50, 100].map((pct) => (
          <button key={pct} type="button" className="btn btn-neutral btn-sm" disabled={!!why || m.isPending} onClick={() => go(pct)}>
            Sell {pct}%
          </button>
        ))}
        <button type="button" className="btn btn-danger btn-sm" disabled={!!why || m.isPending} onClick={() => go(100, true)}>
          <Siren /> Emergency
        </button>
      </div>
    </Card>
  );
}

/** Scout positions: switch who runs the exits (audited; the engine applies it on the next block). */
const UNIT_MIN = { min: 1, h: 60, d: 1440 } as const;
const price = (v: number) => (v >= 1 ? `$${v.toLocaleString(undefined, { maximumFractionDigits: 4 })}` : `$${v.toPrecision(4)}`);

function orderLabel(o: SellOrder): string {
  const what =
    o.kind === 'time'
      ? `at ${new Date(o.atMs).toLocaleString()}`
      : o.kind === 'gain'
        ? o.gainPct > 0
          ? `up ${o.gainPct}% (${(1 + o.gainPct / 100).toFixed(2)}x)`
          : `down ${-o.gainPct}% (stop, ${(1 + o.gainPct / 100).toFixed(2)}x)`
        : `price ${o.dir} ${price(o.priceUsd)}`;
  return `Sell ${o.sellPct}% ${what}`;
}

/**
 * The owner's own sell orders on a Scout position (docs/scout.md): after a time, at a % gain (or a % loss
 * as a stop), or when the price per token crosses a level. Checked every block, in either exit mode;
 * each order fires once and sells its % of what is still open.
 */
function SellOrdersCard({ p }: { p: Position }) {
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const [kind, setKind] = useState<SellOrderIn['kind']>('gain');
  const [dur, setDur] = useState('24');
  const [unit, setUnit] = useState<keyof typeof UNIT_MIN>('h');
  const [gain, setGain] = useState('100');
  const [px, setPx] = useState('');
  const [dir, setDir] = useState<'above' | 'below'>('above');
  const [pct, setPct] = useState('50');
  const why = !c.data?.controlEnabled ? 'Control is off on the API (API_TOKEN not set)' : !controlToken.get() ? 'Save the API token in Settings first' : null;
  const done = {
    onError: (e: Error) => toast(e.message, 'danger'),
    onSettled: () => setTimeout(() => void qc.invalidateQueries({ queryKey: ['position', p.id] }), 800),
  };
  const add = useMutation({ mutationFn: (o: SellOrderIn) => api.sellOrderAdd(p.id, o), onSuccess: (r) => toast(r.ok ? 'Sell order added' : r.message, r.ok ? 'success' : 'danger'), ...done });
  const cancel = useMutation({ mutationFn: (id: string) => api.sellOrderCancel(p.id, id), onSuccess: (r) => toast(r.ok ? 'Sell order cancelled' : r.message, r.ok ? 'success' : 'danger'), ...done });
  const sellPct = Math.round(Number(pct));
  const order: SellOrderIn | null = !(sellPct >= 1 && sellPct <= 100)
    ? null
    : kind === 'time'
      ? Number(dur) > 0
        ? { kind, afterMin: Math.max(1, Math.round(Number(dur) * UNIT_MIN[unit])), sellPct }
        : null
      : kind === 'gain'
        ? Number(gain) !== 0 && Number(gain) >= -95 && Number.isFinite(Number(gain))
          ? { kind, gainPct: Number(gain), sellPct }
          : null
        : Number(px) > 0
          ? { kind, priceUsd: Number(px), dir, sellPct }
          : null;
  const orders = [...(p.sellOrders ?? [])].sort((a, b) => Number(b.status === 'active') - Number(a.status === 'active') || b.createdAt - a.createdAt);
  const open = p.status === 'open';
  return (
    <Card
      title="Sell orders"
      subtitle={
        why ??
        `Your own exits for this position: after a time, at a % gain (negative = stop), or at a price. Checked every block, in manual and auto mode; each fires once and sells its % of what is left.`
      }
      className="lg:col-span-2"
    >
      <p className="mb-3 text-[12.5px] text-muted">
        Now: {p.lastMultiple !== null ? `${p.lastMultiple.toFixed(2)}x` : '–'}
        {p.priceUsd ? ` · ${price(p.priceUsd)} per token` : ''}
      </p>
      {orders.length > 0 && (
        <ul className="mb-3 space-y-1.5 text-[13px]">
          {orders.map((o) => (
            <li key={o.id} className="flex flex-wrap items-center gap-2">
              <Badge tone={o.status === 'active' ? 'info' : o.status === 'done' ? 'ok' : 'neutral'}>{o.status === 'done' ? 'fired' : o.status}</Badge>
              <span className={o.status === 'cancelled' ? 'text-muted line-through' : undefined}>{orderLabel(o)}</span>
              {o.firedAt && <span className="text-[11.5px] text-muted">{new Date(o.firedAt).toLocaleString()}</span>}
              {o.status === 'active' && open && (
                <button type="button" className="btn btn-ghost btn-sm" disabled={!!why || cancel.isPending} onClick={() => cancel.mutate(o.id)}>
                  Cancel
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
      {open && (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (order && !why) add.mutate(order);
          }}
        >
          <span className="text-[13px]">Sell</span>
          <input className="input w-16" inputMode="numeric" value={pct} onChange={(e) => setPct(e.target.value)} aria-label="Percent to sell" />
          <span className="text-[13px]">%</span>
          <select className="input w-auto" value={kind} onChange={(e) => setKind(e.target.value as SellOrderIn['kind'])} aria-label="Order type">
            <option value="gain">at a % gain</option>
            <option value="price">at a price</option>
            <option value="time">after a time</option>
          </select>
          {kind === 'time' && (
            <>
              <input className="input w-20" inputMode="decimal" value={dur} onChange={(e) => setDur(e.target.value)} aria-label="Duration" />
              <select className="input w-auto" value={unit} onChange={(e) => setUnit(e.target.value as keyof typeof UNIT_MIN)} aria-label="Unit">
                <option value="min">minutes</option>
                <option value="h">hours</option>
                <option value="d">days</option>
              </select>
              <span className="text-[12px] text-muted">from now</span>
            </>
          )}
          {kind === 'gain' && (
            <>
              <input className="input w-24" inputMode="decimal" value={gain} onChange={(e) => setGain(e.target.value)} aria-label="Gain percent" />
              <span className="text-[12px] text-muted">% (−30 = stop at −30%)</span>
            </>
          )}
          {kind === 'price' && (
            <>
              <select className="input w-auto" value={dir} onChange={(e) => setDir(e.target.value as 'above' | 'below')} aria-label="Direction">
                <option value="above">at or above</option>
                <option value="below">at or below</option>
              </select>
              <span className="text-[13px]">$</span>
              <input className="input w-32" inputMode="decimal" placeholder={p.priceUsd ? p.priceUsd.toPrecision(4) : 'USD per token'} value={px} onChange={(e) => setPx(e.target.value)} aria-label="Price in USD" />
            </>
          )}
          <button type="submit" className="btn btn-primary btn-sm" disabled={!!why || !order || add.isPending}>
            Add order
          </button>
        </form>
      )}
    </Card>
  );
}

function ExitModeCard({ p }: { p: Position }) {
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const mode = p.exitMode ?? 'manual';
  const next = mode === 'auto' ? 'manual' : 'auto';
  const m = useMutation({
    mutationFn: () => api.exitMode(p.id, next),
    onSuccess: (r) => toast(r.ok ? `Exits now ${next}` : `Not changed: ${r.message}`, r.ok ? 'success' : 'danger'),
    onError: (e: Error) => toast(e.message, 'danger'),
    onSettled: () => setTimeout(() => void qc.invalidateQueries({ queryKey: ['position', p.id] }), 1_000),
  });
  const why = !c.data?.controlEnabled ? 'Control is off on the API (API_TOKEN not set)' : !controlToken.get() ? 'Save the API token in Settings first' : null;
  const go = () => {
    const q =
      next === 'auto'
        ? 'Switch to auto exits? The TP ladder (2x sell 50%, 4x sell 25%), the 30% trail, the 40% stop-loss and "out after failing the standard twice" start running now.'
        : 'Switch to manual exits? Only the emergency exits keep running; you sell by hand.';
    if (window.confirm(q)) m.mutate();
  };
  return (
    <Card title="Exit mode" subtitle={why ?? (mode === 'auto' ? 'Auto: TP ladder, trail, stop-loss and the Scout standard run the exits.' : 'Manual: only the emergency exits run on their own.')} className="lg:col-span-2">
      <div className="flex flex-wrap items-center gap-2">
        <Badge tone={mode === 'auto' ? 'warn' : 'neutral'}>{mode === 'auto' ? 'Auto' : 'Manual'}</Badge>
        <button type="button" className="btn btn-neutral btn-sm" disabled={!!why || m.isPending} onClick={go}>
          Switch to {next}
        </button>
      </div>
    </Card>
  );
}
