// One Scout token: every gate against its threshold, trends, research, and the manual buy.
import { OwnBuyCard } from '../components/OwnBuyCard';
import { ShareBuyCard } from '../components/ShareBuyCard';
import { useRole } from '../wallet/role';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ArrowLeft, BadgeCheck, RefreshCw, Search, ShoppingCart } from 'lucide-react';
import { useState, type ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useControl } from '../components/Shell';
import { useUi } from '../components/Ui';
import { Badge, Card, Notice, Section, Spinner, cx } from '../components/ui';
import { api, controlToken, type Candle4h, type ScoutCheck, type ScoutMeta, type ScoutResearch, type ScoutToken } from '../lib/api';
import { ago, bscscan } from '../lib/format';
import { TokenLinks } from '../components/TokenLinks';
import { SOURCE_LABEL, GATE_LABEL, RATING_TONE, STATUS_LABEL, STATUS_TONE, age, usd } from './Scout';

const pctText = (p: number | null) => (p === null ? '–' : `${p >= 0 ? '+' : ''}${p.toFixed(1)}%`);
const hhmm = (t: number) => new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
const verdict = (k: Candle4h) => (k.pct === null ? (k.reason ?? 'no candle') : `${k.bullish ? 'green' : 'red'} ${pctText(k.pct)}`);

/**
 * The last 24 h as six 4 h candles (GeckoTerminal), oldest to newest, the forming one last. Shown for every
 * status, so a watching or failed token can be judged on its trend for a hunch buy. Auto mode times its
 * buys on the last closed candle (SCOUT_CANDLE_4H); the forming one is the early hint.
 */
function Trend4h({ token }: { token: string }) {
  const q = useQuery({ queryKey: ['scout', 'trend', token], queryFn: () => api.scoutTrend(token), refetchInterval: 5 * 60_000, retry: 1 });
  const d = q.data;
  const greens = d ? d.candles.filter((k) => !k.forming && k.bullish).length : 0;
  const closedN = d ? d.candles.filter((k) => !k.forming).length : 0;
  const dot = !d ? 'bg-zinc-400' : d.closed.bullish ? 'bg-emerald-500' : 'bg-rose-500';
  let body: ReactNode;
  if (q.isPending) body = <span className="text-muted">loading candles…</span>;
  else if (q.isError) body = <span className="text-muted">{q.error.message}</span>;
  else if (!d || !d.candles.length) body = <span className="text-muted">no trades in the last 24 h</span>;
  else
    body = (
      <>
        <div className="flex flex-wrap gap-1">
          {d.candles.map((k) => (
            <span
              key={k.openAt}
              title={`${hhmm(k.openAt)}–${hhmm(k.openAt + 4 * 3_600_000)} · ${pctText(k.pct)} · vol $${Math.round(k.volUsd)}${k.forming ? ' · forming' : ''}`}
              className={cx(
                'flex min-w-[52px] flex-col items-center rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold',
                k.bullish ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : 'bg-rose-500/15 text-rose-700 dark:text-rose-300',
                k.forming && 'border border-dashed border-current',
              )}
            >
              <span>{pctText(k.pct)}</span>
              <span className="font-normal opacity-75">{k.forming ? 'now' : hhmm(k.openAt)}</span>
            </span>
          ))}
        </div>
        <span className="mt-1 block text-[12px] text-muted">
          Last closed: {verdict(d.closed)} · forming: {verdict(d.current)} · {greens} of {closedN} closed candles green.{' '}
          {d.mode === 'off' ? 'Buy timing is off.' : `Auto-buy needs the ${d.mode === 'closed' ? 'last closed' : 'forming'} candle green.`}
        </span>
      </>
    );
  return (
    <div className="grid grid-cols-[110px_1fr] gap-3 border-t border-line/70 py-2">
      <dt className="flex items-center gap-1.5 text-[12.5px] font-semibold">
        <span className={cx('size-2 rounded-full', dot)} />
        4h trend
      </dt>
      <dd className="text-[13px]">{body}</dd>
    </div>
  );
}

