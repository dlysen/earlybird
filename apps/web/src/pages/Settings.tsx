// Settings: My account (the connected wallet's EarlyBird setup), appearance (this device), and System
// settings (control, live trading, trade size, connections), shown to the admin wallet only.
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState, type ReactNode } from 'react';
import { useControl, useHealth } from '../components/Shell';
import { LiveArmForm, useLiveArm } from '../components/TradingControls';
import { AccentPicker, ModeSwitch } from '../components/ThemeControls';
import { Badge, Card, Notice, Section } from '../components/ui';
import { useUi } from '../components/Ui';
import { api, controlToken, type LiveBook, type SizeKey, type TradeSizes } from '../lib/api';
import { AssetsSection } from '../components/AssetsCard';

/** `status` replaces the OK / Down badge where those words don't fit (e.g. LIVE armed). */
function Line({ label, ok, children, status }: { label: string; ok: boolean | undefined; children?: ReactNode; status?: { text: string; tone: 'ok' | 'danger' | 'neutral' } }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line/70 py-2.5 last:border-b-0">
      <div className="min-w-0">
        <p className="text-[13.5px] font-semibold">{label}</p>
        {children && <p className="text-[12px] text-muted">{children}</p>}
      </div>
      {status ? (
        <Badge dot tone={status.tone}>
          {status.text}
        </Badge>
      ) : (
        <Badge dot tone={ok === undefined ? 'neutral' : ok ? 'ok' : 'danger'}>
          {ok === undefined ? 'Checking' : ok ? 'OK' : 'Down'}
        </Badge>
      )}
    </div>
  );
}

export function Settings() {
  const h = useHealth();
  const { live } = useUi();
  const d = h.data;
  const e = d?.engine;
  const engineFresh = e ? Date.now() - e.at < 15_000 : false;
  const known = !h.isPending;

  return (
    <>
    <Section className="grid gap-4 pt-6 pb-2 lg:grid-cols-2">
      <Card title="Appearance" subtitle="Saved on this device.">
        <div className="space-y-4">
          <ModeSwitch />
          <div>
            <p className="eyebrow mb-2.5">Colour</p>
            <AccentPicker size="size-9" />
          </div>
        </div>
      </Card>
    </Section>
    <Section className="pt-6 pb-8">
      <h2 className="mb-3 text-[17px] font-extrabold">System settings</h2>
      {(
    <>
    <h3 className="mb-3 text-[15px] font-bold">Assets</h3>
    <div className="mb-6">
      <AssetsSection />
    </div>
    <div className="grid gap-4 lg:grid-cols-2">
      <ControlCard />

      <LiveCard />

      <TradeSizeCard />

      <Card title="Connections" subtitle="Checked every 15 s and on each live update.">
        <Line label="API" ok={known ? h.isSuccess : undefined}>
          {h.isError ? 'Not answering on /api' : 'Bound to 127.0.0.1; writes need the API token'}
        </Line>
        <Line label="MariaDB" ok={known ? !!d?.db : undefined}>
          Launch history (earlybird_dev)
        </Line>
        <Line label="Redis" ok={known ? !!d?.redis : undefined}>
          Live events and engine heartbeat
        </Line>
        <Line label="Engine" ok={known ? engineFresh : undefined}>
          {e && engineFresh
            ? `${e.mode} · head ${e.head ?? '–'} · up ${Math.round((Date.now() - e.startedAt) / 60_000)} min · ${e.logs.toLocaleString()} logs`
            : 'No heartbeat in the last 15 s'}
        </Line>
        <Line label="Live stream" ok={live.state === 'connecting' ? undefined : live.state === 'open'}>
          WebSocket /ws · {live.liveCount} launches this session
        </Line>
      </Card>
    </div>
    </>
      )}
    </Section>
    </>
  );
}

