/**
 * Scout buy timing (owner request 2026-12-08): a passing token is bought only while its 4-hour candle is
 * bullish (close above open). Not a Scout gate: the token stays "passing" and shows a "4h candle" chip;
 * auto mode waits for green before buying. Candles come from GeckoTerminal's pool OHLCV (UTC-aligned
 * 4 h windows 00/04/08/12/16/20, newest first, the forming window included).
 *
 * Modes (SCOUT_CANDLE_4H): `closed` = the last finished 4 h candle (default; changes at most every 4 h),
 * `current` = the forming candle (reacts sooner, flips more), `off` = no check.
 */
import { z } from 'zod';

export const H4 = 4 * 3_600_000;
export type CandleMode = 'closed' | 'current' | 'off';
export type Ohlc = { t: number; o: number; h: number; l: number; c: number; v: number };
/** The candle a buy is timed on; `bullish` false also when there is no candle (no trades / no data). */
export type Candle4h = { mode: 'closed' | 'current'; openAt: number | null; open: number | null; close: number | null; pct: number | null; bullish: boolean; reason: string | null; at: number };

const Row = z.tuple([z.coerce.number(), z.coerce.number(), z.coerce.number(), z.coerce.number(), z.coerce.number(), z.coerce.number()]).rest(z.unknown());

/** GeckoTerminal `/pools/{pool}/ohlcv/hour?aggregate=4` → candles newest first (bad rows dropped). */
export function parseOhlcv(json: unknown): Ohlc[] {
  const list = (json as { data?: { attributes?: { ohlcv_list?: unknown } } } | null)?.data?.attributes?.ohlcv_list;
  if (!Array.isArray(list)) return [];
  const out: Ohlc[] = [];
  for (const raw of list) {
    const r = Row.safeParse(raw);
    if (!r.success) continue;
    const [ts, o, h, l, c, v] = r.data;
    if (![ts, o, c].every((x) => Number.isFinite(x)) || !(o > 0) || !(c > 0)) continue;
    out.push({ t: ts * 1000, o, h, l, c, v });
  }
  return out.sort((a, b) => b.t - a.t);
}

/** Start of the 4 h window holding `now` (UTC-aligned). */
export const windowStart = (now: number) => Math.floor(now / H4) * H4;

/** The candle the mode looks at, and whether it is bullish. */
export function candle4h(list: Ohlc[], now: number, mode: 'closed' | 'current'): Candle4h {
  const want = mode === 'closed' ? windowStart(now) - H4 : windowStart(now);
  const k = list.find((x) => x.t === want);
  if (!k) {
    const what = mode === 'closed' ? 'no trades in the last closed 4h candle' : 'no trades yet in this 4h candle';
    return { mode, openAt: want, open: null, close: null, pct: null, bullish: false, reason: what, at: now };
  }
  const pct = ((k.c - k.o) / k.o) * 100;
  return { mode, openAt: k.t, open: k.o, close: k.c, pct, bullish: k.c > k.o, reason: null, at: now };
}

/** One candle for the 4h trend view (dashboard). */
export type TrendCandle = { openAt: number; open: number; close: number; pct: number; bullish: boolean; forming: boolean; volUsd: number };

/** The last `n` 4 h windows, oldest first (a window with no trades is left out), the forming one flagged. */
export function trend4h(list: Ohlc[], now: number, n = 6): TrendCandle[] {
  const from = windowStart(now) - (n - 1) * H4;
  return list
    .filter((k) => k.t >= from && k.t <= windowStart(now))
    .sort((a, b) => a.t - b.t)
    .map((k) => ({ openAt: k.t, open: k.o, close: k.c, pct: ((k.c - k.o) / k.o) * 100, bullish: k.c > k.o, forming: k.t === windowStart(now), volUsd: k.v }));
}

/** Chip text: "green +3.2% (04:00–08:00 UTC, closed)". */
export function candleText(k: Candle4h): string {
  const hh = (t: number) => new Date(t).toISOString().slice(11, 16);
  const win = k.openAt !== null ? ` (${hh(k.openAt)}–${hh(k.openAt + H4)} UTC, ${k.mode === 'closed' ? 'closed' : 'forming'})` : '';
  if (k.pct === null) return `${k.reason ?? 'no candle'}${win}`;
  return `${k.bullish ? 'green' : 'red'} ${k.pct >= 0 ? '+' : ''}${k.pct.toFixed(1)}%${win}`;
}
