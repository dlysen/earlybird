// Trading controls: Pause / Resume (kill switch) and the Paper ⇄ LIVE switch for one book.
// Self-contained, so it can sit on any page: <TradingControls book="sniper" /> or book="scout".
//
// - Pause = the kill switch (lh:kill): no NEW entries in ANY book; open positions keep their exits.
// - Paper ⇄ LIVE = disarm / arm that book (sniper = the live feed's real book, scout = Scout buys).
//   MODE stays an .env setting: MODE=PAPER keeps every book on paper; on MODE=LIVE each book is
//   switched on its own, "LIVE" with the same 2-step confirm as Settings (one-time code + typed phrase).
//   Nothing here changes caps or clears a guard pause.
import { useRole } from '../wallet/role';
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FlaskConical, Pause, Play, Zap } from 'lucide-react';
import { useState } from 'react';
import { api, controlToken, LIVE_BOOK_LABEL, type LiveBook } from '../lib/api';
import { DemoCard } from './DemoCard';
import { useControl, useHealth } from './Shell';
import { Badge, Card, cx } from './ui';
import { useUi } from './Ui';

const GUARD_TEXT: Record<string, string> = {
  'daily-loss': 'daily loss cap hit (lifts 08:00 Manila / 00:00 UTC, or raise MAX_DAILY_LOSS_BNB and restart)',
  'trapped-streak': 'several TRAPPED positions in a row (clears on an engine restart)',
  'node-lag': 'node is lagging (resumes on its own)',
};
const guardText = (k: string) => GUARD_TEXT[k] ?? k;

/** One book's LIVE arm / disarm flow (2-step confirm), shared by Settings and TradingControls. */
export function useLiveArm(book: LiveBook = 'sniper') {
  const h = useHealth();
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const e = h.data?.engine;
  const live = e?.live;
  const [step, setStep] = useState<{ code: string; phrase: string; until: number } | null>(null);
  const [busy, setBusy] = useState(false);
  const hasToken = !!controlToken.get();
  const bookArm = c.data?.books?.[book] ?? (book === 'sniper' ? c.data?.live : undefined);
  const armed = !!bookArm?.armed;
  const name = LIVE_BOOK_LABEL[book];
  const notArmable = !hasToken
    ? 'Save the API token in Settings first'
    : c.data?.demo
      ? 'Demo mode is on: turn it off first'
    : e?.mode !== 'LIVE'
      ? 'Engine runs MODE=PAPER: set MODE=LIVE in .env and restart the engine'
      : !live?.ready
        ? `LIVE not ready: ${live?.reason ?? 'boot checks pending'}`
        : null;

  const run = async (f: () => Promise<unknown>, ok: string) => {
    setBusy(true);
    try {
      await f();
      toast(ok, 'success');
      return true;
    } catch (err) {
      toast((err as Error).message, 'danger');
      return false;
    } finally {
      setBusy(false);
      void qc.invalidateQueries({ queryKey: ['control'] });
      void qc.invalidateQueries({ queryKey: ['health'] });
    }
  };
  const start = () =>
    run(async () => {
      const r = await api.liveRequest(book);
      setStep({ code: r.code, phrase: r.phrase, until: Date.now() + r.expiresInSec * 1000 });
    }, `${name}: step 1 done, confirm within 2 minutes`);
  const confirm = async (code: string, phrase: string) => {
    await run(() => api.liveConfirm(book, code, phrase), `${name} is LIVE: its buys now use real BNB`);
    setStep(null); // armed, or a wrong answer burned the code: start again
  };
  const disarm = () => {
    if (window.confirm(`Switch ${name} to PAPER? No new live entries there; open live positions keep their exits.`))
      void run(() => api.liveDisarm(book), `${name} switched to PAPER`);
  };
  return { book, name, armed, busy, hasToken, step, notArmable, start, confirm, disarm, cancel: () => setStep(null), by: bookArm?.by ?? null, at: bookArm?.at ?? null };
}

/** Step 2 of arming: the one-time code and the typed phrase. */
export function LiveArmForm({ arm }: { arm: ReturnType<typeof useLiveArm> }) {
  const [code, setCode] = useState('');
  const [phrase, setPhrase] = useState('');
  if (!arm.step) return null;
  return (
    <form
      className="space-y-2.5 rounded-2xl border border-rose-500/40 p-3"
      onSubmit={(ev) => {
        ev.preventDefault();
        void arm.confirm(code, phrase);
      }}
    >
      <p className="text-[13px]">
        Step 2 of 2. Your one-time code: <span className="font-mono text-[18px] font-extrabold tracking-[0.2em]">{arm.step.code}</span>
      </p>
      <input className="input" autoComplete="off" placeholder="Type the code" value={code} onChange={(ev) => setCode(ev.target.value)} />
      <input className="input" autoComplete="off" placeholder={`Type ${arm.step.phrase}`} value={phrase} onChange={(ev) => setPhrase(ev.target.value)} />
      <div className="flex gap-2">
        <button type="submit" className="btn btn-danger btn-sm" disabled={arm.busy || !code || !phrase}>
          Arm LIVE
        </button>
        <button type="button" className="btn btn-neutral btn-sm" onClick={arm.cancel}>
          Cancel
        </button>
      </div>
      <p className="text-[11.5px] text-muted">One try per code; it expires {new Date(arm.step.until).toLocaleTimeString()}.</p>
    </form>
  );
}

