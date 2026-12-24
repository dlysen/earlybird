// Demo mode switch (admin): one shadow lane shown as the bot's book on Positions and PnL, in place of the
// real trades. Simulated only. Turning it on switches both LIVE books to PAPER; turning it off leaves them there.
import { useMutation, useQueryClient } from '@tanstack/react-query';
import { FlaskConical } from 'lucide-react';
import { useState } from 'react';
import { api, controlToken, DEMO_LANE_LABEL, LIVE_BOOK_LABEL, type DemoLane } from '../lib/api';
import { useRole } from '../wallet/role';
import { useControl } from './Shell';
import { Badge, Card, cx } from './ui';
import { useUi } from './Ui';

/** The lane demo mode shows right now (null = demo mode is off). */
export const useDemoLane = (): DemoLane | null => useControl().data?.demo?.lane ?? null;

const LANES = Object.keys(DEMO_LANE_LABEL) as DemoLane[];

export function DemoCard({ className = '' }: { className?: string }) {
  return useRole().isAdmin ? <DemoCardInner className={className} /> : null;
}

function DemoCardInner({ className }: { className: string }) {
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const on = !!c.data?.demo;
  const [pick, setPick] = useState<DemoLane>(LANES[0]!);
  const lane = c.data?.demo?.lane ?? pick;
  const m = useMutation({
    mutationFn: (b: { on: boolean; lane: DemoLane }) => api.demo(b.on, b.lane),
    onSuccess: (r) =>
      toast(
        r.demo ? `Demo mode on${r.disarmed.length ? `: ${r.disarmed.map((b) => LIVE_BOOK_LABEL[b]).join(' and ')} switched to PAPER` : ''}` : 'Demo mode off: the bot stays on PAPER until you arm it',
        'success',
      ),
    onError: (e: Error) => toast(`Demo mode: ${e.message}`, 'danger'),
    onSettled: () => {
      for (const k of ['control', 'health', 'positions', 'pnl']) void qc.invalidateQueries({ queryKey: [k] });
    },
  });
  const why = !c.data?.controlEnabled ? 'Control is off: set API_TOKEN in .env and restart the api' : !controlToken.get() ? 'Save the API token in Settings first' : null;
  const toggle = () => {
    const armed = (['sniper', 'scout'] as const).filter((b) => c.data?.books?.[b]?.armed).map((b) => LIVE_BOOK_LABEL[b]);
    if (!on && armed.length && !window.confirm(`Turn demo mode on?\n\n${armed.join(' and ')} will switch from LIVE to PAPER: no real buys, for members too. Open LIVE positions keep their real exits. Going LIVE again needs the 2-step confirm.`)) return;
    m.mutate({ on: !on, lane });
  };
  return (
    <Card className={cx(className)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <p className="text-[14px] font-semibold">Demo mode</p>
            <Badge tone={on ? 'info' : 'neutral'}>{on ? 'ON' : 'Off'}</Badge>
          </div>
          <p className="mt-0.5 text-[12px] text-muted">
            {on ? 'Positions and PnL show simulated trades on real launches. No real buys are made.' : 'Show simulated trades in place of the real ones. Turning it on stops LIVE buys.'}
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <select
            className="input h-9 w-auto py-0 text-[13px]"
            aria-label="Demo strategy"
            value={lane}
            disabled={m.isPending || (on && !!why)}
            onChange={(e) => {
              const l = e.target.value as DemoLane;
              setPick(l);
              if (on) m.mutate({ on: true, lane: l });
            }}
          >
            {LANES.map((l) => (
              <option key={l} value={l}>
                {DEMO_LANE_LABEL[l]}
              </option>
            ))}
          </select>
          <button type="button" className={cx('btn btn-sm', on ? 'btn-outline' : 'btn-primary')} disabled={!!why || m.isPending || c.isPending} title={why ?? undefined} aria-pressed={on} onClick={toggle}>
            <FlaskConical className="size-4" /> {on ? 'Turn off' : 'Turn on'}
          </button>
        </div>
      </div>
      {why && <p className="pt-2 text-[11.5px] text-muted">{why}</p>}
    </Card>
  );
}
