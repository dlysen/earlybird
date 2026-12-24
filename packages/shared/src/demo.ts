/**
 * Demo mode (2026-12-22): the dashboard shows one shadow lane as the bot's book, in place of the real
 * trades. The lane is simulated (real launches, prices, taxes and gas; no order is ever sent).
 *
 * Turning it on switches every LIVE book to PAPER, and no book can be armed while it is on, so demo and
 * real buys never run together. Turning it off (or losing the Redis key) leaves the bot on PAPER: going
 * LIVE again always takes the 2-step confirm. Open LIVE positions keep their real exits throughout.
 */
import { z } from 'zod';

export const DEMO_KEY = 'lh:demo';
/** Lanes that can be the demo book (names from the engine's SHADOW_LANES); the first is the default. */
export const DEMO_LANES = ['shadow-lp-fast', 'shadow-lp', 'shadow-open', 'shadow-be-trail', 'shadow-2x-trail'] as const;
export const DemoLaneSchema = z.enum(DEMO_LANES);
export type DemoLane = z.infer<typeof DemoLaneSchema>;

const DemoSchema = z.object({ lane: DemoLaneSchema, by: z.string(), at: z.number() });
export type DemoState = z.infer<typeof DemoSchema>;

/** Redis value → demo state; null = off (missing or unreadable). */
export function parseDemo(v: string | null): DemoState | null {
  if (!v) return null;
  try {
    const p = DemoSchema.safeParse(JSON.parse(v));
    return p.success ? p.data : null;
  } catch {
    return null;
  }
}
