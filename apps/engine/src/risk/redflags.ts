/**
 * Red flags (docs/red-flags-study.md): patterns and wallets we never trade. Pure matcher; the flags
 * themselves live in MariaDB `red_flags` and are reloaded by main.ts.
 */
export type RedFlagKind = 'suffix' | 'code' | 'launcher' | 'wallet' | 'token' | 'name';

/** Token name / symbol as a flag value: NFKC, trimmed, lower case, single spaces, at most 66 chars. */
export const normName = (s: string): string => s.normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' ').slice(0, 66);
export type RedFlag = { id: number; kind: RedFlagKind; value: string; reason: string };

export type FlagSubject = {
  token: string;
  codeHash?: string | null | undefined;
  launcher?: string | null | undefined;
  creator?: string | null | undefined;
  lpAdder?: string | null | undefined;
  funder?: string | null | undefined;
  /** token symbol() and name(), as the contract reports them */
  symbol?: string | null | undefined;
  name?: string | null | undefined;
};

export type FlagHit = { flag: RedFlag; on: string };

export class RedFlags {
  private exact = new Map<string, RedFlag>(); // `${kind}:${value}`
  private suffixes: RedFlag[] = [];
  size = 0;

  set(flags: RedFlag[]): void {
    this.exact.clear();
    this.suffixes = [];
    for (const f of flags) {
      const v = f.kind === 'name' ? normName(f.value) : f.value.trim().toLowerCase();
      if (!v) continue;
      if (f.kind === 'suffix') this.suffixes.push({ ...f, value: v });
      else this.exact.set(`${f.kind}:${v}`, { ...f, value: v });
    }
    this.size = this.exact.size + this.suffixes.length;
  }

  has(kind: RedFlagKind, value: string): boolean {
    return this.exact.has(`${kind}:${kind === 'name' ? normName(value) : value.toLowerCase()}`);
  }

  /** Every enabled flag this launch hits (empty = clean as far as we know). */
  match(s: FlagSubject): FlagHit[] {
    const hits: FlagHit[] = [];
    const token = s.token.toLowerCase();
    for (const f of this.suffixes) if (token.endsWith(f.value)) hits.push({ flag: f, on: 'token' });
    const one = (kind: RedFlagKind, v: string | null | undefined, on: string) => {
      const f = v ? this.exact.get(`${kind}:${v.toLowerCase()}`) : undefined;
      if (f) hits.push({ flag: f, on });
    };
    one('token', token, 'token');
    one('code', s.codeHash, 'code');
    one('launcher', s.launcher, 'launcher');
    one('wallet', s.creator, 'creator');
    if (s.lpAdder !== s.creator) one('wallet', s.lpAdder, 'lp-adder');
    one('wallet', s.funder, 'funder');
    // a copycat series (P=NIS, GrokBot …): new contract and wallets each time, same name
    const sym = s.symbol ? normName(s.symbol) : '';
    const nm = s.name ? normName(s.name) : '';
    if (sym) one('name', sym, 'symbol');
    if (nm && nm !== sym) one('name', nm, 'name');
    return hits;
  }
}

/** Verdict reason for a hit, e.g. "red-flag:wallet:funder". */
export const flagReason = (h: FlagHit) => (h.flag.kind === 'wallet' ? `red-flag:wallet:${h.on}` : `red-flag:${h.flag.kind}`);
export const isRedFlagReason = (r: string) => r.startsWith('red-flag:');
