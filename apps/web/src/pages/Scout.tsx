// Scout tokens: 48 h+ tokens that keep passing the Scout standard (docs/scout.md).
import { useRole } from '../wallet/role';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { ShoppingCart, Telescope } from 'lucide-react';
import { TokenLinks } from '../components/TokenLinks';
import { TradingControls } from '../components/TradingControls';
import { Fragment, useState } from 'react';
import { Link } from 'react-router';
import { useControl } from '../components/Shell';
import { useUi } from '../components/Ui';
import { Badge, Card, EmptyState, Notice, PageHeader, Section, Spinner, Tabs, cx, type Tone } from '../components/ui';
import { api, controlToken, type ScoutGate, type ScoutLinks, type ScoutRating, type ScoutStatus, type ScoutToken } from '../lib/api';
import { ago } from '../lib/format';
import { BuyCard } from './ScoutDetail';

export const GATE_LABEL: Record<string, string> = {
  age: 'Age',
  pool: 'Pool',
  lp: 'LP',
  contract: 'Contract',
  sellable: 'Sellable',
  holders: 'Holders',
  trading: 'Trading',
  history: 'History',
  face: 'Face',
  /** buy timing, not a gate: auto buys wait for green */
  candle4h: '4h candle',
};
export const SOURCE_LABEL: Record<ScoutToken['source'], string> = { ours: 'our launch', dexscreener: 'DexScreener', geckoterminal: 'GeckoTerminal' };
export const STATUS_LABEL: Record<ScoutStatus, string> = { passing: 'Passing', watching: 'Watching', failed: 'Failed', removed: 'Removed' };
export const STATUS_TONE: Record<ScoutStatus, Tone> = { passing: 'ok', watching: 'info', failed: 'warn', removed: 'neutral' };
export const RATING_TONE: Record<ScoutRating, Tone> = { legit: 'ok', unclear: 'warn', avoid: 'danger' };

export const usd = (v: number | null | undefined) =>
  v === null || v === undefined || !Number.isFinite(v) ? '–' : v >= 1e6 ? `$${(v / 1e6).toFixed(2)}M` : v >= 1e3 ? `$${(v / 1e3).toFixed(1)}k` : `$${v.toFixed(0)}`;

export function age(iso: string | null): string {
  if (!iso) return '–';
  const h = (Date.now() - Date.parse(iso)) / 3_600_000;
  return h < 48 ? `${Math.floor(h)} h` : `${Math.floor(h / 24)} d`;
}

/** One chip per gate: green pass, red fail, grey pending. */
export function GateChips({ gates }: { gates: ScoutGate[] | null }) {
  if (!gates?.length) return <span className="text-[12px] text-muted">not checked yet</span>;
  return (
    <div className="flex flex-wrap gap-1">
      {gates.map((g) => (
        <span
          key={g.id}
          title={`${GATE_LABEL[g.id] ?? g.id}: ${g.value}${g.reason ? ` (${g.reason})` : ''}`}
          className={cx(
            'rounded-md px-1.5 py-0.5 text-[10.5px] font-semibold',
            g.pass === true ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300' : g.pass === false ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300' : 'bg-zinc-500/15 text-muted',
          )}
        >
          {GATE_LABEL[g.id] ?? g.id}
        </span>
      ))}
    </div>
  );
}

/** Scout mode switch: manual at once; auto needs the code + typed AUTO. Admin only. */
export function ScoutModeCard() {
  return useRole().isAdmin ? <ScoutModeCardInner /> : null;
}

