/**
 * Scout tokens (docs/scout.md): a slow book next to the sniper. Tokens 48 h to 30 d old (our own
 * launches + BSC tokens from DexScreener's profile / boost lists) are re-checked against the Scout
 * standard (scout/gates.ts) every SCOUT_CHECK_MIN (passing ones every SCOUT_PASSING_CHECK_MIN).
 * A token that fails drops to `failed` with the reason, and is removed after SCOUT_REMOVE_AFTER
 * failures in a row (a rug removes it for good).
 *
 * Off the hot path: own timer, one token at a time per worker (3 workers), every chain read on the
 * read node / origin RPC, never awaited by discovery or trading.
 *
 * Hooks: `onPassing` fires when a token turns green (auto mode buys there), `onFailing` on every failed
 * check of a held token (auto-mode exits sell there).
 */
import type { Address, Hex } from '@lh/shared';
import type { PublicClient } from 'viem';
import { parseAbi } from 'viem';
import type { BuySim } from '../execution/live';
import type { GeckoHolders } from './geckoterminal';
import { candle4h, candleText, type Candle4h, type CandleMode, type Ohlc } from '@lh/shared';
import { goplusInsiderPct, goplusTop10Pct, type GoPlusHolders } from './goplus';
import { simulateRoundTrip, type RoundTrip } from '../execution/paperSim';
import type { LaunchCheck, LaunchChecker } from '../risk/launchChecks';
import { probeLimits, type Limits } from '../risk/limits';
import { checkOwnership, type OwnershipStatus } from '../risk/ownership';
import { scanBytecode } from '../risk/static';
import type { GeckoPool } from './geckoterminal';
import { bestWbnbPair, siteUp, type DexCandidate, type DexPair, type Links } from './dexscreener';
import { evaluateGates, nextStatus, scoutScore, type Gate, type ManualFace, type ScoutInputs, type ScoutStatus, type ScoutThresholds } from './gates';
import type { HolderIndex } from './holdersIncremental';

/** Holder data the holders gate reads (gates.ts ScoutInputs.holders). */
type ScoutHolders = NonNullable<ScoutInputs['holders']>;
const PAIR = parseAbi(['function factory() view returns (address)', 'function token0() view returns (address)', 'function token1() view returns (address)']);
const ERC20 = parseAbi(['function totalSupply() view returns (uint256)', 'function balanceOf(address) view returns (uint256)']);
/** BSC: 0.45 s blocks since the Fermi fork (Jan 2026); Scout tokens are ≤ 30 d old. */
const BLOCK_MS = 450;
/** Holder index starts this far before the pair (the mint is usually shortly before the LP add). */
const HOLDER_MARGIN_BLOCKS = 192_000n; // ~1 day

export type ScoutRow = {
  chainId: number;
  token: string;
  pair: string | null;
  source: 'ours' | 'dexscreener' | 'geckoterminal';
  launchId: string | null;
  name: string | null;
  symbol: string | null;
  pairCreatedAt: number | null;
  status: ScoutStatus;
  failedGate: string | null;
  failReason: string | null;
  failStreak: number;
  rugged: boolean;
  score: number | null;
  /** the Scout gates, then the buy-timing "4h candle" chip (not a gate) on a passing token */
  gates: RowGate[] | null;
  links: Links | null;
  liqUsd: number | null;
  vol24Usd: number | null;
  priceUsd: number | null;
  mcapUsd: number | null;
  holders: number | null;
  autoBought: boolean;
  firstSeen: number;
  checkedAt: number | null;
  passedAt: number | null;
  // in memory (rebuilt on load)
  liqPeakUsd?: number | null;
  priceMaxUsd?: number | null;
  profile?: boolean;
  boosted?: boolean;
  /** ours: launch facts for the LP check, insiders and red flags */
  launch?: { txHash: Hex | null; block: bigint | null; deployer: string | null; funder: string | null; lpAdder: string | null; launcher: string | null } | null;
  research?: 'legit' | 'unclear' | 'avoid' | null;
  /** buy timing: the 4 h candle (passing tokens only; null = not checked / SCOUT_CANDLE_4H=off) */
  candle4h?: Candle4h | null;
  prevHolders?: number | null;
  prevVol?: number | null;
};

