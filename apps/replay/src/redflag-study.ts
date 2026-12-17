/**
 * Red-flag study: what rug / TRAPPED launches have in common, and who is behind them.
 *
 *   pnpm --filter @lh/replay redflags            # trace missing origins, write docs/red-flags-study.md
 *   pnpm --filter @lh/replay redflags -- --seed  # ... and add the findings to red_flags (source 'study')
 *
 * Origins (creator / LP adder / launcher / funder) come from risk/origin.ts over the public RPC,
 * which keeps ~12 h of logs and ~75 min of state: older launches get creator + launcher only.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { createPool } from '@lh/db';
import { loadDbConfig } from '@lh/shared';
import { createPublicClient, http, type Address, type Hex } from 'viem';
import { traceOrigin } from '../../engine/src/risk/origin';

const SEED = process.argv.includes('--seed');
const RPC = process.env.ORIGIN_RPC_URL ?? 'https://bsc-rpc.publicnode.com';
const MAX_FUNDER_NONCE = Number(process.env.RED_FLAG_MAX_FUNDER_NONCE ?? 5000);
const OUT = join(import.meta.dirname, '../../../docs/red-flags-study.md');
// the owner's examples (2026-12-06): GrokBot, same code / launcher / 7777 pattern
const EXAMPLES = ['0xb30e557bd72f00e34e6eea0634186f6f6eed7777', '0x1ed98ebd4eb0fa1f3e3327a713f8321918c47777'];

const db = createPool(loadDbConfig());
const client = createPublicClient({ transport: http(RPC, { timeout: 10_000, retryCount: 2 }) });
const q = async <T>(s: string, a: unknown[] = []) => (await db.query(s, a))[0] as T[];

type Row = {
  id: string; token: string; tx: Hex | null; block: string | null; name: string | null; code: string | null; lp: string | null; forged: number | null;
  creator: string | null; funder: string | null; adder: string | null; launcher: string | null;
  npos: number; trapped: number; roi: number | null; detected: Date;
};

// ---- 1. trace origins still missing (inside the RPC log window) ----
const head = await client.getBlockNumber();
const missing = await q<{ id: string; token: Address; tx: Hex | null }>(
  'select id, token, tx_hash tx from launches where deployer is null and block is not null and block > ? order by block desc',
  [Number(head) - 90_000],
);
let i = 0;
let traced = 0;
const work = async () => {
  while (i < missing.length) {
    const r = missing[i++]!;
    const o = await traceOrigin(client as never, { token: r.token.toLowerCase() as Address, txHash: r.tx ?? undefined });
    if (o.creator || o.lpAdder) {
      await db.query('update launches set deployer = ?, funder = ?, lp_adder = ?, launcher = ? where id = ?', [o.creator, o.funder, o.lpAdder, o.launcher, r.id]);
      traced++;
    }
  }
};
await Promise.all(Array.from({ length: 4 }, work));
console.log(`traced ${traced} of ${missing.length} launches missing an origin`);

// ---- 2. load everything ----
const rows = await q<Row>(`
  select l.id, lower(l.token) token, l.tx_hash tx, l.block, c.token_name name, c.code_hash code, c.lp_status lp, c.supply_forged forged,
         lower(l.deployer) creator, lower(l.funder) funder, lower(l.lp_adder) adder, lower(l.launcher) launcher, l.detected_at detected,
         (select count(*) from positions p where p.launch_id = l.id) npos,
         (select count(*) from positions p where p.launch_id = l.id and p.status = 'trapped') trapped,
         (select avg((p.proceeds_quote - p.cost_quote - p.gas_quote) / p.cost_quote) from positions p
           where p.launch_id = l.id and p.profile = 'shadow-lp' and p.status <> 'open') roi
  from launches l left join launch_checks c on c.launch_id = l.id`);
const rugged = (r: Row) => r.lp === 'removed' || r.lp === 'drained' || !!r.forged;
const bad = (r: Row) => rugged(r) || Number(r.trapped) > 0;

type G = { key: string; n: number; bad: number; trapped: number; entered: number; roi: number | null; s7777: number };
function group(key: (r: Row) => string | null, min: number): G[] {
  const m = new Map<string, Row[]>();
  for (const r of rows) {
    const k = key(r);
    if (k) (m.get(k) ?? m.set(k, []).get(k)!).push(r);
  }
  return [...m]
    .filter(([, v]) => v.length >= min)
    .map(([k, v]) => {
      const e = v.filter((r) => r.roi !== null);
      return {
        key: k, n: v.length, bad: v.filter(bad).length, trapped: v.filter((r) => Number(r.trapped) > 0).length,
        entered: e.length, roi: e.length ? e.reduce((s, r) => s + Number(r.roi), 0) / e.length : null,
        s7777: v.filter((r) => r.token.endsWith('7777')).length,
      };
    })
    .sort((a, b) => b.n - a.n);
}
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : '–');
const roi = (g: G) => (g.roi === null ? '–' : `${g.roi >= 0 ? '+' : ''}${Math.round(g.roi * 100)}%`);
const short = (a: string) => `${a.slice(0, 8)}…${a.slice(-4)}`;
const lines: string[] = [];
const say = (s = '') => lines.push(s);
const table = (gs: G[], label: string, fmtKey = (k: string) => `\`${k}\``) => {
  say(`| ${label} | Launches | Rugged / trapped | Trapped us | Lane ROI (shadow-lp) | 7777 |`);
  say('|---|---|---|---|---|---|');
  for (const g of gs) say(`| ${fmtKey(g.key)} | ${g.n} | ${pct(g.bad, g.n)} | ${g.trapped} | ${roi(g)} (${g.entered}) | ${g.s7777} |`);
  say();
};

const all = group(() => 'all', 1)[0]!;
const suffix = group((r) => r.token.slice(-4), 8);
const codes = group((r) => r.code, 8);
const launchers = group((r) => (r.creator ? (r.launcher ?? 'plain deploy') : null), 3);
const creators = group((r) => r.creator, 1);
const funders = group((r) => r.funder, 2);
const withOrigin = rows.filter((r) => r.creator);
const known = new Map<string, Row[]>(); // wallet -> launches it created or added LP to
for (const r of rows) for (const w of [r.creator, r.adder]) if (w) (known.get(w) ?? known.set(w, []).get(w)!).push(r);
const hop = rows.filter((r) => r.funder && known.get(r.funder)?.some((k) => k.id !== r.id && k.detected < r.detected));

// ---- 3. what to flag ----
const flags: { kind: string; value: string; reason: string }[] = [];
const seen = new Set<string>();
const add = (kind: string, value: string, reason: string) => {
  const k = `${kind}:${value}`;
  if (!seen.has(k)) seen.add(k), flags.push({ kind, value, reason });
};
add('suffix', '7777', `study: ${suffix.find((g) => g.key === '7777')?.n ?? 0} launches, ${pct(suffix.find((g) => g.key === '7777')?.bad ?? 0, suffix.find((g) => g.key === '7777')?.n ?? 1)} rugged/trapped`);
for (const t of EXAMPLES) add('token', t, 'study: owner example (GrokBot)');
// code templates / launchers: mostly rugs AND bad for us (traps or a losing lane); plain ERC-20 code used by
// honest and rug launches alike stays allowed
const harmful = (g: G) => g.bad / g.n >= 0.86 && (g.trapped / g.n >= 0.1 || (g.roi !== null && g.roi < 0.2));
for (const g of codes.filter(harmful)) add('code', g.key, `study: code template, ${g.n} launches, ${pct(g.bad, g.n)} rugged, ${g.trapped} trapped us, lane ROI ${roi(g)}`);
for (const g of launchers.filter((g) => g.key !== 'plain deploy' && g.n >= 20 && harmful(g)))
  add('launcher', g.key, `study: launcher, ${g.n} launches, ${pct(g.bad, g.n)} rugged, ${g.trapped} trapped us, lane ROI ${roi(g)}`);
let funderSkipped = 0;
for (const r of rows.filter(bad)) {
  const why = `${r.name ?? r.token.slice(0, 10)} ${r.token} ${Number(r.trapped) ? 'trapped us' : r.lp === 'drained' ? 'drained' : 'LP pulled'}`;
  if (r.creator) add('wallet', r.creator, `study: creator of ${why}`);
  if (r.adder && r.adder !== r.creator) add('wallet', r.adder, `study: LP adder of ${why}`);
  if (r.funder && !seen.has(`wallet:${r.funder}`)) {
    const n = await client.getTransactionCount({ address: r.funder as Address }).catch(() => Number.MAX_SAFE_INTEGER);
    if (n <= MAX_FUNDER_NONCE) add('wallet', r.funder, `study: funder of ${why}`);
    else funderSkipped++;
  }
}

// ---- 4. report ----
const first = rows.map((r) => r.detected).sort((a, b) => +a - +b)[0];
say('# Red-flag study: what rugs and traps have in common');
say();
say(`Generated ${new Date().toISOString().slice(0, 16)} UTC by \`pnpm --filter @lh/replay redflags\`. ${rows.length} recorded launches since ${first?.toISOString().slice(0, 16)} UTC; ${withOrigin.length} with a traced creator (public RPC keeps ~12 h of logs, ~75 min of state).`);
say();
say(`**Base rate: ${pct(all.bad, all.n)} of all launches end with the LP pulled, the pool drained or us trapped.** "It rugged" alone separates nothing; what helps is recognising *who and what* is behind a launch before entry. Lane ROI = average return of the shadow-lp paper lane on the launches it entered (count in brackets).`);
say();
say('## Token address suffix');
table(suffix, 'Suffix');
say('## Code templates (runtime code fingerprint, metadata stripped)');
table(codes.slice(0, 15), 'Fingerprint', (k) => `\`${short(k)}\``);
say('## Launcher (the contract the token-creation tx called)');
table(launchers.slice(0, 10), 'Launcher', (k) => (k === 'plain deploy' ? 'plain deploy (no launcher)' : `\`${k}\``));
say('## Who is behind them');
say();
say(`- **Creators are throwaway wallets:** ${creators.length} different creators made ${withOrigin.length} traced launches; the creator also added the LP in ${withOrigin.filter((r) => r.adder && r.adder === r.creator).length} of them. Blocking only creators catches little.`);
say(`- **Funders link them (hop chain):** ${hop.length} launches were funded by a wallet that had *earlier* created or added LP to another launch here: launch A, rug, fund a fresh wallet, launch B. Flagging creators, LP adders **and** funders of every rug catches the next hop.`);
say(`- Funders that paid several creators:`);
say();
table(funders.slice(0, 10), 'Funder');
say('## Flags this study adds (`--seed`)');
say();
const by = (k: string) => flags.filter((f) => f.kind === k).length;
say(`suffix ${by('suffix')} · token ${by('token')} · code ${by('code')} · launcher ${by('launcher')} · wallet ${by('wallet')} (${funderSkipped} funders skipped: more than ${MAX_FUNDER_NONCE} txs, likely an exchange).`);
say();
say('Code templates and launchers are flagged only when they mostly rug **and** hurt us (≥ 10% trapped, or lane ROI under +20%); a common template that also carries the winners stays allowed. Every flag can be disabled on the dashboard (Red flags page). From now on the engine traces every launch and auto-flags the wallets behind each new rug or trap.');
say();
for (const f of flags.filter((f) => f.kind !== 'wallet')) say(`- \`${f.kind}\` \`${f.value}\`: ${f.reason}`);
writeFileSync(OUT, `${lines.join('\n')}\n`);
console.log(`wrote ${OUT}`);

if (SEED) {
  let added = 0;
  for (const f of flags) {
    const [r] = await db.query("insert ignore into red_flags (kind, value, reason, source, created_by) values (?, ?, ?, 'study', 'redflag-study')", [f.kind, f.value.toLowerCase(), f.reason.slice(0, 255)]);
    added += (r as { affectedRows: number }).affectedRows;
  }
  console.log(`seeded ${added} new red flags (${flags.length} found)`);
} else console.log(`${flags.length} flags found; run with --seed to add them`);
await db.end();