function ScoutModeCardInner() {
  const meta = useQuery({ queryKey: ['scout', 'meta'], queryFn: api.scoutMeta, refetchInterval: 30_000 });
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const [step, setStep] = useState<{ code: string; summary: string; until: number } | null>(null);
  const [code, setCode] = useState('');
  const [phrase, setPhrase] = useState('');
  const [busy, setBusy] = useState(false);
  const m = meta.data;
  const why = !c.data?.controlEnabled ? 'Control is off on the API (API_TOKEN not set)' : !controlToken.get() ? 'Save the API token in Settings first' : null;
  const run = async (f: () => Promise<void>) => {
    setBusy(true);
    try {
      await f();
    } catch (e) {
      toast((e as Error).message, 'danger');
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ['scout', 'meta'] });
    }
  };
  const toManual = () =>
    run(async () => {
      await api.scoutMode('manual');
      setStep(null);
      toast('Scout manual mode: no auto-buys; new positions use manual exits', 'success');
    });
  const toAuto = () =>
    run(async () => {
      const r = await api.scoutMode('auto');
      if (r.code) setStep({ code: r.code, summary: r.summary ?? '', until: Date.now() + (r.expiresInSec ?? 120) * 1000 });
    });
  const confirm = () =>
    run(async () => {
      try {
        await api.scoutConfirm(code, phrase);
        toast('Scout auto mode on', 'success');
      } finally {
        setStep(null);
        setCode('');
        setPhrase('');
      }
    });
  return (
    <Card
      title="Scout mode"
      subtitle={
        m
          ? m.mode === 'auto'
            ? `Auto: buys ${m.autoBuyBnb} BNB of a token the first time it passes (max ${m.maxOpen} open${m.needResearch ? ', "legit" research required' : ''}); exits by TP ladder, trail, stop-loss and the standard.`
            : `Manual: you press Buy (max ${m.maxBnb} BNB) and Sell. Only the emergency exits run on their own.`
          : 'Loading'
      }
      actions={
        m && (
          <div className="flex items-center gap-2">
            <Badge dot tone={m.mode === 'auto' ? 'warn' : 'neutral'}>
              {m.mode === 'auto' ? 'Auto' : 'Manual'}
            </Badge>
            {m.mode === 'auto' ? (
              <button type="button" className="btn btn-neutral btn-sm" disabled={!!why || busy} onClick={() => void toManual()}>
                Switch to manual
              </button>
            ) : (
              !step && (
                <button type="button" className="btn btn-neutral btn-sm" disabled={!!why || busy} onClick={() => void toAuto()} title={why ?? undefined}>
                  Turn on auto…
                </button>
              )
            )}
          </div>
        )
      }
    >
      {step ? (
        <form
          className="space-y-2.5 rounded-2xl border border-amber-500/40 p-3"
          onSubmit={(ev) => {
            ev.preventDefault();
            void confirm();
          }}
        >
          <p className="text-[13px]">{step.summary}.</p>
          <p className="text-[13px]">
            Step 2 of 2. Your one-time code: <span className="font-mono text-[18px] font-extrabold tracking-[0.2em]">{step.code}</span>
          </p>
          <input className="input" autoComplete="off" placeholder="Type the code" value={code} onChange={(e) => setCode(e.target.value)} />
          <input className="input" autoComplete="off" placeholder="Type AUTO" value={phrase} onChange={(e) => setPhrase(e.target.value)} />
          <div className="flex gap-2">
            <button type="submit" className="btn btn-danger btn-sm" disabled={busy || !code || !phrase}>
              Turn on auto
            </button>
            <button type="button" className="btn btn-neutral btn-sm" onClick={() => setStep(null)}>
              Cancel
            </button>
          </div>
          <p className="text-[11.5px] text-muted">One try per code; it expires {new Date(step.until).toLocaleTimeString()}. Open positions keep their own exit mode.</p>
        </form>
      ) : (
        m && (
          <p className="text-[12.5px] text-muted">
            Research: {m.researchEnabled ? `${m.researchUsedToday} of ${m.researchPerDay} reports used today (${m.model})` : 'off (ANTHROPIC_API_KEY not set on the API)'}
            {why && <span className="block">{why}</span>}
          </p>
        )
      )}
    </Card>
  );
}

const TABS: { key: ScoutStatus; label: string }[] = [
  { key: 'passing', label: 'Passing' },
  { key: 'watching', label: 'Watching' },
  { key: 'failed', label: 'Failed' },
  { key: 'removed', label: 'Removed' },
];