/** A gate, or the "4h candle" buy-timing chip stored after them (never counted in the status). */
export type RowGate = Omit<Gate, 'id'> & { id: Gate['id'] | 'candle4h' };

export type ScoutStore = {
  loadScout(chainId: number): Promise<ScoutRow[]>;
  saveScout(r: ScoutRow): Promise<void>;
  saveScoutCheck(r: ScoutRow, top10Bps: number | null): Promise<void>;
  /** Our launches 0–maxAgeD old, V2 / WBNB, not rugged, with their launch facts. */
  ourCandidates(chainId: number, maxAgeD: number): Promise<{ token: string; pair: string; launchId: string; detectedAt: number; symbol: string | null; name: string | null; priceMaxBnb: number | null; launch: NonNullable<ScoutRow['launch']> }[]>;
  latestRating(chainId: number, token: string): Promise<'legit' | 'unclear' | 'avoid' | null>;
  /** The owner's "Face found" link for this token, if any. */
  manualFace?(chainId: number, token: string): Promise<ManualFace | null>;
};

export type ScoutDeps = {
  chainId: number;
  wbnb: Address;
  router: Address;
  v2Factory: Address;
  client: PublicClient;
  dex: { candidates(): Promise<DexCandidate[]>; pairs(tokens: string[]): Promise<DexPair[]> };
  /** BSC PancakeSwap V2 / WBNB pools by 24 h volume (GeckoTerminal); DexScreener's lists are mostly Solana */
  gecko?: { candidates(): Promise<GeckoPool[]> };
  store: ScoutStore;
  checker: LaunchChecker;
  holders: HolderIndex;
  /**
   * Holder count + top-10 share from GeckoTerminal (2026-12-08). Preferred: the public RPC keeps logs for only
   * ~2-3 h, so our Transfer-log index can't see a 48 h+ token's history and undercounts badly.
   */
  holderInfo?(token: string): Promise<GeckoHolders | null>;
  /** GoPlus top holders (2026-12-08): the top-10 / insider share when GT has no breakdown, or GT failed. */
  goplus?(token: string): Promise<GoPlusHolders | null>;
  /** 4 h candles of a pool (GeckoTerminal OHLCV, newest first); with candleMode, the buy-timing check */
  candles?(pool: string, token: string, fresh: boolean): Promise<Ohlc[]>;
  candleMode?: CandleMode;
  redFlags(s: { token: string; codeHash: string | null; symbol: string | null; name: string | null; launch: ScoutRow['launch'] }): string[];
  verified(token: Address): Promise<'verified' | 'unverified' | 'unknown'>;
  bnbUsd(): number;
  thresholds: ScoutThresholds;
  checkMs: number;
  passingCheckMs: number;
  smallWei: bigint;
  bigWei: bigint;
  /**
   * Our executor's exact guarded buy as a simulation (LIVE configured only): a token our executor can't
   * buy-and-test-sell fails `sellable`, even when the router round trip works.
   */
  execSim?(a: { token: Address; pair: Address; sizeWei: bigint; expectedTokens: bigint; head: bigint }): Promise<BuySim | null>;
  /** every check that ends green (auto mode buys here; once per token) */
  onPassing?(r: ScoutRow): void;
  /** a token failed a check (streak = failures in a row) */
  onFailing?(r: ScoutRow): void;
  publish?(r: ScoutRow): void;
  log(m: string): void;
  /** test hook */
  now?(): number;
  siteUp?(u: string): Promise<boolean>;
  maxCandidates?: number;
};