export function ScoutDetail() {
  const { token = '' } = useParams();
  const q = useQuery({ queryKey: ['scout', 'token', token], queryFn: () => api.scoutToken(token), refetchInterval: 60_000 });
  const meta = useQuery({ queryKey: ['scout', 'meta'], queryFn: api.scoutMeta, refetchInterval: 30_000 });
  if (q.isPending) return <Spinner label="Loading Scout token" />;
  if (q.isError) return <Section className="pt-4"><Notice tone="danger">Could not load: {q.error.message}</Notice></Section>;
  const t = q.data.token;
  const open = q.data.positions.find((p) => p.status === 'open');
  return (
    <>
      <Section className="flex flex-wrap items-center gap-2 pt-4">
        <Link to="/scout" className="btn btn-ghost btn-sm">
          <ArrowLeft /> Scout
        </Link>
        <span className="text-[15px] font-semibold">{t.symbol ?? t.token}</span>
        {t.name && <span className="text-[13px] text-muted">{t.name}</span>}
        <Badge tone={STATUS_TONE[t.status]}>{STATUS_LABEL[t.status]}</Badge>
        {t.rugged && <Badge tone="danger">Rugged</Badge>}
        <TokenLinks links={t.links} token={t.token} />
      </Section>
      <Section className="grid gap-4 pt-3 pb-8 lg:grid-cols-[1.2fr_1fr]">
        <Card title="Scout standard" subtitle={t.checkedAt ? `Checked ${ago(t.checkedAt)}${t.status === 'failed' ? ` · failed ${t.failStreak} in a row` : ''}` : 'Not checked yet'} actions={<Recheck token={t.token} />}>
          <dl>
            {(t.gates ?? []).map((g) => (
              <div key={g.id} className="grid grid-cols-[110px_1fr] gap-3 border-b border-line/70 py-2 last:border-b-0">
                <dt className="flex items-center gap-1.5 text-[12.5px] font-semibold">
                  <span className={cx('size-2 rounded-full', g.pass === true ? 'bg-emerald-500' : g.pass === false ? 'bg-rose-500' : 'bg-zinc-400')} />
                  {GATE_LABEL[g.id] ?? g.id}
                </dt>
                <dd className="text-[13px]">
                  {g.value}
                  {g.reason && <span className={cx('block text-[12px]', g.pass === false ? 'text-rose-600 dark:text-rose-400' : 'text-muted')}>{g.reason}</span>}
                </dd>
              </div>
            ))}
          </dl>
          <Trend4h token={t.token} />
        </Card>
        <div className="grid content-start gap-4">
          <Card title="Market">
            <dl className="grid grid-cols-2 gap-x-4 gap-y-2 text-[13px]">
              <Fact label="Age">{age(t.pairCreatedAt)}</Fact>
              <Fact label="Score">{t.score ?? '–'} / 100</Fact>
              <Fact label="Liquidity">{usd(t.liqUsd)}</Fact>
              <Fact label="Volume 24h">{usd(t.vol24Usd)}</Fact>
              <Fact label="Market cap">{usd(t.mcapUsd)}</Fact>
              <Fact label="Holders">{t.holders ?? '–'}</Fact>
              <Fact label="Source">{SOURCE_LABEL[t.source]}</Fact>
              <Fact label="Token">
                <a className="font-mono text-[12px] text-brand hover:underline" href={bscscan.token(t.token)} target="_blank" rel="noreferrer">
                  {t.token.slice(0, 8)}…{t.token.slice(-6)}
                </a>
              </Fact>
            </dl>
            {t.launchId && !t.launchId.startsWith('scout:') && (
              <Link className="mt-3 inline-block text-[13px] text-brand hover:underline" to={`/launch/${encodeURIComponent(t.launchId)}`}>
                launch checks from the first hour
              </Link>
            )}
          </Card>
          <FaceCard t={t} />
          <BuyCard t={t} meta={meta.data} heldId={open?.id ?? null} />
          {q.data.positions.length > 0 && (
            <Card title="Positions">
              <ul className="space-y-1.5 text-[13px]">
                {q.data.positions.map((p) => (
                  <li key={p.id}>
                    <Link className="text-brand hover:underline" to={`/position/${encodeURIComponent(p.id)}`}>
                      {p.status} · {p.mode} · exits {p.exitMode ?? 'manual'} · {p.entryTrigger === 'auto' ? 'auto-bought' : 'bought by hand'}
                    </Link>
                    <span className="text-muted"> · {ago(p.openedAt)}</span>
                  </li>
                ))}
              </ul>
            </Card>
          )}
        </div>
        <Trends checks={q.data.checks} />
        <ResearchCard t={t} research={q.data.research} meta={meta.data} />
      </Section>
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div>
      <dt className="text-[11.5px] font-semibold text-muted">{label}</dt>
      <dd className="num">{children}</dd>
    </div>
  );
}

