// Safety verdict for one launch, from the engine's ownership + launch checks.
// Keep the rule in step with the `safety` SQL filter in apps/api/src/app.ts (MIN_LOCK_DAYS).
import type { Tone } from '../components/ui';
import type { Checks, Launch } from './api';

export const MIN_LOCK_DAYS = 30;
const FOREVER_MS = Date.UTC(9000, 0, 1);

export type SafetyVerdict = 'safe' | 'risky' | 'rugged' | 'pending';
export type Safety = { verdict: SafetyVerdict; reasons: string[]; good: string[] };

export function unlockLabel(iso: string | null, now = Date.now()): string {
  if (!iso) return 'unlock date unknown';
  const t = Date.parse(iso);
  if (t >= FOREVER_MS) return 'locked forever';
  const days = (t - now) / 86_400_000;
  if (days < 0) return 'lock expired';
  return days < 1 ? `unlocks in ${Math.max(1, Math.round(days * 24))} h` : `unlocks in ${Math.round(days)} d`;
}

export function safetyOf(l: Launch, now = Date.now()): Safety {
  const c = l.checks;
  const o = l.ownership;
  if (c?.lp === 'removed') return { verdict: 'rugged', reasons: ['liquidity was pulled'], good: [] };
  if (c?.lp === 'drained')
    return {
      verdict: 'rugged',
      reasons: [c.supplyForged ? 'forged tokens dumped into the pool (pool holds more than the total supply)' : 'pool drained: BNB side fell over 90% from its peak'],
      good: [],
    };
  if (!c || !o) return { verdict: 'pending', reasons: [], good: [] };

  const reasons: string[] = [];
  const good: string[] = [];
  if (o.status === 'owned') reasons.push('owner can still act');
  else if (o.status === 'unknown') reasons.push('owner unknown');
  else good.push(o.status === 'renounced' ? 'ownership renounced' : 'no owner function');

  if (c.mint === 'yes') reasons.push('dev can mint');
  else if (c.mint === 'function') reasons.push('has a mint function');
  else if (c.mint === 'unknown') reasons.push('mint not checked');
  else good.push('no mint');

  if (c.upgradeable) reasons.push('upgradeable proxy');
  if (c.knownScam) reasons.unshift('same contract code as earlier drained scams');

  const lpReason = lpProblem(c, now);
  if (lpReason) reasons.push(lpReason);
  else good.push(c.lp === 'burned' ? 'LP burned' : `LP locked (${unlockLabel(c.lpUnlockAt, now)})`);

  return { verdict: reasons.length ? 'risky' : 'safe', reasons, good };
}

function lpProblem(c: Checks, now: number): string | null {
  switch (c.lp) {
    case 'burned':
      return null;
    case 'locked': {
      const t = c.lpUnlockAt ? Date.parse(c.lpUnlockAt) : NaN;
      if (!Number.isFinite(t)) return 'LP lock end unknown';
      return t >= now + MIN_LOCK_DAYS * 86_400_000 ? null : `LP ${unlockLabel(c.lpUnlockAt, now)}`;
    }
    case 'dev-held':
      return 'dev holds the LP (can pull it)';
    case 'partly-locked':
      return 'LP only partly locked';
    case 'moved':
      return 'LP moved to an unknown holder';
    default:
      return 'LP not checked';
  }
}

export const SAFETY_BADGE: Record<SafetyVerdict, { label: string; tone: Tone }> = {
  safe: { label: 'Safe', tone: 'ok' },
  risky: { label: 'Risky', tone: 'warn' },
  rugged: { label: 'Rugged', tone: 'danger' },
  pending: { label: 'Checking', tone: 'neutral' },
};

export const LP_LABEL: Record<Checks['lp'], string> = {
  burned: 'Burned',
  locked: 'Locked',
  'partly-locked': 'Part locked',
  'dev-held': 'Dev holds',
  moved: 'Moved',
  removed: 'Pulled',
  drained: 'Drained',
  unknown: '–',
};

export const LP_TONE: Record<Checks['lp'], Tone> = {
  burned: 'ok',
  locked: 'ok',
  'partly-locked': 'warn',
  'dev-held': 'danger',
  moved: 'warn',
  removed: 'danger',
  drained: 'danger',
  unknown: 'neutral',
};

/** USD per quote unit (BNB/WBNB via the engine price, USD stables at 1). */
export function quoteUsd(quoteSym: string, bnbUsd: number | undefined): number | undefined {
  if (quoteSym === 'USDT' || quoteSym === 'USD1') return 1;
  if (quoteSym === 'WBNB' || quoteSym === 'BNB') return bnbUsd;
  return undefined;
}

/** $0.0₅1234 style for tiny prices; 3 significant digits otherwise. */
export function fmtUsdPrice(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v) || v <= 0) return '–';
  if (v >= 1) return `$${v.toLocaleString(undefined, { maximumFractionDigits: 2 })}`;
  const zeros = Math.floor(-Math.log10(v));
  if (zeros < 4) return `$${v.toPrecision(3)}`;
  const digits = Math.round(v * 10 ** (zeros + 3)).toString().slice(0, 3);
  const sub = String(zeros - 1).split('').map((d) => '₀₁₂₃₄₅₆₇₈₉'[Number(d)]).join('');
  return `$0.0${sub}${digits}`;
}

export function fmtUsdCompact(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return '–';
  return `$${Intl.NumberFormat(undefined, { notation: 'compact', maximumFractionDigits: 1 }).format(v)}`;
}

export function pctChange(now: number | null, base: number | null): number | null {
  if (now === null || base === null || base <= 0) return null;
  return (now / base - 1) * 100;
}