/** The API_TOKEN for kill switch and manual sells. Stored in this browser only (localStorage). */
function ControlCard() {
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const [value, setValue] = useState('');
  const [saved, setSaved] = useState(() => !!controlToken.get());
  const [busy, setBusy] = useState(false);

  const save = async () => {
    const t = value.trim();
    if (!t) return;
    controlToken.set(t);
    setBusy(true);
    try {
      await api.checkToken();
      setSaved(true);
      setValue('');
      toast('API token saved and accepted', 'success');
    } catch (e) {
      controlToken.set('');
      setSaved(false);
      toast(`Token not accepted: ${(e as Error).message}`, 'danger');
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ['control'] });
    }
  };
  const forget = () => {
    controlToken.set('');
    setSaved(false);
    void qc.invalidateQueries({ queryKey: ['control'] });
    toast('API token removed from this browser');
  };

  return (
    <Card title="Control" subtitle="Kill switch and manual sells. Paper only: nothing here can open a trade or switch to LIVE.">
      <Line label="Control routes" ok={c.isPending ? undefined : !!c.data?.controlEnabled}>
        {c.data?.controlEnabled ? 'Enabled on the API' : 'Off: set API_TOKEN (24+ chars) in .env and restart the api'}
      </Line>
      <Line label="Kill switch" ok={c.data?.kill == null ? undefined : !c.data.kill}>
        {c.data?.kill ? 'ON: no new entries' : 'Off'}
      </Line>
      <div className="pt-3">
        {saved ? (
          <div className="flex items-center justify-between gap-3">
            <p className="text-[13px] text-muted">A token is saved in this browser.</p>
            <button type="button" className="btn btn-neutral btn-sm" onClick={forget}>
              Forget token
            </button>
          </div>
        ) : (
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <input
              type="password"
              autoComplete="off"
              className="input min-w-0 flex-1"
              placeholder="API token"
              value={value}
              onChange={(e) => setValue(e.target.value)}
              disabled={!c.data?.controlEnabled}
            />
            <button type="submit" className="btn btn-primary btn-sm" disabled={busy || !value.trim() || !c.data?.controlEnabled}>
              Save
            </button>
          </form>
        )}
      </div>
    </Card>
  );
}

/**
 * LIVE trading (Phase 7): arm / disarm with the 2-step confirm. MODE itself is an env setting; this
 * only arms an engine already running MODE=LIVE whose boot checks passed.
 */
/** One book's arm state + its Arm / Disarm button (sniper = live feed, scout = Scout buys). */
function BookArmRow({ book }: { book: LiveBook }) {
  const c = useControl();
  const arm = useLiveArm(book);
  const { armed, busy, hasToken, step } = arm;
  return (
    <>
      <Line label={`${arm.name} armed`} ok={undefined} status={c.isPending ? { text: 'Checking', tone: 'neutral' } : armed ? { text: 'LIVE', tone: 'danger' } : { text: 'Paper', tone: 'neutral' }}>
        {armed ? `YES, by ${arm.by} at ${new Date(arm.at!).toLocaleString()}` : `No: ${book === 'scout' ? 'Scout buys' : 'live feed buys'} paper-trade`}
      </Line>
      <div className="space-y-3 pb-1 pt-2">
        {armed ? (
          <button type="button" className="btn btn-danger btn-sm" disabled={busy || !hasToken} onClick={arm.disarm}>
            Switch {arm.name} to PAPER
          </button>
        ) : step ? (
          <LiveArmForm arm={arm} />
        ) : (
          <button type="button" className="btn btn-outline btn-sm" disabled={busy || !!arm.notArmable} title={arm.notArmable ?? 'Step 1 of 2'} onClick={() => void arm.start()}>
            Arm {arm.name} LIVE…
          </button>
        )}
      </div>
    </>
  );
}