function useWhy() {
  const c = useControl();
  return !c.data?.controlEnabled ? 'Control is off on the API (API_TOKEN not set)' : !controlToken.get() ? 'Save the API token in Settings first' : null;
}

function Recheck({ token }: { token: string }) {
  const why = useWhy();
  const { toast } = useUi();
  const m = useMutation({ mutationFn: () => api.scoutRecheck(token), onSuccess: (r) => toast(r.message, 'success'), onError: (e: Error) => toast(e.message, 'danger') });
  return (
    <button type="button" className="btn btn-ghost btn-sm" disabled={!!why || m.isPending} title={why ?? 'Re-check at the engine’s next tick'} onClick={() => m.mutate()}>
      <RefreshCw /> Re-check
    </button>
  );
}

const FACE_KIND = { web: 'Website', x: 'X', telegram: 'Telegram' } as const;

/**
 * "Face found": many real tokens list no website or X for weeks, so the face check stays pending (watching).
 * When the owner finds it by hand, saving the link here makes the face check pass at the next check.
 */
function FaceCard({ t }: { t: ScoutToken }) {
  const why = useWhy();
  const qc = useQueryClient();
  const { toast } = useUi();
  const [url, setUrl] = useState('');
  const [note, setNote] = useState('');
  const f = t.faceManual ?? null;
  const face = t.gates?.find((g) => g.id === 'face');
  const done = { onSettled: () => void qc.invalidateQueries({ queryKey: ['scout'] }), onError: (e: Error) => toast(e.message, 'danger') };
  const save = useMutation({ mutationFn: () => api.scoutFace(t.token, url.trim(), note.trim()), onSuccess: (r: { message: string }) => (toast(r.message, 'success'), setUrl(''), setNote('')), ...done });
  const clear = useMutation({ mutationFn: () => api.scoutFaceClear(t.token), onSuccess: (r: { message: string }) => toast(r.message, 'success'), ...done });
  if (!f && face?.pass === true) return null; // listed socials already pass
  const okUrl = /^https:\/\/[^\s/]+\.[^\s]+$/i.test(url.trim()) && url.trim().length <= 200;
  return (
    <Card title="Public face" subtitle={f ? 'Found by hand: the face check passes.' : 'No website or X listed yet. Found one by searching? Save it here.'}>
      {f ? (
        <div className="space-y-2 text-[13px]">
          <p>
            <Badge tone="ok">{FACE_KIND[f.kind]}</Badge>{' '}
            <a className="break-all text-brand hover:underline" href={f.url} target="_blank" rel="noopener noreferrer nofollow">
              {f.url}
            </a>
          </p>
          {f.note && <p className="text-muted">{f.note}</p>}
          <p className="text-[11.5px] text-muted">
            saved by {f.by} · {ago(new Date(f.at).toISOString())}
          </p>
          <button type="button" className="btn btn-ghost btn-sm" disabled={!!why || clear.isPending} title={why ?? undefined} onClick={() => clear.mutate()}>
            Clear
          </button>
        </div>
      ) : (
        <form
          className="space-y-2"
          onSubmit={(e) => {
            e.preventDefault();
            if (okUrl && !why) save.mutate();
          }}
        >
          <input className="input w-full" type="url" inputMode="url" placeholder="https://x.com/… or https://project.io" value={url} maxLength={200} onChange={(e) => setUrl(e.target.value)} />
          <input className="input w-full" placeholder="Note (optional): where you found it" value={note} maxLength={200} onChange={(e) => setNote(e.target.value)} />
          <button type="submit" className="btn btn-neutral btn-sm" disabled={!!why || !okUrl || save.isPending} title={why ?? (okUrl ? undefined : 'An https link')}>
            <BadgeCheck /> Face found
          </button>
          <p className="text-[11.5px] text-muted">Only the face check changes. Every other check still has to pass for the token to turn green.</p>
        </form>
      )}
    </Card>
  );
}

/**
 * Manual buy: amount → one-time code → type code + BUY. The engine re-checks the token before it buys.
 * Any status but removed / rugged can be bought by hand (a hunch); the sell sim, taxes and caps still apply.
 */
/** Admin: the bot's Scout buy (API token). Members: their own PancakeSwap swap, at their own risk. */
export function BuyCard(props: { t: ScoutToken; meta: ScoutMeta | undefined; heldId: string | null }) {
  if (useRole().isAdmin) return <BotBuyCard {...props} />;
  return (
    <div className="space-y-3">
      <ShareBuyCard t={props.t} />
      <OwnBuyCard t={props.t} />
    </div>
  );
}