export class Scout {
  readonly rows = new Map<string, ScoutRow>();
  private timer: NodeJS.Timeout | null = null;
  private lastCandidates = 0;
  private running = false;
  private readonly sites = new Map<string, { up: boolean; at: number }>();
  private readonly forced = new Set<string>();
  checks = 0;
  errors = 0;

  constructor(private readonly d: ScoutDeps) {}

  /** New holder floor (Settings → Trade size); each token meets it at its next check. */
  setMinHolders(n: number): void {
    if (n === this.d.thresholds.minHolders) return;
    this.d.log(`[scout] min holders ${this.d.thresholds.minHolders} → ${n}`);
    this.d.thresholds.minHolders = n;
  }

  private now(): number {
    return this.d.now ? this.d.now() : Date.now();
  }

  async start(): Promise<void> {
    for (const r of await this.d.store.loadScout(this.d.chainId)) this.rows.set(r.token, r);
    this.d.log(`[scout] loaded ${this.rows.size} tokens (${this.count('passing')} passing)`);
    this.timer = setInterval(() => void this.tick(), 60_000);
    this.timer.unref();
    setTimeout(() => void this.tick(), 20_000).unref();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  count(s: ScoutStatus): number {
    let n = 0;
    for (const r of this.rows.values()) if (r.status === s) n++;
    return n;
  }

  get(token: string): ScoutRow | undefined {
    return this.rows.get(token.toLowerCase());
  }

  /** Re-check one token at the next tick (dashboard "re-check" / before a buy). */
  recheckSoon(token: string): boolean {
    const r = this.rows.get(token.toLowerCase());
    if (!r) return false;
    this.forced.add(r.token);
    return true;
  }

  /** Check one token now (used right before a buy). */
  async checkNow(token: string): Promise<ScoutRow | null> {
    const r = this.rows.get(token.toLowerCase());
    if (!r) return null;
    const [p] = await this.d.dex.pairs([r.token]).then((ps) => [bestWbnbPair(ps, r.token, this.d.wbnb)]).catch(() => [null]);
    await this.check(r, p ?? null);
    return r;
  }

  async tick(): Promise<void> {
    if (this.running) return;
    this.running = true;
    try {
      const now = this.now();
      if (now - this.lastCandidates >= this.d.checkMs) {
        this.lastCandidates = now;
        await this.refreshCandidates().catch((e: Error) => this.d.log(`[scout] candidates failed: ${e.message}`));
      }
      const due = [...this.rows.values()].filter((r) => this.forced.has(r.token) || this.isDue(r, now));
      this.forced.clear();
      if (!due.length) return;
      const pairs = await this.d.dex.pairs(due.map((r) => r.token)).catch((e: Error) => (this.d.log(`[scout] pairs failed: ${e.message}`), [] as DexPair[]));
      const queue = [...due];
      const worker = async () => {
        for (let r = queue.shift(); r; r = queue.shift()) {
          await this.check(r, bestWbnbPair(pairs, r.token, this.d.wbnb)).catch((e: Error) => {
            this.errors++;
            this.d.log(`[scout] check ${r!.symbol ?? r!.token} failed: ${e.message.split('\n')[0]}`);
          });
        }
      };
      await Promise.all([worker(), worker(), worker()]);
    } finally {
      this.running = false;
    }
  }

  private isDue(r: ScoutRow, now: number): boolean {
    if (r.rugged) return false;
    const since = now - (r.checkedAt ?? 0);
    if (r.status === 'removed') return since >= 6 * 3_600_000; // may come back if it passes later
    if (r.status === 'passing') return since >= this.d.passingCheckMs;
    return since >= this.d.checkMs;
  }

  private async refreshCandidates(): Promise<void> {
    const t = this.d.thresholds;
    const now = this.now();
    let added = 0;
    const cap = this.d.maxCandidates ?? 400;
    const active = () => [...this.rows.values()].filter((r) => r.status !== 'removed').length;
    // ours: launches we detected (LP facts known)
    for (const o of await this.d.store.ourCandidates(this.d.chainId, t.maxAgeD).catch(() => [])) {
      if (this.rows.has(o.token) || active() >= cap) continue;
      const usd = this.d.bnbUsd();
      this.rows.set(o.token, this.blank({ token: o.token, pair: o.pair, source: 'ours', launchId: o.launchId, symbol: o.symbol, name: o.name, pairCreatedAt: o.detectedAt, launch: o.launch, priceMaxUsd: o.priceMaxBnb && usd ? o.priceMaxBnb * usd : null }));
      added++;
    }
    // DexScreener: profiles + boosts on BSC; GeckoTerminal: the busiest V2 / WBNB pools.
    // DexScreener pairs then give every new token its age, liquidity and links.
    const cands = await this.d.dex.candidates().catch((e: Error) => (this.d.log(`[scout] dexscreener lists failed: ${e.message}`), [] as DexCandidate[]));
    const gecko = this.d.gecko
      ? await this.d.gecko.candidates().catch((e: Error) => (this.d.log(`[scout] geckoterminal failed: ${e.message}`), [] as GeckoPool[]))
      : [];
    const src = new Map<string, { source: 'dexscreener' | 'geckoterminal'; profile: boolean; boost: boolean }>();
    for (const c of cands) if (!this.rows.has(c.token)) src.set(c.token, { source: 'dexscreener', profile: c.profile, boost: c.boost });
    for (const g of gecko) {
      if (this.rows.has(g.token) || src.has(g.token)) continue;
      if (g.createdAt !== null && now - g.createdAt > t.maxAgeD * 86_400_000) continue; // old: skip the pairs lookup
      if (g.liqUsd !== null && g.liqUsd < t.minLiqUsd * 0.5) continue;
      src.set(g.token, { source: 'geckoterminal', profile: false, boost: false });
    }
    const fresh = [...src.keys()];
    if (fresh.length) {
      const pairs = await this.d.dex.pairs(fresh);
      for (const token of fresh) {
        if (active() >= cap) break;
        const c = src.get(token)!;
        const p = bestWbnbPair(pairs, token, this.d.wbnb);
        if (!p || (p.liqUsd ?? 0) < t.minLiqUsd * 0.5) continue; // no V2/WBNB route, or far below the floor
        if (p.pairCreatedAt && now - p.pairCreatedAt > t.maxAgeD * 86_400_000) continue;
        this.rows.set(token, this.blank({ token, pair: p.pair, source: c.source, symbol: p.symbol, name: p.name, pairCreatedAt: p.pairCreatedAt, links: p.links, profile: c.profile, boosted: c.boost || p.boosted }));
        added++;
      }
    }
    for (const c of cands) {
      const r = this.rows.get(c.token);
      if (r) {
        r.profile ||= c.profile;
        r.boosted ||= c.boost;
      }
    }
    if (added) this.d.log(`[scout] +${added} candidates (${this.rows.size} tracked)`);
  }

  private blank(x: Partial<ScoutRow> & Pick<ScoutRow, 'token' | 'source'>): ScoutRow {
    const r: ScoutRow = {
      chainId: this.d.chainId, pair: null, launchId: null, name: null, symbol: null, pairCreatedAt: null, status: 'watching', failedGate: null, failReason: null,
      failStreak: 0, rugged: false, score: null, gates: null, links: null, liqUsd: null, vol24Usd: null, priceUsd: null, mcapUsd: null, holders: null,
      autoBought: false, firstSeen: this.now(), checkedAt: null, passedAt: null, ...x,
    };
    r.token = r.token.toLowerCase();
    void this.d.store.saveScout(r).catch(() => {});
    return r;
  }

  private async site(u: string): Promise<boolean> {
    const c = this.sites.get(u);
    if (c && this.now() - c.at < 6 * 3_600_000) return c.up;
    const up = await (this.d.siteUp ?? siteUp)(u);
    this.sites.set(u, { up, at: this.now() });
    if (this.sites.size > 5_000) this.sites.delete(this.sites.keys().next().value!);
    return up;
  }

  /** One check: market data (DexScreener), chain reads, gates, status, hooks, save. */
  async check(r: ScoutRow, p: DexPair | null): Promise<void> {
    const t = this.d.thresholds;
    const now = this.now();
    const token = r.token as Address;
    this.checks++;
    if (p) {
      r.pair ??= p.pair;
      r.name ??= p.name;
      r.symbol ??= p.symbol;
      r.pairCreatedAt ??= p.pairCreatedAt;
      r.links = p.links;
      r.liqUsd = p.liqUsd;
      r.vol24Usd = p.vol24Usd;
      r.priceUsd = p.priceUsd;
      r.mcapUsd = p.mcapUsd;
      r.boosted ||= p.boosted;
    }
    const pair = (p?.pair ?? r.pair) as Address | null;
    if (r.liqUsd !== null) r.liqPeakUsd = Math.max(r.liqPeakUsd ?? 0, r.liqUsd);
    if (r.priceUsd !== null) r.priceMaxUsd = Math.max(r.priceMaxUsd ?? 0, r.priceUsd);

    // chain: route, LP / mint / price, owner, code, sims, verification (in parallel)
    const [route, lc, owner, code, sim, limits, verified, supply, head] = await Promise.all([
      pair ? this.v2Wbnb(pair, token) : Promise.resolve(false),
      pair ? this.lpCheck(r, pair) : Promise.resolve(null),
      checkOwnership(this.d.client as never, token).then((o) => o.status as OwnershipStatus).catch(() => null),
      this.d.client.getCode({ address: token }).catch(() => undefined),
      pair ? simulateRoundTrip(this.d.client, { router: this.d.router, wbnb: this.d.wbnb, token, sizeWei: this.d.smallWei }).catch(() => null) : Promise.resolve(null as RoundTrip | null),
      pair ? probeLimits(this.d.client, { router: this.d.router, wbnb: this.d.wbnb, token, smallWei: this.d.smallWei, bigWei: this.d.bigWei }).catch(() => null) : Promise.resolve(null as Limits | null),
      this.d.verified(token).catch(() => 'unknown' as const),
      this.d.client.readContract({ address: token, abi: ERC20, functionName: 'totalSupply' }).catch(() => null),
      this.d.client.getBlockNumber().catch(() => null),
    ]);
    if (!p && lc && lc.liqNow !== null) r.liqUsd = lc.liqNow * this.d.bnbUsd(); // DexScreener down: chain liquidity
    // the router sim passed: now the exact buy a LIVE Scout buy sends (executor + same-tx test-sell)
    const ex =
      pair && route && sim?.ok && head !== null && this.d.execSim
        ? await this.d.execSim({ token, pair, sizeWei: this.d.smallWei, expectedTokens: sim.qty, head }).catch(() => null)
        : null;
    const rugged = !!lc && (lc.lp === 'removed' || lc.lp === 'drained');
    const flags = this.d.redFlags({ token, codeHash: lc?.codeHash ?? null, symbol: r.symbol, name: r.name, launch: r.launch ?? null });
    if (verified === 'unverified') flags.push('unverified source');

    const website = r.links?.websites[0];
    const face = (await this.d.store.manualFace?.(this.d.chainId, r.token).catch(() => null)) ?? null;
    const inputs: ScoutInputs = {
      now,
      pairCreatedAt: r.pairCreatedAt,
      v2Wbnb: pair ? route : false,
      lp: lc ? { status: lc.lp, burnedBps: lc.lpBurnedBps, lockedBps: lc.lpLockedBps, unlockAt: lc.lpUnlockAt } : null,
      liqUsd: r.liqUsd,
      liqPeakUsd: r.liqPeakUsd ?? null,
      upgradeable: lc?.upgradeable ?? null,
      mint: lc?.mint ?? null,
      owner,
      scan: scanBytecode(code as Hex | undefined),
      sim: sim ? (sim.ok ? { ok: true, buyTaxBps: sim.buyTaxBps, sellTaxBps: sim.sellTaxBps } : { ok: false, stage: sim.stage, error: sim.error }) : null,
      exec: ex ? (ex.ok ? { ok: true, gasUsed: Number(ex.gasUsed) } : { ok: false, error: ex.error }) : null,
      limits,
      holders: null,
      vol24Usd: p?.vol24Usd ?? null,
      buys24: p?.buys24 ?? null,
      sells24: p?.sells24 ?? null,
      priceUsd: r.priceUsd,
      priceMaxUsd: r.priceMaxUsd ?? null,
      redFlags: flags,
      knownScam: lc ? lc.knownScam : null,
      links: r.links,
      websiteUp: website ? await this.site(website) : null,
      faceManual: face,
    };
    let gates = evaluateGates(inputs, t);
    let top10: number | null = null;
    // holders last and only when everything else passes (the index can take many log calls)
    const others = gates.filter((x) => x.id !== 'holders' && x.id !== 'age');
    if (!rugged && pair && head !== null && supply && others.every((x) => x.pass !== false)) {
      const gt = this.d.holderInfo ? await this.geckoHolders(token, pair, supply).catch((e: Error) => (this.d.log(`[scout] GT holders ${r.symbol ?? token}: ${e.message.split('\n')[0]}`), null)) : null;
      // GT has no top-10 breakdown (or nothing): GoPlus's top-holder list fills it in
      const both = !gt || gt.top10Bps === null ? await this.withGoPlus(token, pair, gt, r.symbol) : gt;
      if (both) {
        inputs.holders = both;
        top10 = both.top10Bps;
        r.prevHolders = r.holders;
        r.holders = both.holders;
      } else {
        // fallback: our own index, used only when it saw the whole history (not `partial`)
        const start = this.holderStart(r, head);
        const h = await this.d.holders
          .update({ token, pool: pair, startBlock: start, head, supply, insiders: [r.launch?.deployer, r.launch?.lpAdder, r.launch?.funder], startTolerance: HOLDER_MARGIN_BLOCKS })
          .catch((e: Error) => (this.d.log(`[scout] holders ${r.symbol ?? token}: ${e.message.split('\n')[0]}`), null));
        if (h && h.complete && !h.partial) {
          inputs.holders = { ...h, source: 'logs' };
          top10 = h.top10Bps;
          r.prevHolders = r.holders;
          r.holders = h.holders;
        }
      }
      gates = evaluateGates(inputs, t);
    } else if (others.some((x) => x.pass === false)) {
      gates = gates.map((x) => (x.id === 'holders' && x.pass === null ? { ...x, value: 'skipped' } : x));
    }

    const before = r.status;
    const n = nextStatus(gates, { status: r.status, failStreak: r.failStreak, rugged: r.rugged }, rugged, t.removeAfter);
    r.status = n.status;
    r.failStreak = n.failStreak;
    r.rugged = n.rugged;
    r.failedGate = n.failed?.id ?? null;
    r.failReason = n.failed ? `${n.failed.reason ?? n.failed.value}`.slice(0, 160) : null;
    r.gates = gates;
    r.checkedAt = now;
    r.research = await this.d.store.latestRating(this.d.chainId, r.token).catch(() => r.research ?? null);
    r.score = scoutScore({
      gates,
      verified: verified === 'verified' ? true : verified === 'unverified' ? false : null,
      links: withFace(r.links, face),
      profile: !!r.profile,
      boosted: !!r.boosted,
      lockDays: lc?.lpUnlockAt ? (lc.lpUnlockAt - now) / 86_400_000 : null,
      burnedBps: lc?.lpBurnedBps ?? null,
      holdersGrowth: r.prevHolders != null && r.holders != null ? r.holders - r.prevHolders : null,
      volTrend: r.prevVol != null && r.vol24Usd != null ? r.vol24Usd - r.prevVol : null,
      research: r.research ?? null,
    });
    r.prevVol = r.vol24Usd;
    // buy timing (not a gate): a passing token is bought only on a bullish 4 h candle
    const wasGreen = r.candle4h?.bullish ?? null;
    r.candle4h = r.status === 'passing' && pair ? await this.candle(r, pair, now) : null;
    if (r.candle4h) {
      const k = r.candle4h;
      r.gates = [...gates, { id: 'candle4h', pass: k.pct === null && k.reason?.startsWith('candle data') ? null : k.bullish, value: candleText(k), reason: k.bullish ? 'buy allowed' : 'buy waits for a green 4h candle' }];
      if (before === 'passing' && wasGreen !== null && wasGreen !== k.bullish) this.d.log(`[scout] ${r.symbol ?? r.token} 4h candle ${k.bullish ? 'turned green: buy allowed' : 'turned red: buys wait'} (${candleText(k)})`);
    }
    if (r.status === 'passing' && before !== 'passing') {
      r.passedAt = now;
      const k = r.candle4h ? ` · 4h ${candleText(r.candle4h)}${r.candle4h.bullish ? '' : ' → buy waits'}` : '';
      this.d.log(`[scout] PASSING ${r.symbol ?? r.token} ${r.token} · liq ${Math.round(r.liqUsd ?? 0)} USD · ${r.holders ?? '?'} holders · score ${r.score}${k}`);
    } else if (before === 'passing' && r.status !== 'passing') {
      this.d.log(`[scout] ${r.symbol ?? r.token} no longer passing: ${r.failedGate ?? 'pending'} ${r.failReason ?? ''}`);
    }
    await this.d.store.saveScout(r).catch((e: Error) => this.d.log(`[scout] save failed: ${e.message}`));
    await this.d.store.saveScoutCheck(r, top10).catch(() => {});
    this.d.publish?.(r);
    if (r.status === 'passing') this.d.onPassing?.(r);
    if (r.status === 'failed' || r.status === 'removed') this.d.onFailing?.(r);
  }

  /** The 4 h candle the buy is timed on (null when the check is off); a fetch error = no buy (grey chip). */
  private async candle(r: ScoutRow, pair: string, now: number): Promise<Candle4h | null> {
    const mode = this.d.candleMode ?? 'off';
    if (mode === 'off' || !this.d.candles) return null;
    try {
      return candle4h(await this.d.candles(pair, r.token, mode === 'current'), now, mode);
    } catch (e) {
      this.d.log(`[scout] 4h candle ${r.symbol ?? r.token}: ${(e as Error).message.split('\n')[0]}`);
      return { mode, openAt: null, open: null, close: null, pct: null, bullish: false, reason: 'candle data unavailable', at: now };
    }
  }

  /**
   * GT's count with GoPlus's top-10 and insider share (or GoPlus alone when GT had nothing). Null when GoPlus
   * isn't configured or answered nothing usable: then `gt` as it was (count only), or the log-index fallback.
   */
  private async withGoPlus(token: Address, pair: Address, gt: ScoutHolders | null, symbol: string | null): Promise<ScoutHolders | null> {
    if (!this.d.goplus) return gt;
    const gp = await this.d.goplus(token).catch((e: Error) => (this.d.log(`[scout] GoPlus holders ${symbol ?? token}: ${e.message.split('\n')[0]}`), null));
    if (!gp) return gt;
    const count = gt?.holders ?? gp.holders;
    if (count === null) return gt;
    const top = goplusTop10Pct(gp, { token, pool: pair });
    return {
      holders: count,
      top10Bps: top === null ? null : Math.round(top * 100),
      insiderBps: Math.max(gt?.insiderBps ?? 0, Math.round(goplusInsiderPct(gp) * 100)),
      source: gt ? 'gecko+goplus' : 'goplus',
    };
  }

  /**
   * GeckoTerminal's holders, made comparable to our standard: its top-10 counts the pool and burn wallets, so
   * their share (read on-chain) comes off. Insiders = GT's developer holding when it knows the developer.
   */
  private async geckoHolders(token: Address, pair: Address, supply: bigint): Promise<ScoutHolders | null> {
    const g = await this.d.holderInfo!(token);
    if (!g || supply <= 0n) return null;
    const insiderBps = g.devPct !== null && g.devPct >= 0 ? Math.round(g.devPct * 100) : 0;
    // count known, breakdown not yet: show the count, the top-10 test waits (gate pending)
    if (g.top10Pct === null) return { holders: g.holders, top10Bps: null, insiderBps, source: 'gecko' };
    const bal = (who: Address) => this.d.client.readContract({ address: token, abi: ERC20, functionName: 'balanceOf', args: [who] }).catch(() => 0n);
    const [pool, dead, zero] = await Promise.all([bal(pair), bal('0x000000000000000000000000000000000000dEaD'), bal('0x0000000000000000000000000000000000000000')]);
    const bps = (v: bigint) => Number((v * 10_000n) / supply);
    const top10Bps = Math.max(0, Math.round(g.top10Pct * 100) - bps(pool) - bps(dead) - bps(zero));
    return { holders: g.holders, top10Bps, insiderBps, source: 'gecko' };
  }

  private holderStart(r: ScoutRow, head: bigint): bigint {
    if (r.launch?.block) return r.launch.block > 2_000n ? r.launch.block - 2_000n : 0n;
    const ageBlocks = r.pairCreatedAt ? BigInt(Math.ceil((this.now() - r.pairCreatedAt) / BLOCK_MS)) : 0n;
    const s = head - ageBlocks - HOLDER_MARGIN_BLOCKS;
    return s > 0n ? s : 0n;
  }

  private async v2Wbnb(pair: Address, token: Address): Promise<boolean | null> {
    try {
      const r = await this.d.client.multicall({
        contracts: [
          { address: pair, abi: PAIR, functionName: 'factory' },
          { address: pair, abi: PAIR, functionName: 'token0' },
          { address: pair, abi: PAIR, functionName: 'token1' },
        ],
        allowFailure: true,
      });
      if (r.some((x) => x.status !== 'success')) return false;
      const [f, t0, t1] = r.map((x) => String(x.result).toLowerCase());
      const w = this.d.wbnb.toLowerCase();
      const tk = token.toLowerCase();
      return f === this.d.v2Factory.toLowerCase() && ((t0 === tk && t1 === w) || (t1 === tk && t0 === w));
    } catch {
      return null;
    }
  }

  private async lpCheck(r: ScoutRow, pair: Address): Promise<LaunchCheck | null> {
    const owner = await checkOwnership(this.d.client as never, r.token as Address).catch(() => null);
    return this.d.checker
      .check(
        {
          id: `scout:${r.token}`,
          chainId: this.d.chainId,
          source: 'v2',
          token: r.token as Address,
          quote: this.d.wbnb,
          pool: pair,
          txHash: r.launch?.txHash ?? undefined,
          deployer: (r.launch?.deployer as Address | null) ?? undefined,
        },
        owner?.status === 'owned' ? owner.owner : null,
        1,
      )
      .catch(() => null);
  }
}

/** Score counts a hand-found link like a listed one. */
function withFace(l: Links | null, f: ManualFace | null): Links | null {
  if (!f) return l;
  const b: Links = l ?? { websites: [], x: [], telegram: [], other: [], dexscreener: null };
  const key = f.kind === 'web' ? 'websites' : f.kind;
  return b[key].includes(f.url) ? b : { ...b, [key]: [...b[key], f.url] };
}
