/**
 * Trade sizes the owner changes from the dashboard (Settings → Trade size), no rebuild (2026-12-08).
 *
 * `.env` is the bootstrap default: LIVE_SIZE_BNB, PAPER_SIZE_BNB, SCOUT_MAX_BNB, SCOUT_AUTOBUY_BNB. A saved
 * override lives in the `config` table under `TRADE_SIZES_KEY` (every change in `config_audit`). The engine
 * reads it at start and gets each change as a `trade-sizes` command, so it applies to the next buy.
 *
 * Also `scoutMaxOpen` (SCOUT_MAX_OPEN, 2026-12-08): how many Scout positions may be open at once (a count, not BNB),
 * and `scoutMinHolders` (SCOUT_MIN_HOLDERS): the Scout standard's holder floor (applies from each token's next check).
 *
 * The caps stay in `.env` only, as the hard ceiling: MAX_BNB_PER_TRADE (also enforced by the signer on its own),
 * MAX_DAILY_SPEND_BNB and MAX_DAILY_LOSS_BNB. No size can be saved above MAX_BNB_PER_TRADE.
 */
import { z } from 'zod';

export const TRADE_SIZES_KEY = 'trade-sizes';

/** Smallest size accepted: below this the gas is most of the trade. */
export const MIN_TRADE_BNB = 0.0001;

const size = z.number().finite().min(MIN_TRADE_BNB).max(100);
/** Scout positions open at once */
export const MAX_SCOUT_OPEN = 50;
const count = z.number().int().min(1).max(MAX_SCOUT_OPEN);
/** Scout standard holder floor */
export const MAX_SCOUT_MIN_HOLDERS = 100_000;
const holders = z.number().int().min(1).max(MAX_SCOUT_MIN_HOLDERS);

/** A saved override: any field left out falls back to `.env`. */
export const TradeSizes = z
  .object({
    /** BNB per LIVE buy on the real book (sniper) */
    liveBnb: size,
    /** BNB per PAPER buy on the real book (sniper) */
    paperBnb: size,
    /** largest manual Scout buy */
    scoutMaxBnb: size,
    /** Scout auto-mode buy */
    scoutAutoBnb: size,
    /** Scout positions open at once (manual and auto buys) */
    scoutMaxOpen: count,
    /** Scout standard: fewest holders a token may have */
    scoutMinHolders: holders,
  })
  .partial()
  .strict();
export type TradeSizes = z.infer<typeof TradeSizes>;
export type TradeSizeKey = keyof TradeSizes;
export const TRADE_SIZE_KEYS: TradeSizeKey[] = ['liveBnb', 'paperBnb', 'scoutMaxBnb', 'scoutAutoBnb', 'scoutMaxOpen', 'scoutMinHolders'];
/** BNB amounts (capped by MAX_BNB_PER_TRADE); the rest are counts */
export const BNB_SIZE_KEYS: TradeSizeKey[] = ['liveBnb', 'paperBnb', 'scoutMaxBnb', 'scoutAutoBnb'];

/** The `.env` value behind each size. */
export const TRADE_SIZE_ENV: Record<TradeSizeKey, string> = {
  liveBnb: 'LIVE_SIZE_BNB',
  paperBnb: 'PAPER_SIZE_BNB',
  scoutMaxBnb: 'SCOUT_MAX_BNB',
  scoutAutoBnb: 'SCOUT_AUTOBUY_BNB',
  scoutMaxOpen: 'SCOUT_MAX_OPEN',
  scoutMinHolders: 'SCOUT_MIN_HOLDERS',
};

export type EffectiveSizes = Record<TradeSizeKey, number>;

/** Parse a stored value; anything invalid counts as "no override". */
export function parseTradeSizes(v: unknown): TradeSizes {
  const r = TradeSizes.safeParse(typeof v === 'string' ? safeJson(v) : v);
  return r.success ? r.data : {};
}

/**
 * The sizes in force: the override, else `.env`. The Scout auto-buy never exceeds the Scout max.
 * Nothing exceeds `maxPerTrade` (MAX_BNB_PER_TRADE); `check()` refuses such a save, this clamps defensively.
 */
export function effectiveSizes(defaults: EffectiveSizes, o: TradeSizes, maxPerTrade: number): EffectiveSizes {
  const pick = (k: TradeSizeKey) => Math.min(o[k] ?? defaults[k], maxPerTrade);
  const scoutMaxBnb = pick('scoutMaxBnb');
  return {
    liveBnb: pick('liveBnb'),
    paperBnb: pick('paperBnb'),
    scoutMaxBnb,
    scoutAutoBnb: Math.min(pick('scoutAutoBnb'), scoutMaxBnb),
    scoutMaxOpen: Math.max(1, Math.min(MAX_SCOUT_OPEN, Math.round(o.scoutMaxOpen ?? defaults.scoutMaxOpen))),
    scoutMinHolders: Math.max(1, Math.min(MAX_SCOUT_MIN_HOLDERS, Math.round(o.scoutMinHolders ?? defaults.scoutMinHolders))),
  };
}

/** Why an override can't be saved (null = fine). */
export function checkTradeSizes(defaults: EffectiveSizes, o: TradeSizes, maxPerTrade: number): string | null {
  for (const k of BNB_SIZE_KEYS) {
    const v = o[k];
    if (v !== undefined && v > maxPerTrade) return `${k} ${v} BNB is above MAX_BNB_PER_TRADE ${maxPerTrade} (set in .env, also enforced by the signer)`;
  }
  const scoutMax = o.scoutMaxBnb ?? defaults.scoutMaxBnb;
  const auto = o.scoutAutoBnb ?? defaults.scoutAutoBnb;
  if (o.scoutAutoBnb !== undefined && auto > scoutMax) return `the Scout auto-buy ${auto} BNB is above the Scout max ${scoutMax} BNB`;
  return null;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return null;
  }
}