function BotBuyCard({ t, meta, heldId }: { t: ScoutToken; meta: ScoutMeta | undefined; heldId: string | null }) {
  const why = useWhy();
  const qc = useQueryClient();
  const { toast } = useUi();
  const cap = meta?.maxBnb ?? 0.01;
  const [bnb, setBnb] = useState(String(Math.min(cap, meta?.autoBuyBnb ?? cap)));
  const [step, setStep] = useState<{ code: string; summary: string; until: number } | null>(null);
  const [code, setCode] = useState('');
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState(false);
  const blocked = why ?? (heldId ? 'Already holding this token' : t.rugged ? 'Rugged: cannot be bought' : t.status === 'removed' ? 'Removed from Scout: cannot be bought' : null);
  const candle = t.gates?.find((g) => g.id === 'candle4h');
  const hunch =
    t.status === 'passing'
      ? candle && candle.pass !== true
        ? `4h candle is not green (${candle.value}). Auto mode waits for a green one; a manual buy goes through.`
        : null
      : `Hunch buy: ${t.status}${t.failedGate ? ` (${GATE_LABEL[t.failedGate] ?? t.failedGate}: ${t.failReason ?? ''})` : ', checks pending'}. The sell sim, tax limit and caps still apply.`;
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
    }
  };
  return (
    <Card
      title="Buy"
      subtitle={heldId ? undefined : blocked ?? `Up to ${cap} BNB. Paper unless Scout is switched to LIVE. Exits follow the Scout mode (${meta?.mode ?? 'manual'}); set your own sell orders on the position.`}
    >
      {!heldId && !blocked && hunch && <p className="mb-2 rounded-xl bg-amber-500/10 px-3 py-2 text-[12.5px] text-amber-700 dark:text-amber-300">{hunch}</p>}
      {heldId ? (
        <Link className="text-[13px] text-brand hover:underline" to={`/position/${encodeURIComponent(heldId)}`}>
          Holding: open the position to sell
        </Link>
      ) : step ? (
        <form
          className="space-y-2.5 rounded-2xl border border-amber-500/40 p-3"
          onSubmit={(ev) => {
            ev.preventDefault();
            void run(async () => {
              try {
                const r = await api.scoutConfirm(code, phrase);
                toast(r.message ?? 'Bought', r.ok ? 'success' : 'danger');
              } finally {
                setStep(null);
                setCode('');
                setPhrase('');
                void qc.invalidateQueries({ queryKey: ['scout'] });
                void qc.invalidateQueries({ queryKey: ['positions'] });
              }
            });
          }}
        >
          <p className="text-[13px]">{step.summary}.</p>
          <p className="text-[13px]">
            Step 2 of 2. Your one-time code: <span className="font-mono text-[18px] font-extrabold tracking-[0.2em]">{step.code}</span>
          </p>
          <input className="input" autoComplete="off" placeholder="Type the code" value={code} onChange={(e) => setCode(e.target.value)} />
          <input className="input" autoComplete="off" placeholder="Type BUY" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
          <div className="flex gap-2">
            <button type="submit" className="btn btn-danger btn-sm" disabled={busy || !code || !phrase}>
              {busy ? 'Buying…' : 'Buy'}
            </button>
            <button type="button" className="btn btn-neutral btn-sm" onClick={() => setStep(null)}>
              Cancel
            </button>
          </div>
          <p className="text-[11.5px] text-muted">One try per code; it expires {new Date(step.until).toLocaleTimeString()}. The engine re-checks every gate first.</p>
        </form>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <input className="input w-28" inputMode="decimal" value={bnb} onChange={(e) => setBnb(e.target.value)} aria-label="BNB amount" />
          <span className="text-[13px] text-muted">BNB</span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={!!blocked || busy || !(Number(bnb) > 0) || Number(bnb) > cap}
            onClick={() =>
              void run(async () => {
                const r = await api.scoutBuy(t.token, Number(bnb));
                setStep({ code: r.code, summary: r.summary, until: Date.now() + r.expiresInSec * 1000 });
              })
            }
          >
            <ShoppingCart /> Buy…
          </button>
        </div>
      )}
    </Card>
  );
}

