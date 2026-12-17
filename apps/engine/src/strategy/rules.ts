/**
 * Entry rules (spec §7.3), pure. Two profiles, tracked separately so their results can be compared:
 *
 *   safe     renounced or no owner + no mint + not upgradeable + not a known scam template
 *            + LP burned or locked ≥ 30 days + pool not rugged
 *   relaxed  the same, except the owner may still be set
 *
 * Plus gates for both: BNB-quoted V2 pool (the executor buys with BNB only; V3/Infinity paper fills
 * come later), launch younger than ENTRY_MAX_AGE_SEC, price not already ENTRY_MAX_RUNUP × launch.
 * Mirrors the dashboard Safe rule (apps/web/src/lib/safety.ts) and the API `safety` filter.
 */
import type { LaunchCheck, LaunchLite } from '../risk/launchChecks';
import type { OwnershipStatus } from '../risk/ownership';
import type { RoundTrip } from '../execution/paperSim';

/** open-lp = a launch that failed only rules listed in REAL_IGNORE_REASONS (e.g. dev-held LP). */
export type Profile = 'safe' | 'relaxed' | 'open-lp';
/** Real profiles plus the shadow lanes (paper-only what-ifs on skipped launches). */
export type PositionProfile = Profile | 'shadow-lp' | 'shadow-lp-flags' | 'shadow-lp-risk' | 'shadow-lp-fast' | 'shadow-open' | 'shadow-flagged' | 'shadow-be-trail' | 'shadow-2x-trail' | 'scout';
/** Scout positions (scout/): 48 h+ tokens bought by the owner or by Scout auto mode, in their own manager. */
export const isScout = (p: string | null | undefined): boolean => p === 'scout';
export const isShadow = (p: string | null | undefined): boolean => !!p && p.startsWith('shadow-');

export const MIN_LOCK_MS = 30 * 86_400_000;

export type EntryConfig = {
  wbnb: string;
  maxAgeMs: number;
  maxRunup: number;
  maxBuyTaxBps: number;
  maxSellTaxBps: number;
  maxRoundTripBps: number;
};

/** `final` = this launch can never qualify (stop re-evaluating it). */
export type Gate = { profile: Profile | null; reasons: string[]; final: boolean };

export function entryGate(
  l: Pick<LaunchLite, 'source' | 'quote' | 'pool'>,
  detectedAt: number,
  c: LaunchCheck,
  owner: OwnershipStatus | null,
  now: number,
  cfg: EntryConfig,
): Gate {
  const final: string[] = [];
  const later: string[] = [];

  if (l.quote.toLowerCase() !== cfg.wbnb.toLowerCase()) final.push('quote-not-bnb');
  if (l.source !== 'v2' || l.pool.length !== 42) final.push('route-not-v2');
  if (c.lp === 'removed' || c.lp === 'drained') final.push(`lp-${c.lp}`);
  if (c.knownScam) final.push('scam-template');
  if (c.mint === 'yes') final.push('mintable');
  if (c.upgradeable) final.push('upgradeable');

  // can still change on a later check
  if (c.mint === 'function') later.push('mint-function');
  if (c.mint === 'unknown') later.push('mint-unknown');
  const lockOk = c.lp === 'burned' || (c.lp === 'locked' && c.lpUnlockAt !== null && c.lpUnlockAt >= now + MIN_LOCK_MS);
  if (!lockOk && !final.some((r) => r.startsWith('lp-'))) later.push(`lp-${c.lp}`);
  if (c.priceNow !== null && c.priceLaunch !== null && c.priceLaunch > 0 && c.priceNow > c.priceLaunch * cfg.maxRunup) later.push('ran-up');
  if (owner === null || owner === 'unknown') later.push('owner-unknown');

  // age last: the analytics take the first reason as the deciding one
  const old = now - detectedAt > cfg.maxAgeMs;
  if (old) final.push('too-old');
  const reasons = old ? [...final.slice(0, -1), ...later, 'too-old'] : [...final, ...later];
  if (reasons.length) return { profile: null, reasons, final: final.length > 0 };
  return { profile: owner === 'renounced' || owner === 'none' ? 'safe' : 'relaxed', reasons: [], final: false };
}

/** Taxes and honeypot check from the paper round trip. */
export function simGate(r: RoundTrip, cfg: EntryConfig): string[] {
  if (!r.ok) return [`sim-${r.stage}`];
  const out: string[] = [];
  if (r.buyTaxBps > cfg.maxBuyTaxBps) out.push('buy-tax');
  if (r.sellTaxBps > cfg.maxSellTaxBps) out.push('sell-tax');
  if (r.roundTripBps > cfg.maxRoundTripBps) out.push('round-trip');
  return out;
}