export function Scout() {
  const [tab, setTab] = useState<ScoutStatus>('passing');
  const q = useQuery({ queryKey: ['scout', 'list', tab], queryFn: () => api.scout(tab), refetchInterval: 60_000 });
  const counts = q.data?.counts ?? {};
  const [buying, setBuying] = useState<string | null>(null);
  return (
    <>
      <PageHeader description="Tokens at least 48 hours old that keep passing our standard: pool alive, LP safe, clean contract, sellable, real holders, still trading, clean history, and a public face. A token that fails any gate drops off with the reason. Research it, then buy by hand; a buy lands in Positions." />
      <Section className="pt-2">
        <ScoutModeCard />
      </Section>
      <Section className="pt-3">
        <TradingControls book="scout" />
      </Section>
      <Tabs tabs={TABS.map((t) => ({ key: t.key, label: `${t.label}${counts[t.key] !== undefined ? ` ${counts[t.key]}` : ''}` }))} value={tab} onChange={setTab} />
      <Section className="pb-8 pt-2">
        {q.isPending ? (
          <Spinner label="Loading Scout tokens" />
        ) : q.isError ? (
          <Notice tone="danger">Could not load: {q.error.message}</Notice>
        ) : q.data.tokens.length === 0 ? (
          <Card>
            <EmptyState icon={<Telescope />} title={`No ${STATUS_LABEL[tab].toLowerCase()} tokens`}>
              {tab === 'passing' ? 'Nothing passes every gate right now. Candidates are re-checked every 15 to 30 minutes.' : 'Nothing here yet.'}
            </EmptyState>
          </Card>
        ) : (
          <Card flush>
            <table className="th-table">
              <thead>
                <tr>
                  <th>Token</th>
                  <th className="text-right">Age</th>
                  <th className="text-right">Liquidity</th>
                  <th className="text-right">Vol 24h</th>
                  <th className="text-right">Holders</th>
                  <th className="text-right">Score</th>
                  <th>Gates</th>
                  <th>Research</th>
                </tr>
              </thead>
              <tbody>
                {q.data.tokens.map((t) => (
                  <Row key={t.token} t={t} buying={buying === t.token} onBuy={() => setBuying((b) => (b === t.token ? null : t.token))} />
                ))}
              </tbody>
            </table>
          </Card>
        )}
      </Section>
    </>
  );
}

function Row({ t, buying, onBuy }: { t: ScoutToken; buying: boolean; onBuy: () => void }) {
  const meta = useQuery({ queryKey: ['scout', 'meta'], queryFn: api.scoutMeta, enabled: buying });
  const canBuy = !t.rugged && t.status !== 'removed';
  return (
    <Fragment>
    <tr>
      <td className="min-w-[160px]">
        <Link to={`/scout/${t.token}`} className="font-semibold text-brand hover:underline">
          {t.symbol ?? t.token.slice(0, 10)}
        </Link>
        <span className="ml-1.5 inline-flex align-middle">
          <TokenLinks links={t.links} token={t.token} />
        </span>
        <span className="block max-w-[220px] truncate text-[11.5px] text-muted">
          {t.name ?? ''} · {SOURCE_LABEL[t.source]}
          {t.positionId && ' · held'}
        </span>
        {t.positionId ? (
          <Link to={`/position/${encodeURIComponent(t.positionId)}`} className="mt-1 inline-flex items-center gap-1 text-[11.5px] font-semibold text-brand hover:underline">
            <ShoppingCart className="size-3.5" /> Position
          </Link>
        ) : (
          canBuy && (
            <button
              type="button"
              className={cx('mt-1 inline-flex items-center gap-1 rounded-lg px-1.5 py-0.5 text-[11.5px] font-semibold', buying ? 'bg-brand/15 text-brand' : 'text-brand hover:bg-brand/10')}
              aria-expanded={buying}
              title={t.status === 'passing' ? 'Buy' : 'Buy on a hunch (not passing)'}
              onClick={onBuy}
            >
              <ShoppingCart className="size-3.5" /> Buy
            </button>
          )
        )}
        {(t.status === 'failed' || t.status === 'removed') && t.failReason && (
          <span className="block max-w-[260px] truncate text-[11.5px] text-rose-600 dark:text-rose-400" title={t.failReason}>
            {GATE_LABEL[t.failedGate ?? ''] ?? t.failedGate}: {t.failReason}
          </span>
        )}
      </td>
      <td className="num text-right">{age(t.pairCreatedAt)}</td>
      <td className="num text-right">{usd(t.liqUsd)}</td>
      <td className="num text-right">{usd(t.vol24Usd)}</td>
      <td className="num text-right">{t.holders ?? '–'}</td>
      <td className="num text-right">{t.score ?? '–'}</td>
      <td className="min-w-[220px]">
        <GateChips gates={t.gates} />
        <span className="mt-0.5 block text-[11px] text-muted">{t.checkedAt ? `checked ${ago(t.checkedAt)}` : 'not checked yet'}</span>
      </td>
      <td>{t.research ? <Badge tone={RATING_TONE[t.research]}>{t.research}</Badge> : <span className="text-muted">–</span>}</td>
    </tr>
    {buying && (
      <tr>
        <td colSpan={8} className="bg-zinc-500/5">
          <div className="max-w-xl py-1">
            <BuyCard t={t} meta={meta.data} heldId={t.positionId ?? null} />
          </div>
        </td>
      </tr>
    )}
    </Fragment>
  );
}