const BOOK_HINT: Record<LiveBook, { live: string; paper: string }> = {
  sniper: { live: 'Sniper buys from the live feed use real BNB', paper: 'Sniper buys from the live feed are simulated' },
  scout: { live: 'Scout buys (manual and auto) use real BNB', paper: 'Scout buys (manual and auto) are simulated' },
};

/** Admin only: members never see the LIVE arm controls. */
export function TradingControls(props: { book?: LiveBook; className?: string }) {
  const demo = !!useControl().data?.demo;
  if (!useRole().isAdmin) return null;
  // demo mode: both books are on PAPER and can't be armed, so its switch replaces the LIVE controls
  return demo ? <DemoCard {...(props.className ? { className: props.className } : {})} /> : <TradingControlsInner {...props} />;
}

function TradingControlsInner({ book = 'sniper', className = '' }: { book?: LiveBook; className?: string }) {
  const e = useHealth().data?.engine;
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const arm = useLiveArm(book);
  const killed = c.data?.kill === true;
  const guards = (e?.pausedFor ?? []).filter((k) => k !== 'kill-switch');

  const pause = useMutation({
    mutationFn: () => (killed ? api.resume() : api.kill()),
    onSuccess: (r) => toast(r.kill ? 'Paused: no new entries (open positions keep their exits)' : 'Resumed: new entries allowed', r.kill ? 'dark' : 'success'),
    onError: (err: Error) => toast(`Pause: ${err.message}`, 'danger'),
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['control'] });
      void qc.invalidateQueries({ queryKey: ['health'] });
    },
  });
  const pauseWhy = !c.data?.controlEnabled ? 'Control is off: set API_TOKEN in .env and restart the api' : !arm.hasToken ? 'Save the API token in Settings first' : null;

  const state = !e
    ? { tone: 'neutral' as const, text: 'Engine offline' }
    : killed
      ? { tone: 'warn' as const, text: 'Paused' }
      : guards.length
        ? { tone: 'danger' as const, text: 'Paused by a guard' }
        : { tone: 'ok' as const, text: 'Trading' };

  return (
    <Card className={className}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0">
          <div className="flex items-center gap-2">
            <p className="text-[14px] font-semibold">{arm.name}</p>
            <Badge dot tone={state.tone}>
              {state.text}
            </Badge>
            <Badge tone={arm.armed ? 'danger' : 'info'}>{arm.armed ? 'LIVE' : 'PAPER'}</Badge>
          </div>
          <p className="mt-0.5 text-[12px] text-muted">
            {killed
              ? 'No new entries. Open positions keep their exits.'
              : guards.length
                ? guards.map(guardText).join(' · ')
                : arm.armed
                  ? `${BOOK_HINT[book].live}${book === 'sniper' && e?.live?.sizeBnb ? ` · ${e.live.sizeBnb} BNB per trade` : ''}`
                  : e?.mode === 'PAPER'
                    ? `${BOOK_HINT[book].paper} (engine runs MODE=PAPER)`
                    : `${BOOK_HINT[book].paper}, no BNB spent`}
            {killed && guards.length > 0 && ` Also: ${guards.map(guardText).join(' · ')}.`}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <div className="segmented" role="radiogroup" aria-label={`${arm.name} trading mode`}>
            <button
              type="button"
              role="radio"
              aria-checked={!arm.armed}
              disabled={arm.busy || !arm.armed || !arm.hasToken}
              onClick={arm.disarm}
              title={!arm.hasToken ? 'Save the API token in Settings first' : arm.armed ? `Switch ${arm.name} to PAPER` : 'Paper trading'}
              className={cx('flex items-center justify-center gap-1.5 px-3', !arm.armed && 'is-active rounded-xl bg-surface shadow-soft')}
            >
              <FlaskConical className="size-4" /> Paper
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={arm.armed}
              disabled={arm.busy || arm.armed || !!arm.notArmable || !!arm.step}
              onClick={() => void arm.start()}
              title={arm.armed ? `LIVE, armed by ${arm.by ?? '?'}` : (arm.notArmable ?? `Switch ${arm.name} to LIVE (2-step confirm)`)}
              className={cx('flex items-center justify-center gap-1.5 px-3', arm.armed && 'is-active rounded-xl bg-surface text-rose-600 shadow-soft dark:text-rose-400')}
            >
              <Zap className="size-4" /> Live
            </button>
          </div>
          <button
            type="button"
            className={cx('btn btn-sm', killed ? 'btn-primary' : 'btn-outline')}
            disabled={!!pauseWhy || pause.isPending || c.isPending}
            onClick={() => pause.mutate()}
            title={pauseWhy ?? (killed ? 'Allow new entries again (every book)' : 'Stop new entries in every book; open positions keep their exits')}
            aria-pressed={killed}
          >
            {killed ? <Play className="size-4" /> : <Pause className="size-4" />} {killed ? 'Resume' : 'Pause'}
          </button>
        </div>
      </div>
      {arm.step && (
        <div className="pt-3">
          <LiveArmForm arm={arm} />
        </div>
      )}
      {!arm.armed && arm.notArmable && arm.hasToken && <p className="pt-2 text-[11.5px] text-muted">LIVE unavailable: {arm.notArmable}</p>}
    </Card>
  );
}