function LiveCard() {
  const h = useHealth();
  const e = h.data?.engine;
  const live = e?.live;

  const builders = Object.entries(live?.builders ?? {});
  return (
    <Card title="Live trading" subtitle="Real BNB through the signer. Needs MODE=LIVE in .env and passing boot checks; then the live feed and Scout are each armed on their own (2-step). MODE=PAPER keeps both on paper.">
      <Line label="Engine mode" ok={e ? e.mode === 'LIVE' : undefined}>
        {e ? (e.mode === 'LIVE' ? 'MODE=LIVE' : 'MODE=PAPER: nothing can be signed') : 'No engine heartbeat'}
      </Line>
      {e?.mode !== 'LIVE' && live?.hot && (
        <Line label="Hot wallet" ok={undefined}>
          <span className="font-mono text-[11.5px]">{live.hot}</span> · {live.hotBalanceBnb === null ? '–' : `${live.hotBalanceBnb.toFixed(4)} BNB`} · watch only
        </Line>
      )}
      {e?.mode === 'LIVE' && (
        <>
          <Line label="Boot checks" ok={live ? live.ready : undefined}>
            {live?.ready ? `Signer, hot wallet and executor verified · ${live.sizeBnb} BNB per trade` : (live?.reason ?? 'pending')}
          </Line>
          {live?.hot && (
            <Line label="Hot wallet" ok={live.hotBalanceBnb === null ? undefined : live.hotBalanceBnb > (live.sizeBnb ?? 0) * 2}>
              <span className="font-mono text-[11.5px]">{live.hot}</span> · {live.hotBalanceBnb === null ? '–' : `${live.hotBalanceBnb.toFixed(4)} BNB`}
            </Line>
          )}
        </>
      )}
      <BookArmRow book="sniper" />
      <BookArmRow book="scout" />

      {builders.length > 0 && (
        <div className="pt-4">
          <p className="eyebrow mb-1.5">Builders</p>
          <table className="th-table">
            <thead>
              <tr>
                <th>Builder</th>
                <th className="text-right">Sent</th>
                <th className="text-right">Accepted</th>
                <th className="text-right">First</th>
                <th className="text-right">p50 / p95</th>
              </tr>
            </thead>
            <tbody>
              {builders.map(([name, b]) => (
                <tr key={name} title={b.lastError ?? undefined}>
                  <td>{name}</td>
                  <td className="num text-right">{b.sent}</td>
                  <td className="num text-right">{b.acceptPct}%</td>
                  <td className="num text-right">{b.firstPct}%</td>
                  <td className="num text-right">{b.p50 ?? '–'} / {b.p95 ?? '–'} ms</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </Card>
  );
}

const SIZE_ROWS: { key: SizeKey; label: string; help: string; count?: boolean; unit?: string }[] = [
  { key: 'liveBnb', label: 'Live buy', help: 'Each LIVE sniper buy (real BNB, when LIVE is armed)' },
  { key: 'paperBnb', label: 'Paper buy', help: 'Each PAPER sniper buy; shadow lanes without their own size follow it' },
  { key: 'scoutMaxBnb', label: 'Scout max buy', help: 'Largest manual Scout buy (the Buy box starts at this)' },
  { key: 'scoutAutoBnb', label: 'Scout auto buy', help: 'Each Scout buy in auto mode; never above the Scout max' },
  { key: 'scoutMaxOpen', label: 'Scout max open', help: 'Scout positions open at once (manual and auto buys); open ones stay open', count: true, unit: 'positions' },
  { key: 'scoutMinHolders', label: 'Scout min holders', help: 'Scout standard: fewest holders a token may have (top-10 and insider limits still apply); from each token’s next check', count: true, unit: 'holders' },
];
/** Largest whole number a count row accepts. */
const countMax = (k: SizeKey, d: TradeSizes | undefined) => (k === 'scoutMinHolders' ? (d?.maxScoutMinHolders ?? 100_000) : (d?.maxScoutOpen ?? 50));
const isCount = (k: SizeKey) => !!SIZE_ROWS.find((r) => r.key === k)?.count;

const fmtBnb = (n: number) => String(Number(n.toPrecision(6)));

/**
 * Trade sizes (2026-12-08): change how much BNB each buy uses without a rebuild. .env holds the defaults; a
 * size saved here overrides it and the engine uses it from the next buy. The caps stay in .env.
 */
function TradeSizeCard() {
  const qc = useQueryClient();
  const { toast } = useUi();
  const c = useControl();
  const q = useQuery({ queryKey: ['trade-sizes'], queryFn: api.tradeSizes, refetchInterval: 30_000 });
  const d = q.data;
  const [draft, setDraft] = useState<Partial<Record<SizeKey, string>>>({});
  const [busy, setBusy] = useState(false);
  const canWrite = !!c.data?.controlEnabled && !!controlToken.get();

  // a fresh load (or a save) resets the inputs to what is in force
  useEffect(() => setDraft({}), [d?.updatedAt]);

  const valueOf = (k: SizeKey) => draft[k] ?? (d ? fmtBnb(d.effective[k]) : '');
  const changed = SIZE_ROWS.filter((r) => d && draft[r.key] !== undefined && Number(draft[r.key]) !== d.effective[r.key]);
  const bad = (k: SizeKey) => {
    if (!d || draft[k] === undefined) return null;
    const v = Number(draft[k]);
    if (isCount(k)) return Number.isInteger(v) && v >= 1 && v <= countMax(k, d) ? null : `a whole number from 1 to ${countMax(k, d)}`;
    if (!Number.isFinite(v) || v < d.minBnb) return `at least ${d.minBnb} BNB`;
    if (v > d.caps.maxPerTradeBnb) return `above the ${d.caps.maxPerTradeBnb} BNB per-trade cap`;
    return null;
  };
  const anyBad = SIZE_ROWS.some((r) => bad(r.key));

  const done = (r: TradeSizes, what: string) => {
    qc.setQueryData(['trade-sizes'], r);
    void qc.invalidateQueries({ queryKey: ['health'] });
    void qc.invalidateQueries({ queryKey: ['scout', 'meta'] });
    toast(`${what}. ${r.engine ?? ''}`.trim(), r.applied ? 'success' : 'dark');
  };
  const run = async (f: () => Promise<TradeSizes>, what: string) => {
    setBusy(true);
    try {
      done(await f(), what);
    } catch (e) {
      toast(`Not saved: ${(e as Error).message}`, 'danger');
    } finally {
      setBusy(false);
    }
  };
  const save = () => void run(() => api.tradeSizesSave(Object.fromEntries(changed.map((r) => [r.key, Number(draft[r.key])]))), 'Trade sizes saved');
  const toEnv = (k: SizeKey) => void run(() => api.tradeSizesSave({ [k]: null }), `${SIZE_ROWS.find((r) => r.key === k)!.label} back to .env`);

  return (
    <Card title="Trade size" subtitle="BNB per buy, the Scout position limit and the Scout holder floor. Saved here, used from the next buy: no rebuild. Not set here = the .env value.">
      {q.isError && <p className="py-2 text-[13px] text-rose-500">Could not load the sizes: {(q.error as Error).message}</p>}
      {SIZE_ROWS.map((r) => {
        const fromEnv = !d || d.saved[r.key] === undefined;
        const err = bad(r.key);
        return (
          <div key={r.key} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1.5 border-b border-line/70 py-2.5 last:border-b-0">
            <div className="min-w-0 flex-1 basis-48">
              <p className="flex items-center gap-2 text-[13.5px] font-semibold">
                {r.label}
                <Badge tone={fromEnv ? 'neutral' : 'ok'}>{fromEnv ? '.env' : 'set here'}</Badge>
              </p>
              <p className="text-[12px] text-muted">
                {r.help}
                {d && !fromEnv && ` · .env ${d.env[r.key]}=${fmtBnb(d.defaults[r.key])}`}
              </p>
              {err && <p className="text-[12px] text-rose-500">{err}</p>}
            </div>
            <div className="flex items-center gap-2">
              <label className="sr-only" htmlFor={`size-${r.key}`}>
                {r.label} in {r.unit ?? 'BNB'}
              </label>
              <input
                id={`size-${r.key}`}
                type="number"
                inputMode="decimal"
                step={r.count ? 1 : 'any'}
                min={r.count ? 1 : d?.minBnb}
                max={r.count ? countMax(r.key, d) : d?.caps.maxPerTradeBnb}
                className="input num w-28 text-right"
                value={valueOf(r.key)}
                disabled={!d || !canWrite || busy}
                onChange={(e) => setDraft((x) => ({ ...x, [r.key]: e.target.value }))}
              />
              <span className="w-[58px] text-[12px] text-muted">{r.unit ?? 'BNB'}</span>
              {!fromEnv && (
                <button type="button" className="btn btn-neutral btn-sm" disabled={!canWrite || busy} onClick={() => toEnv(r.key)} title="Remove the saved size">
                  Use .env
                </button>
              )}
            </div>
          </div>
        );
      })}

      <div className="flex flex-wrap items-center justify-between gap-2 pt-3">
        <p className="text-[12px] text-muted">
          {!canWrite
            ? 'Save the API token above to change sizes.'
            : d?.updatedBy
              ? `Last changed by ${d.updatedBy} at ${new Date(d.updatedAt!).toLocaleString()}`
              : 'All sizes come from .env.'}
        </p>
        <div className="flex gap-2">
          {d && Object.keys(d.saved).length > 0 && (
            <button type="button" className="btn btn-neutral btn-sm" disabled={!canWrite || busy} onClick={() => void run(api.tradeSizesReset, 'All sizes back to .env')}>
              Reset all
            </button>
          )}
          <button type="button" className="btn btn-primary btn-sm" disabled={!canWrite || busy || !changed.length || anyBad} onClick={save}>
            Save{changed.length ? ` (${changed.length})` : ''}
          </button>
        </div>
      </div>

      {d && (
        <div className="mt-3 rounded-lg bg-surface-2/60 px-3 py-2 text-[12px] text-muted">
          Caps (set in .env, need a rebuild): {d.caps.maxPerTradeBnb} BNB per trade (the signer checks it too) · {d.caps.maxDailySpendBnb} BNB spent per
          day · {d.caps.maxDailyLossBnb} BNB lost per day.
        </div>
      )}
    </Card>
  );
}
