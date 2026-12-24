// Red flags (docs/red-flags-study.md): patterns and wallets the bot never trades, with a form to add
// one and the list of recorded launches each flag catches. The engine reloads flags every 15 s.
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { ChevronDown, ExternalLink, ShieldAlert, Trash2 } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { Badge, Button, Card, EmptyState, Field, Input, Notice, Section, Select, Spinner, Stat, Switch, cx } from '../components/ui';
import { api, controlToken, type FlagKind, type RedFlag } from '../lib/api';
import { clockTime } from '../lib/format';
import { useRole } from '../wallet/role';

const KIND_LABEL: Record<FlagKind, string> = {
  suffix: 'Address suffix',
  code: 'Contract code',
  launcher: 'Launcher contract',
  wallet: 'Wallet',
  token: 'Token',
  name: 'Token name',
};
const KIND_HINT: Record<FlagKind | 'pattern', string> = {
  pattern: 'Paste a token from the feed: flags the token, its contract code, its launcher and the creator / LP adder / funder wallets behind it.',
  suffix: 'Hex ending of the token address, e.g. 7777. Every new token ending with it is skipped.',
  code: 'Runtime-code fingerprint (0x + 64 hex), as shown on a token page.',
  launcher: 'The contract the token-creation tx called (a token factory).',
  wallet: 'A creator, LP adder or funder. Any launch created, liquidity-added or funded by it is skipped.',
  token: 'One token address.',
  name: 'A token symbol or name, e.g. P=NIS. Catches a copycat series that relaunches with a new contract and wallets each time (case-insensitive).',
};
const SOURCE_TONE = { manual: 'info', auto: 'warn', study: 'neutral' } as const;
const scan = (a: string) => `https://bscscan.com/${a.length === 42 ? 'address' : 'search?q='}${a.length === 42 ? `/${a}` : a}`;
const short = (v: string) => (v.length > 16 ? `${v.slice(0, 8)}…${v.slice(-6)}` : v);
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '–');
const roi = (r: number | null) => (r === null ? '–' : `${r >= 0 ? '+' : ''}${Math.round(r * 100)}%`);

export function RedFlags() {
  const [show, setShow] = useState<'patterns' | 'wallets'>('patterns');
  const flags = useQuery({ queryKey: ['flags'], queryFn: () => api.flags(7), refetchInterval: 60_000 });
  const all = flags.data?.flags ?? [];
  const patterns = all.filter((f) => f.kind !== 'wallet');
  const wallets = all.filter((f) => f.kind === 'wallet');
  const rows = show === 'patterns' ? patterns : wallets;
  const { isAdmin } = useRole();

  return (
    <>
      <Section className="pt-4">
        <Notice tone="info">
          Red-flagged launches are never bought: not by the real book, not in LIVE, not by the shadow lanes. The engine traces who is behind every launch and adds the creator, LP adder and funder of each new rug or trap here by itself.
        </Notice>
      </Section>
      <Section className="grid grid-cols-2 gap-3 pt-3 lg:grid-cols-4">
        <Stat label="Patterns" value={patterns.length || '–'} sub="suffix · code · launcher · token · name" icon={<ShieldAlert />} />
        <Stat label="Wallets" value={wallets.length || '–'} sub={`${wallets.filter((w) => w.source === 'auto').length} learned automatically`} />
        <Stat label="Caught, 7 days" value={flags.data ? `${flags.data.totals.caught}` : '–'} sub={flags.data ? `of ${flags.data.totals.launches} launches (${pct(flags.data.totals.caught, flags.data.totals.launches)})` : ''} />
        <Stat label="Blocked since start" value={all.reduce((s, f) => s + f.hits, 0) || '–'} sub="hits counted by the engine" />
      </Section>

      <Section className="pt-4">
        {isAdmin ? <AddFlag /> : <Notice tone="info">Only the admin wallet can add, switch off or delete red flags. The engine keeps learning new ones by itself.</Notice>}
      </Section>

      <Section className="pt-6 pb-8">
        <div role="tablist" aria-label="Flag type" className="tabs-pills no-scrollbar mb-3 pb-1">
          {(['patterns', 'wallets'] as const).map((k) => (
            <button key={k} type="button" role="tab" aria-selected={show === k} className={cx(show === k && 'is-active')} onClick={() => setShow(k)}>
              {k === 'patterns' ? `Patterns (${patterns.length})` : `Wallets (${wallets.length})`}
            </button>
          ))}
        </div>
        {flags.isPending ? (
          <Spinner label="Loading flags" />
        ) : flags.isError ? (
          <Notice tone="danger">Could not load flags: {flags.error.message}</Notice>
        ) : rows.length === 0 ? (
          <Card>
            <EmptyState icon={<ShieldAlert />} title="No flags yet">Add one above.</EmptyState>
          </Card>
        ) : (
          <div className="flex flex-col gap-2">
            {rows.slice(0, show === 'wallets' ? 300 : rows.length).map((f) => (
              <FlagRow key={f.id} f={f} />
            ))}
            {show === 'wallets' && rows.length > 300 && <p className="text-[12.5px] text-muted">Showing the 300 wallets that caught the most launches.</p>}
          </div>
        )}
      </Section>
    </>
  );
}