/** Tiny SVG line for one series. */
function Spark({ values, label, fmt }: { values: (number | null)[]; label: string; fmt: (v: number) => string }) {
  const pts = values.map((v, i) => [i, v] as const).filter((p): p is readonly [number, number] => p[1] !== null && Number.isFinite(p[1]));
  if (pts.length < 2) return null;
  const ys = pts.map((p) => p[1]);
  const lo = Math.min(...ys);
  const hi = Math.max(...ys);
  const n = values.length - 1 || 1;
  const d = pts.map(([i, v], k) => `${k ? 'L' : 'M'}${((i / n) * 300).toFixed(1)},${(56 - ((v - lo) / (hi - lo || 1)) * 52).toFixed(1)}`).join(' ');
  return (
    <div>
      <p className="flex justify-between text-[12px]">
        <span className="font-semibold text-muted">{label}</span>
        <span className="num">{fmt(ys[ys.length - 1]!)}</span>
      </p>
      <svg viewBox="0 0 300 60" className="h-14 w-full text-brand" preserveAspectRatio="none" role="img" aria-label={`${label} trend`}>
        <path d={d} fill="none" stroke="currentColor" strokeWidth="1.6" vectorEffect="non-scaling-stroke" />
      </svg>
      <p className="num flex justify-between text-[10.5px] text-muted">
        <span>low {fmt(lo)}</span>
        <span>high {fmt(hi)}</span>
      </p>
    </div>
  );
}

function Trends({ checks }: { checks: ScoutCheck[] }) {
  if (checks.length < 2) return null;
  return (
    <Card title="Trends" subtitle={`${checks.length} checks since ${new Date(checks[0]!.createdAt).toLocaleDateString()}`} className="lg:col-span-2">
      <div className="grid gap-4 sm:grid-cols-3">
        <Spark label="Liquidity" values={checks.map((c) => c.liqUsd)} fmt={usd} />
        <Spark label="Holders" values={checks.map((c) => c.holders)} fmt={(v) => String(Math.round(v))} />
        <Spark label="Price" values={checks.map((c) => c.priceUsd)} fmt={(v) => `$${v < 0.01 ? v.toExponential(2) : v.toFixed(4)}`} />
      </div>
    </Card>
  );
}

function ResearchCard({ t, research, meta }: { t: ScoutToken; research: ScoutResearch[]; meta: ScoutMeta | undefined }) {
  const why = useWhy();
  const qc = useQueryClient();
  const { toast } = useUi();
  const m = useMutation({
    mutationFn: (force: boolean) => api.scoutResearch(t.token, force),
    onSuccess: (r) => toast(r.cached ? 'Showing the report from the last 24 h' : `Research done: ${r.rating}${r.costUsd ? ` ($${r.costUsd.toFixed(3)})` : ''}`, 'success'),
    onError: (e: Error) => toast(e.message, 'danger'),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['scout'] }),
  });
  const last = research[0];
  const off = why ?? (meta && !meta.researchEnabled ? 'Research is off: ANTHROPIC_API_KEY is not set on the API' : null);
  return (
    <Card
      title="Research"
      subtitle={last ? `${last.model} · ${ago(last.createdAt)}${last.costUsd ? ` · $${last.costUsd.toFixed(3)}` : ''}` : 'Claude searches the web for the team, the business, the X account, PR and scam reports.'}
      className="lg:col-span-2"
      actions={
        <button type="button" className="btn btn-neutral btn-sm" disabled={!!off || m.isPending} title={off ?? undefined} onClick={() => m.mutate(!!last)}>
          <Search /> {m.isPending ? 'Researching (1–2 min)…' : last ? 'Run again' : 'Research'}
        </button>
      }
    >
      {!last ? (
        <p className="text-[13px] text-muted">{off ?? 'No report yet.'}</p>
      ) : (
        <div className="space-y-3">
          <p className="text-[13.5px]">
            <Badge tone={RATING_TONE[last.rating]}>{last.rating}</Badge> <span className="ml-1">{last.summary}</span>
          </p>
          {/* plain text, never rendered as HTML: the report quotes web pages */}
          <pre className="max-h-[480px] overflow-auto whitespace-pre-wrap rounded-xl bg-zinc-500/5 p-3 font-sans text-[12.5px] leading-relaxed">{last.report}</pre>
          {last.sources.length > 0 && (
            <ul className="space-y-0.5 text-[12px]">
              {last.sources.filter((u) => /^https?:\/\//i.test(u)).map((u) => (
                <li key={u} className="truncate">
                  <a className="text-brand hover:underline" href={u} target="_blank" rel="noopener noreferrer nofollow">
                    {u}
                  </a>
                </li>
              ))}
            </ul>
          )}
          <p className="text-[11.5px] text-muted">The report is a starting point for your own checks, not proof. Web content can be faked.</p>
        </div>
      )}
    </Card>
  );
}
