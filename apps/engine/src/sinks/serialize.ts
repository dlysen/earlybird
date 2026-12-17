import type { LaunchEvent } from '@lh/shared';

/** JSON-safe LaunchEvent: bigints as decimal strings, detectedAt as ns string. */
export function serializeLaunch(e: LaunchEvent): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(e)) out[k] = typeof v === 'bigint' ? v.toString() : v;
  return out;
}