function AddFlag() {
  const qc = useQueryClient();
  const [kind, setKind] = useState<FlagKind | 'pattern'>('pattern');
  const [value, setValue] = useState('');
  const [reason, setReason] = useState('');
  const [err, setErr] = useState<string>();
  const [done, setDone] = useState<string>();
  const add = useMutation({
    mutationFn: () => {
      const v = value.trim().toLowerCase();
      return kind === 'pattern' ? api.addFlag({ fromToken: v, reason: reason.trim() }) : api.addFlag({ kind, value: v, reason: reason.trim() });
    },
    onSuccess: (r) => {
      setDone(r.added.length ? `Added ${r.added.map((a) => `${KIND_LABEL[a.kind].toLowerCase()} ${short(a.value)}`).join(', ')}${r.existing ? ` (${r.existing} already flagged)` : ''}.${r.note ? ` ${r.note}.` : ''}` : 'Already flagged.');
      setValue('');
      void qc.invalidateQueries({ queryKey: ['flags'] });
    },
    onError: (e: Error) => setErr(e.message),
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    setErr(undefined);
    setDone(undefined);
    if (!value.trim()) return setErr('Enter a value first');
    if (reason.trim().length < 3) return setErr('Say why (3+ characters)');
    if (!controlToken.get()) return setErr('Save the dashboard token in Settings first');
    add.mutate();
  };
  return (
    <Card title="Add a red flag" subtitle="Takes effect within 15 seconds, no restart">
      <form onSubmit={submit} className="grid gap-3 lg:grid-cols-[180px_1fr_1fr_auto] lg:items-start">
        <Field label="What" htmlFor="flag-kind">
          <Select id="flag-kind" value={kind} onChange={(e) => setKind(e.target.value as FlagKind | 'pattern')}>
            <option value="pattern">Token + its pattern</option>
            {(Object.keys(KIND_LABEL) as FlagKind[]).map((k) => (
              <option key={k} value={k}>
                {KIND_LABEL[k]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Value" htmlFor="flag-value" hint={KIND_HINT[kind]} error={err}>
          <Input id="flag-value" autoComplete="off" spellCheck={false} placeholder={kind === 'suffix' ? '7777' : kind === 'name' ? 'P=NIS' : '0x…'} value={value} onChange={(e) => (setValue(e.target.value), setErr(undefined))} />
        </Field>
        <Field label="Why" htmlFor="flag-reason">
          <Input id="flag-reason" autoComplete="off" placeholder="e.g. rugged 3 times" value={reason} onChange={(e) => (setReason(e.target.value), setErr(undefined))} />
        </Field>
        <div className="lg:pt-6">
          <Button variant="primary" type="submit" busy={add.isPending} block>
            Flag it
          </Button>
        </div>
      </form>
      {done && <p className="mt-2 text-[13px] text-emerald-600 dark:text-emerald-400">{done}</p>}
    </Card>
  );
}

function FlagRow({ f }: { f: RedFlag }) {
  const { isAdmin } = useRole();
  const qc = useQueryClient();
  const [open, setOpen] = useState(false);
  const [err, setErr] = useState<string>();
  const refresh = () => void qc.invalidateQueries({ queryKey: ['flags'] });
  const toggle = useMutation({ mutationFn: (on: boolean) => api.setFlag(f.id, on), onSuccess: refresh, onError: (e: Error) => setErr(e.message) });
  const del = useMutation({ mutationFn: () => api.deleteFlag(f.id), onSuccess: refresh, onError: (e: Error) => setErr(e.message) });
  return (
    <Card flush>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3">
        <Badge tone="danger">{KIND_LABEL[f.kind]}</Badge>
        <a href={f.kind === 'suffix' || f.kind === 'name' ? undefined : scan(f.value)} target="_blank" rel="noreferrer" className="num text-[13px] font-semibold text-brand hover:underline" title={f.value}>
          {f.kind === 'suffix' ? `…${f.value}` : f.kind === 'name' ? f.value : short(f.value)}
          {f.kind !== 'suffix' && f.kind !== 'name' && <ExternalLink className="ml-1 inline size-3" aria-hidden />}
        </a>
        <Badge tone={SOURCE_TONE[f.source]}>{f.source}</Badge>
        <span className="num text-[12.5px] text-muted">
          {f.launches} launches · {pct(f.bad, f.launches)} rugged · {f.trapped} trapped · lane {roi(f.avgRoi)} · {f.hits} blocked
        </span>
        <span className="ml-auto flex items-center gap-2">
          {isAdmin ? (
            <>
              <Switch label={`Flag ${f.value} enabled`} checked={f.enabled} disabled={toggle.isPending} onChange={(e) => toggle.mutate(e.target.checked)} />
              <Button size="xs" variant="ghost" aria-label="Delete flag" busy={del.isPending} onClick={() => confirm(`Delete this ${KIND_LABEL[f.kind].toLowerCase()} flag?`) && del.mutate()}>
                <Trash2 className="size-4" />
              </Button>
            </>
          ) : (
            <Badge tone={f.enabled ? 'danger' : 'neutral'}>{f.enabled ? 'on' : 'off'}</Badge>
          )}
          <Button size="xs" variant="ghost" aria-label="Show matches" aria-expanded={open} onClick={() => setOpen(!open)}>
            <ChevronDown className={cx('size-4 transition-transform', open && 'rotate-180')} />
          </Button>
        </span>
        <p className="w-full text-[12.5px] text-muted">{f.reason}</p>
        {err && <p className="w-full text-[12.5px] text-rose-600">{err}</p>}
      </div>
      {open && <Matches id={f.id} />}
    </Card>
  );
}

function Matches({ id }: { id: number }) {
  const m = useQuery({ queryKey: ['flag', id], queryFn: () => api.flagMatches(id) });
  if (m.isPending) return <div className="px-4 pb-3"><Spinner label="Loading matches" /></div>;
  if (m.isError) return <p className="px-4 pb-3 text-[13px] text-rose-600">{m.error.message}</p>;
  if (!m.data.matches.length) return <p className="px-4 pb-3 text-[13px] text-muted">No recorded launch in the last 30 days matches it.</p>;
  return (
    <div className="overflow-x-auto border-t border-line">
      <table className="th-table">
        <thead>
          <tr>
            <th>Token</th>
            <th>Detected</th>
            <th>Outcome</th>
            <th>Creator</th>
            <th>Funder</th>
            <th>Launcher</th>
          </tr>
        </thead>
        <tbody>
          {m.data.matches.map((l) => (
            <tr key={l.id}>
              <td className="whitespace-nowrap">
                <a href={`/launch/${encodeURIComponent(l.id)}`} className="text-[13px] font-semibold text-brand hover:underline">
                  {l.symbol ?? short(l.token)}
                </a>
                <a href={scan(l.token)} target="_blank" rel="noreferrer" className="num ml-1 text-[11.5px] text-muted hover:underline">
                  {short(l.token)}
                </a>
              </td>
              <td className="num whitespace-nowrap text-[12.5px]">{clockTime(l.detected)}</td>
              <td>
                {l.trapped ? <Badge tone="danger">Trapped us</Badge> : l.bad ? <Badge tone="warn">{l.lp === 'drained' ? 'Drained' : 'LP pulled'}</Badge> : <Badge tone="ok">Alive</Badge>}
                {l.roi !== null && <span className="num ml-1 text-[12px]">{roi(l.roi)}</span>}
              </td>
              {[l.creator, l.funder, l.launcher].map((a, i) => (
                <td key={i} className="num text-[12px]">
                  {a ? (
                    <a href={scan(a)} target="_blank" rel="noreferrer" className="hover:underline">
                      {short(a)}
                    </a>
                  ) : (
                    <span className="text-muted">–</span>
                  )}
                </td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
