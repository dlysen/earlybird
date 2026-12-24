// Shared bits for the paper-trading pages (Positions, Position, PnL).
import { Badge, cx, type Tone } from '../components/ui';
import type { Position } from './api';

export const STATUS_TONE: Record<Position['status'], Tone> = { open: 'info', closing: 'warn', closed: 'neutral', trapped: 'danger' };
export const PROFILE_TONE: Record<string, Tone> = { safe: 'ok', relaxed: 'warn', 'open-lp': 'danger', scout: 'brand' };

/** Signed BNB with enough digits for tiny paper sizes, plus USD when the price is known. */
export function Bnb({ v, bnbUsd, signed }: { v: number; bnbUsd?: number | undefined; signed?: boolean }) {
  const s = signed && v > 0 ? '+' : '';
  const tone = !signed || v === 0 ? '' : v > 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400';
  const abs = Math.abs(v);
  const digits = abs === 0 ? 2 : abs < 0.0001 ? 8 : abs < 0.01 ? 6 : 4;
  return (
    <span className={cx('num whitespace-nowrap', tone)} title={bnbUsd ? `≈ $${(v * bnbUsd).toFixed(4)}` : undefined}>
      {s}
      {v.toFixed(digits)} <span className="text-muted">BNB</span>
    </span>
  );
}

export function Pct({ v }: { v: number | null }) {
  if (v === null || !Number.isFinite(v)) return <span className="text-muted">–</span>;
  return (
    <span className={cx('num', v > 0 ? 'text-emerald-600 dark:text-emerald-400' : v < 0 ? 'text-rose-600 dark:text-rose-400' : '')}>
      {v > 0 ? '+' : ''}
      {v.toFixed(1)}%
    </span>
  );
}

export const mult = (m: number | null) => (m === null || !Number.isFinite(m) ? '–' : `${m.toFixed(2)}x`);

export function StatusBadge({ p }: { p: Position }) {
  return <Badge tone={STATUS_TONE[p.status]}>{p.status === 'trapped' ? 'Trapped' : p.status === 'open' ? 'Open' : 'Closed'}</Badge>;
}

export const PROFILE_LABEL: Record<string, string> = {
  safe: 'Safe',
  relaxed: 'Relaxed',
  'open-lp': 'Open LP',
  'shadow-lp': 'Shadow: any LP',
  'shadow-lp-flags': 'Shadow: any LP, red flags on',
  'shadow-lp-risk': 'Shadow: any LP, risk rules on',
  'shadow-open': 'Shadow: open',
  'shadow-lp-fast': 'Shadow: any LP, 10 min',
  'shadow-flagged': 'Shadow: red-flagged, 10 min',
  'shadow-be-trail': 'Shadow: ½ at break-even + trail 10%',
  'shadow-2x-trail': 'Shadow: ½ at 2x + trail 10%',
  'shadow-first-buyer': 'Shadow: first buyer (no buyer check)',
  scout: 'Scout',
};

export function ProfileBadge({ profile, exitMode }: { profile: string | null; exitMode?: 'manual' | 'auto' | null | undefined }) {
  if (!profile) return <span className="text-muted">–</span>;
  if (profile === 'scout') return <Badge tone="brand">{`Scout (${exitMode ?? 'manual'})`}</Badge>;
  return <Badge tone={PROFILE_TONE[profile] ?? 'neutral'}>{PROFILE_LABEL[profile] ?? profile}</Badge>;
}

/** "take-profit: 2.10x ≥ 2x" → "Take profit" + detail. */
export function exitLabel(reason: string | null): { label: string; detail: string } {
  if (!reason) return { label: '–', detail: '' };
  // trapped first, then sold by the recovery sweep: not somebody's manual sell
  if (reason.startsWith('manual: recovery')) return { label: 'Recovered (was trapped)', detail: reason.slice('manual: recovery:'.length).trim() };
  const [head = '', ...rest] = reason.split(':');
  const label = { 'take-profit': 'Take profit', 'stop-loss': 'Stop loss', trailing: 'Trailing stop', time: 'Time exit', emergency: 'Emergency', manual: 'Manual', order: 'Sell order', trapped: 'Trapped' }[head] ?? head;
  return { label, detail: rest.join(':').trim() };
}

export function holdTime(p: Position, now = Date.now()): string {
  const ms = (p.closedAt ? Date.parse(p.closedAt) : now) - Date.parse(p.openedAt);
  const m = Math.round(ms / 60_000);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}
