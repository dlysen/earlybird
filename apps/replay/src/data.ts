/** Phase 8 data: recorded launches + their decisions/outcomes (MariaDB) and per-block reserve paths (files). */
import { gunzipSync, gzipSync } from 'node:zlib';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { createPool } from '@lh/db';
type Pool = ReturnType<typeof createPool>;
import type { PathPoint } from './sim';

const UNSELLABLE = new Set(['sim-sell', 'sim-approve', 'scam-template']);

export const WBNB = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
export const PATH_DIR = process.env.REPLAY_DIR ?? join(import.meta.dirname, '../../../data/replay/paths');

export type LaunchRow = {
  id: string;
  token: string;
  pool: string;
  block: number;
  detectedAt: number;
  /** Entry-time reasons from the verdict ('too-old' dropped: it only means the window closed). */
  reasons: string[] | null;
  pass: boolean;
  /** A shadow lane or the real book got TRAPPED (sell sim failed) on this token. */
  sellFails: boolean;
  buyTaxBps: number;
  sellTaxBps: number;
  /** Actual paper results per book/lane for calibration: profile → { pnlWei, costWei, status }. */
  /** buyBlock = entry offset in blocks from the launch block (1 for detection + time to entry / 0.45 s). */
  actual: Record<string, { pnlWei: bigint; costWei: bigint; status: string; buyBlock: number | null }>;
};

export async function loadLaunches(db: Pool): Promise<LaunchRow[]> {
  const [ls] = (await db.query(
    `select l.id, l.token, l.pool, l.block, l.detected_at, v.hard_fails, v.pass
       from launches l left join verdicts v on v.launch_id = l.id
      where l.source = 'v2' and lower(l.quote) = ? and l.block is not null
      order by l.detected_at`,
    [WBNB],
  )) as unknown as [{ id: string; token: string; pool: string; block: string; detected_at: Date; hard_fails: unknown; pass: number | null }[]];
  const [ps] = (await db.query(
    `select p.launch_id, p.profile, p.status, p.cost_quote, p.gas_quote, p.proceeds_quote, p.buy_tax_bps, p.sell_tax_bps,
            timestampdiff(microsecond, l.detected_at, p.opened_at) / 1000 entry_ms
       from positions p join launches l on l.id = p.launch_id where p.launch_id is not null`,
  )) as unknown as [{ launch_id: string; profile: string; status: string; cost_quote: string; gas_quote: string; proceeds_quote: string | null; buy_tax_bps: number | null; sell_tax_bps: number | null; entry_ms: string | null }[]];
  const byLaunch = new Map<string, typeof ps>();
  for (const p of ps) byLaunch.set(p.launch_id, [...(byLaunch.get(p.launch_id) ?? []), p]);

  return ls.map((l) => {
    const pos = byLaunch.get(l.id) ?? [];
    const hf = typeof l.hard_fails === 'string' ? (JSON.parse(l.hard_fails) as string[]) : (l.hard_fails as string[] | null);
    const actual: LaunchRow['actual'] = {};
    for (const p of pos) {
      const cost = BigInt(p.cost_quote ?? '0');
      actual[p.profile] = { status: p.status, costWei: cost, pnlWei: BigInt(p.proceeds_quote ?? '0') - cost - BigInt(p.gas_quote ?? '0'), buyBlock: p.entry_ms === null ? null : 1 + Math.max(0, Math.round(Number(p.entry_ms) / 450)) };
    }
    const taxed = pos.find((p) => p.sell_tax_bps !== null);
    return {
      id: l.id,
      token: l.token.toLowerCase(),
      pool: l.pool.toLowerCase(),
      block: Number(l.block),
      detectedAt: l.detected_at.getTime(),
      reasons: l.pass === null ? null : (hf ?? []).filter((r) => r !== 'too-old'),
      pass: l.pass === 1,
      // unsellable: a paper lane got TRAPPED, or our own sim / template check said so at entry time
      sellFails: pos.some((p) => p.status === 'trapped') || (hf ?? []).some((r) => UNSELLABLE.has(r)),
      buyTaxBps: taxed?.buy_tax_bps ?? 0,
      sellTaxBps: taxed?.sell_tax_bps ?? 0,
      actual,
    };
  });
}

type PathFile = { launchId: string; pool: string; token: string; tokenIs0: boolean; from: number; to: number; points: [number, string, string][] };

const file = (pool: string) => join(PATH_DIR, `${pool.toLowerCase()}.json.gz`);
export const hasPath = (pool: string) => existsSync(file(pool));

export function savePath(f: PathFile): void {
  mkdirSync(PATH_DIR, { recursive: true });
  writeFileSync(file(f.pool), gzipSync(JSON.stringify(f)));
}

/** Reserves as (token, quote) per block offset from the launch block. */
export function loadPath(pool: string): { path: PathPoint[]; to: number; from: number } | null {
  if (!hasPath(pool)) return null;
  const f = JSON.parse(gunzipSync(readFileSync(file(pool))).toString()) as PathFile;
  return {
    from: f.from,
    to: f.to,
    path: f.points.map(([b, rt, rq]) => ({ b, rt: BigInt(rt), rq: BigInt(rq) })),
  };
}
