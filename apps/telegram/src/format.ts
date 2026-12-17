/** Pure text formatting for alerts and command replies (plain text: no Markdown escaping issues). */

export type Health = {
  mode?: string;
  head?: string | null;
  headAgeMs?: number | null;
  lagP50?: number | null;
  entries?: string;
  pausedFor?: string[];
  launches?: number | Record<string, number>;
  bnbUsd?: number | null;
  paper?: { open?: number; shadowOpen?: number; shadowEntries?: number; spentTodayBnb?: number; realizedTodayBnb?: number };
  startedAt?: number;
};

export type PositionRow = {
  id: string;
  symbol: string | null;
  token: string;
  profile: string | null;
  pnlBnb: number;
  pnlPct: number;
  lastMultiple: number | null;
  openFraction: number;
};

export type Pnl = {
  closed: number;
  wins: number;
  realizedBnb: number;
  open: number;
  unrealizedBnb: number;
  gasBnb: number;
  byProfile: Record<string, { n: number; wins: number; pnlBnb: number }>;
};

export const signed = (v: number, d = 6) => `${v > 0 ? '+' : ''}${v.toFixed(d)}`;
const usd = (bnb: number, px: number | null | undefined) => (px ? ` ($${(bnb * px).toFixed(2)})` : '');
export const ago = (ms: number) =>
  ms < 90_000 ? `${Math.round(ms / 1000)}s` : ms < 5_400_000 ? `${Math.round(ms / 60_000)} min` : `${(ms / 3_600_000).toFixed(1)} h`;

export function statusText(h: Health | null, kill: boolean, now = Date.now()): string {
  if (!h) return `Engine: DOWN (no heartbeat)\nKill switch: ${kill ? 'ON' : 'off'}`;
  const p = h.paper ?? {};
  return [
    `Engine: up ${h.startedAt ? ago(now - h.startedAt) : '?'} · mode ${h.mode ?? '?'}`,
    `Head ${h.head ?? '?'} · ${h.headAgeMs ?? '?'} ms old · lag p50 ${h.lagP50 ?? '?'} ms`,
    `Entries: ${h.entries === 'allowed' ? 'allowed' : `PAUSED (${(h.pausedFor ?? []).join(', ') || '?'})`}`,
    `Kill switch: ${kill ? 'ON' : 'off'}`,
    `Launches seen: ${launchesText(h.launches)}`,
    `Paper: ${p.open ?? 0} open · today spent ${(p.spentTodayBnb ?? 0).toFixed(4)} BNB · realized ${signed(p.realizedTodayBnb ?? 0)} BNB${usd(p.realizedTodayBnb ?? 0, h.bnbUsd)}`,
    `Shadow lanes: ${p.shadowOpen ?? 0} open · ${p.shadowEntries ?? 0} entries since start`,
  ].join('\n');
}

export function positionsText(rows: PositionRow[], bnbUsd?: number | null): string {
  if (!rows.length) return 'No open paper positions.';
  const total = rows.reduce((s, r) => s + r.pnlBnb, 0);
  const lines = rows
    .slice(0, 20)
    .map(
      (r) =>
        `${r.symbol ?? r.token.slice(0, 10)} [${r.profile ?? '?'}] ${r.lastMultiple !== null ? `${r.lastMultiple.toFixed(2)}x` : '–'} · ` +
        `${signed(r.pnlBnb)} BNB (${signed(r.pnlPct, 1)}%) · ${Math.round(r.openFraction * 100)}% held`,
    );
  if (rows.length > 20) lines.push(`… and ${rows.length - 20} more`);
  return `${rows.length} open · ${signed(total)} BNB${usd(total, bnbUsd)}\n${lines.join('\n')}`;
}

export function pnlText(title: string, d: Pnl, bnbUsd?: number | null): string {
  const lines = [
    title,
    `Realized ${signed(d.realizedBnb)} BNB${usd(d.realizedBnb, bnbUsd)} · ${d.closed} closed · win ${d.closed ? Math.round((d.wins / d.closed) * 100) : 0}%`,
    `Open ${d.open} · ${signed(d.unrealizedBnb)} BNB · gas ${d.gasBnb.toFixed(6)} BNB`,
  ];
  for (const [k, g] of Object.entries(d.byProfile)) lines.push(`  ${k}: ${g.n} closed · win ${Math.round((g.wins / g.n) * 100)}% · ${signed(g.pnlBnb)} BNB`);
  return lines.join('\n');
}

/** Calendar day and hour (0-23) of `t` in an IANA zone. */
export function zoned(t: number, timeZone: string): { day: string; hour: number } {
  const parts = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(t));
  const get = (k: string) => parts.find((p) => p.type === k)?.value ?? '';
  return { day: `${get('year')}-${get('month')}-${get('day')}`, hour: Number(get('hour')) };
}

/** Allowlist: comma/space separated chat ids; anything that is not an integer is dropped. */
export function parseChatIds(s: string | undefined): Set<string> {
  return new Set((s ?? '').split(/[\s,]+/).filter((x) => /^-?\d+$/.test(x)));
}

/** `/cmd@BotName args` → `cmd` (lowercase), or null for plain text. */
export function commandOf(text: string | undefined): string | null {
  const m = /^\/([a-z_]+)(?:@\w+)?(?:\s|$)/i.exec(text?.trim() ?? '');
  return m ? m[1]!.toLowerCase() : null;
}

/** Engine heartbeat sends launches per source ({v2: 3, v3: 1}); older builds sent one number. */
export function launchesText(l: number | Record<string, number> | undefined): string {
  if (l == null) return '?';
  if (typeof l === 'number') return String(l);
  const parts = Object.entries(l).filter(([, n]) => n > 0);
  if (!parts.length) return '0';
  const total = parts.reduce((a, [, n]) => a + n, 0);
  return `${total} (${parts.map(([k, n]) => `${k} ${n}`).join(', ')})`;
}


/** `/sell <symbol|token address|address prefix> <pct|all>` → what to sell, or a usage error. */
export function parseSell(text: string | undefined): { target: string; pct: number } | { error: string } {
  const usage = 'Usage: /sell <symbol or token address> <1-100 | all>\ne.g. /sell PQSP 50';
  const parts = (text ?? '').trim().split(/\s+/).slice(1);
  if (parts.length !== 2) return { error: usage };
  const [target, p] = parts as [string, string];
  const pct = p.toLowerCase() === 'all' ? 100 : Number(p.replace(/%$/, ''));
  if (!Number.isInteger(pct) || pct < 1 || pct > 100) return { error: usage };
  return { target, pct };
}

/** Find the open position a /sell target means: exact symbol (case-insensitive) or token address / prefix (≥ 6 chars). */
export function matchPosition<T extends { token: string; symbol: string | null }>(rows: T[], target: string): { hit: T } | { error: string } {
  const t = target.toLowerCase();
  const hits = t.startsWith('0x')
    ? t.length >= 6
      ? rows.filter((r) => r.token.toLowerCase().startsWith(t))
      : []
    : rows.filter((r) => (r.symbol ?? '').toLowerCase() === t);
  if (hits.length === 1) return { hit: hits[0]! };
  if (!hits.length) return { error: `No open position matches "${target}". /positions lists them.` };
  return { error: `"${target}" matches ${hits.length} positions; use the token address:\n${hits.map((h) => `${h.symbol ?? '?'} ${h.token}`).join('\n')}` };
}
