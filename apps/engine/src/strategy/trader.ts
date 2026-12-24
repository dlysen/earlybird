/**
 * Paper trader (Phase 5): every launch check (detection, +30 s, 1, 2, 5, 10 min…) re-evaluates
 * the entry rules; a launch that qualifies is round-trip simulated and, if taxes and sell pass, a
 * paper position opens at the simulated fill. Every evaluation is recorded as a verdict (pass, or
 * the skip reasons) so skip analytics can compare what was skipped against what it did later.
 *
 * Shadow lanes run the same buy + exit plan on launches the real rules skip, each lane ignoring a
 * set of skip reasons, in their own position managers (no caps, no alerts, no effect on the real
 * paper book). They answer "would loosening this rule have made or lost money?".
 */
import type { Address } from '@lh/shared';
import type { PublicClient } from 'viem';
import type { BuySim, Fill, GasHint } from '../execution/live';
import { simulateRoundTrip, type RoundTrip } from '../execution/paperSim';
import type { Guards } from '../guards';
import type { PositionManager } from '../positions/manager';
import type { LaunchCheck, LaunchLite } from '../risk/launchChecks';
import type { OwnershipStatus } from '../risk/ownership';
import { entryGate, simGate, type EntryConfig, type Gate, type PositionProfile, type Profile } from './rules';

export type VerdictRecord = {
  launchId: string;
  pass: boolean;
  profile: Profile | null;
  reasons: string[];
  sim: RoundTrip | null;
  latencyMs: number;
};

export type TraderConfig = EntryConfig & {
  router: Address;
  sizeWei: bigint;
  /** Entry reasons the real book (paper and LIVE) may ignore; never a NEVER or honeypot reason. */
  realIgnore?: ReadonlySet<string>;
  /**
   * Red-flag reasons for a launch ("red-flag:<kind>"), from the origin trace + red_flags table
   * (risk/redflags.ts). Any reason refuses the real book and every lane except a `flagged` lane.
   */
  redFlags?: (l: LaunchLite, c: LaunchCheck) => Promise<string[]>;
  /** true = red flags refuse only the real book; shadow lanes ignore them (keep gathering data). */
  flagsRealOnly?: boolean;
  /**
   * Phase 4 risk reasons ("risk:<mark>", only marks listed in RISK_RULES) for a launch. They refuse the
   * real book and lanes with `obeyRisk`; every other lane ignores them. Started in parallel with the
   * red flags; computing it also records the launch's risk features.
   */
  risk?: (l: LaunchLite, c: LaunchCheck) => Promise<string[]>;
  /**
   * Sniper-bait gate (risk/poolFlow.ts, 2026-12-08): who has bought the pool since the LP add. Adds
   * `bait-seeded` (first swapper is a learned bait wallet) and `few-buyers` (fewer than ENTRY_MIN_BUYERS
   * independent buyers: we would be the first outside buyer, which makes bait pools pull the LP).
   * null = the read failed: `flow-unknown`, the real book doesn't enter blind.
   */
  flow?: (l: LaunchLite, c: LaunchCheck) => Promise<FlowVerdict | null>;
  /**
   * Honest paper: a PAPER entry made with no independent buyer yet is assumed pulled this many blocks later
   * (bait pools pull ~35 blocks after an outside buy; paper never buys for real, so it can't see that).
   */
  pullAfterBlocks?: number;
};

/** `flagged` = the lane takes ONLY red-flagged launches (measures what the flags cost or save). */
/** sizeWei: the lane's own paper size (else the book's size); the shared sim is scaled to it (dust sizes: no price impact). */
/** obeyFlags: the lane refuses red-flagged launches like the real book, even when RED_FLAGS_SHADOW=false. */
/** obeyRisk: the lane refuses launches with a risk reason (RISK_RULES) like the real book. */
export type ShadowLane = { name: string; ignore: Set<string>; manager: PositionManager; maxOpen: number; flagged?: boolean; obeyFlags?: boolean; obeyRisk?: boolean; sizeWei?: bigint };

/**
 * LIVE entries for the real book. `active()` = MODE=LIVE + boot checks passed + armed by the
 * operator; when false the real book keeps paper trading. Shadow lanes are always paper.
 */
export type LiveEntry = {
  active(): boolean;
  sizeWei: bigint;
  tipWei: bigint;
  slippageBps: number;
  head(): bigint;
  /** `gas` = an exact limit (Scout pre-flight); else `gasHint` (the round-trip sim's gas) sizes it. */
  buy(a: { token: Address; pair: Address; sizeWei: bigint; expectedTokens: bigint; head: bigint; gas?: bigint; gasHint?: GasHint; only?: Address }): Promise<Fill>;
  /** The exact guarded buy as a simulation (nothing sent): reverts here = it would revert on-chain. */
  simulateBuy(a: { token: Address; pair: Address; sizeWei: bigint; expectedTokens: bigint; head: bigint; only?: Address }): Promise<BuySim>;
  /** A live buy that did not fill (for alerts). */
  onFail(text: string): void;
  /** Why the hot wallet can't afford this buy and still keep its gas reserve for exits (null = it can). */
  funds(sizeWei: bigint): string | null;
};

/** Reasons no lane may ignore: the launch can't be simulated/bought, or it is a proven scam. */
export const NEVER = new Set(['quote-not-bnb', 'route-not-v2', 'too-old', 'lp-removed', 'lp-drained', 'scam-template', 'mintable', 'ran-up', 'bait-seeded']);

/** Pool flow reasons (risk/poolFlow.ts); `few-buyers` can clear on a later check, `bait-seeded` never. */
export type FlowVerdict = { reasons: string[]; independent: number };
const HONEYPOT = new Set(['sim-sell', 'sim-approve']);

/** Exit overrides for a lane (anything left out uses the real book's exits). */
export type LaneExits = { ladder?: { multiple: number; fraction: number }[]; stopLossPct?: number; trailPct?: number; maxHoldMin?: number };

const LP_RULES = ['lp-dev-held', 'lp-moved', 'lp-partly-locked', 'lp-locked', 'lp-unknown'];

/** The LIVE book's exits (.env TP_LADDER / SL / trail / hold, set from the Phase 8 replay). */
// docs/exit-sweep.md (2026-12-06): selling ALL at 3x beats keeping a 25% tail that the rug or a transfer
// block traps (ex-top-3 ROI +43% vs +33%); 10 min sits on the 5–10 min plateau
const FAST_EXITS: LaneExits = { ladder: [{ multiple: 3, fraction: 1 }], stopLossPct: 25, trailPct: 30, maxHoldMin: 10 };

/**
 * Break-even + trail (owner's idea, 2026-12-06), 0.002 BNB: sell half once the position covers its cost
 * and gas (real LIVE gas: buy 0.0000125 + 2 sells 0.0000063 ≈ 1.25% of 0.002, so 1.015x), then trail the
 * other half 10% below its peak; SL 25%, max hold from .env. Replay (517 launches, 5 min): +30%/trade.
 * The 2x variant (half out once it returns the whole cost, rest trails) replayed at +53%.
 */
const BE_TRAIL: LaneExits = { ladder: [{ multiple: 1.015, fraction: 0.5 }], stopLossPct: 25, trailPct: 10 };
const TWO_X_TRAIL: LaneExits = { ladder: [{ multiple: 2, fraction: 0.5 }], stopLossPct: 25, trailPct: 10 };

export const SHADOW_LANES: { name: string; ignore: string[]; exits?: LaneExits; flagged?: boolean; obeyFlags?: boolean; obeyRisk?: boolean; sizeBnb?: number }[] = [
  // LP rules only: dev-held / moved / short-locked LP, everything else as strict as Relaxed
  { name: 'shadow-lp', ignore: LP_RULES },
  // shadow-lp's twin that obeys the red flags like the real book (LIVE's entries and .env exits):
  // shadow-lp vs shadow-lp-flags = what the flags cost or save, on the same launches
  { name: 'shadow-lp-flags', ignore: LP_RULES, obeyFlags: true },
  // shadow-lp's twin that obeys the Phase 4 risk rules (RISK_RULES): shadow-lp vs shadow-lp-risk = what they cost or save
  { name: 'shadow-lp-risk', ignore: LP_RULES, obeyRisk: true },
  // same entries and exits as LIVE: sell all at 3x, SL 25%, out after 10 min (docs/exit-sweep.md)
  { name: 'shadow-lp-fast', ignore: LP_RULES, exits: FAST_EXITS },
  // everything that is not a proven scam or honeypot
  { name: 'shadow-open', ignore: ['lp-dev-held', 'lp-moved', 'lp-partly-locked', 'lp-locked', 'lp-unknown', 'mint-function', 'mint-unknown', 'upgradeable', 'owner-unknown'] },
  // red-flagged launches only, else the same entries and exits as LIVE (shadow-lp-fast): what the flags cost or save
  { name: 'shadow-flagged', ignore: LP_RULES, exits: FAST_EXITS, flagged: true },
  // LIVE's entries (any LP), 0.002 BNB, half out at break-even / at 2x, the rest trails 10%
  { name: 'shadow-be-trail', ignore: LP_RULES, exits: BE_TRAIL, sizeBnb: 0.002 },
  { name: 'shadow-2x-trail', ignore: LP_RULES, exits: TWO_X_TRAIL, sizeBnb: 0.002 },
  // the old LIVE entries: no buyer check. An entry as the pool's first outside buyer is assumed pulled
  // (honest paper, 2026-12-08), so this lane shows what entering early really costs on bait pools
  { name: 'shadow-first-buyer', ignore: [...LP_RULES, 'few-buyers'], exits: FAST_EXITS },
];

export class PaperTrader {
  private readonly done = new Set<string>(); // nothing (real or shadow) can enter any more
  private readonly realDone = new Set<string>();
  private readonly laneDone = new Map<string, Set<string>>();
  private readonly inflight = new Set<string>();
  private readonly lastReasons = new Map<string, string>();
  /** Launches an earlier run already gave a verdict (see seedPrior). */
  private readonly prior = new Set<string>();
  entries = 0;
  liveEntries = 0;
  private liveInflight = 0;
  shadowEntries = 0;
  evaluations = 0;

  constructor(
    private readonly client: PublicClient,
    private readonly cfg: TraderConfig,
    private readonly manager: PositionManager,
    private readonly guards: Guards,
    private readonly ownerStatus: (token: Address) => OwnershipStatus | null,
    private readonly onVerdict: (v: VerdictRecord) => void,
    private readonly log: (msg: string) => void,
    private readonly lanes: ShadowLane[] = [],
    private readonly live?: LiveEntry,
  ) {
    for (const lane of lanes) this.laneDone.set(lane.name, new Set());
  }

  /** Called on every launch check. Never throws; never blocks discovery. */
  consider(l: LaunchLite, detectedAt: number, c: LaunchCheck): void {
    // a rug seen on an open position goes straight to its managers, entered or not
    if (c.lp === 'removed' || c.lp === 'drained') {
      const why = c.lp === 'removed' ? 'LP removed' : 'pool drained';
      this.manager.flag(l.token, why);
      for (const lane of this.lanes) lane.manager.flag(l.token, why);
    }
    if (this.done.has(l.id) || this.inflight.has(l.id)) return;
    this.inflight.add(l.id);
    void this.evaluate(l, detectedAt, c)
      .catch((e: Error) => this.log(`[trade] evaluate failed for ${l.token}: ${e.message.split('\n')[0]}`))
      .finally(() => this.inflight.delete(l.id));
  }

  /** New PAPER size per real-book entry (Settings → Trade size); shadow lanes without their own size follow it. */
  setPaperSize(sizeWei: bigint): void {
    this.cfg.sizeWei = sizeWei;
  }

  get paperSizeWei(): bigint {
    return this.cfg.sizeWei;
  }

  /** Size of a real-book entry right now (live size when LIVE is active). */
  private get size(): bigint {
    return this.live?.active() ? this.live.sizeWei : this.cfg.sizeWei;
  }

  private block(token: Address, size: bigint): string | null {
    return this.manager.holds(token) ? 'already-holding' : this.guards.entryBlock(size, this.manager.openCount + this.liveInflight);
  }

  private async evaluate(l: LaunchLite, detectedAt: number, c: LaunchCheck): Promise<void> {
    const t0 = Date.now();
    const size = this.size;
    this.evaluations++;
    const gate0 = entryGate(l, detectedAt, c, this.ownerStatus(l.token), t0, this.cfg);
    // who bought the pool so far: only worth the chain reads when someone could enter this launch
    const ignore0 = this.cfg.realIgnore;
    const couldEnter =
      !gate0.reasons.some((r) => NEVER.has(r)) &&
      (!gate0.reasons.length ||
        (!!ignore0?.size && gate0.reasons.every((r) => ignore0.has(r))) ||
        this.lanes.some((lane) => gate0.reasons.every((r) => lane.ignore.has(r))));
    const fv = this.cfg.flow && couldEnter ? await this.cfg.flow(l, c).catch(() => null) : undefined;
    const flowReasons = fv === undefined ? [] : fv === null ? ['flow-unknown'] : fv.reasons;
    // no independent buyer yet: a PAPER entry here would be the pool's first outside buy (honest paper)
    const firstBuyer = !!fv && fv.independent === 0;
    const base: Gate = flowReasons.length
      ? { profile: null, reasons: [...gate0.reasons, ...flowReasons], final: gate0.final || flowReasons.includes('bait-seeded') }
      : gate0;
    // risk features run alongside the red flags (both wait on chain reads); a NEVER launch is not worth them
    const riskP = this.cfg.risk && !base.reasons.some((r) => NEVER.has(r)) ? this.cfg.risk(l, c).catch(() => [] as string[]) : Promise.resolve([] as string[]);
    const flags = this.cfg.redFlags ? await this.cfg.redFlags(l, c).catch(() => [] as string[]) : [];
    const gate: Gate = flags.length ? { profile: null, reasons: [...flags, ...base.reasons], final: true } : base;
    const hardNo = base.reasons.some((r) => NEVER.has(r));
    // flags refuse only the real book: every lane may still take the launch
    const realOnly = !!this.cfg.flagsRealOnly && flags.length > 0;
    // a red flag ends the launch for the real book; a flagged lane may still take it on a later check
    const never = hardNo || (flags.length > 0 && !realOnly && !this.lanes.some((x) => x.flagged));

    // which shadow lanes would take this launch at this check (flagged lanes: red-flagged launches only)
    let lanes = hardNo || !gate.reasons.length
      ? []
      : this.lanes.filter(
          (lane) =>
            (lane.flagged ? flags.length > 0 : !flags.length || (realOnly && !lane.obeyFlags)) &&
            !this.laneDone.get(lane.name)!.has(l.id) &&
            !lane.manager.holds(l.token) &&
            lane.manager.openCount < lane.maxOpen &&
            base.reasons.every((r) => lane.ignore.has(r)),
        );

    const ignore = this.cfg.realIgnore;
    const profile: Profile | null =
      gate.profile ?? (!never && ignore?.size && gate.reasons.length && gate.reasons.every((r) => ignore.has(r)) ? 'open-lp' : null);
    let real: { profile: Profile; blocked: string | null } | null = null;
    if (profile && !this.realDone.has(l.id)) {
      real = { profile, blocked: this.block(l.token, size) };
    }

    // Phase 4 risk rules: refuse the real book and obeyRisk lanes (only when someone would enter)
    const risk = lanes.length || (real && !real.blocked) ? await riskP : [];
    if (risk.length) {
      lanes = lanes.filter((lane) => {
        if (lane.obeyRisk) this.laneDone.get(lane.name)!.add(l.id);
        return !lane.obeyRisk;
      });
      if (real && !real.blocked) {
        this.skip(l, real.profile, risk, true, null, t0);
        real = null;
        if (!lanes.length) return;
      }
      if (!lanes.length && !real) {
        if (!this.realDone.has(l.id)) this.skip(l, null, gate.reasons, gate.final, null, t0);
        return;
      }
    }

    // nothing to simulate: record the skip
    if (!lanes.length && (!real || real.blocked)) {
      if (!this.realDone.has(l.id)) {
        if (real?.blocked) this.skip(l, real.profile, [real.blocked], real.blocked === 'already-holding', null, t0);
        else this.skip(l, null, gate.reasons, gate.final, null, t0);
      }
      if (never || (!realOnly && this.flaggedDone(l.id, flags))) this.finish(l.id);
      return;
    }

    const sim = await simulateRoundTrip(this.client, { router: this.cfg.router, wbnb: this.cfg.wbnb as Address, token: l.token, sizeWei: size });
    const bad = simGate(sim, this.cfg);
    const honeypot = bad.some((r) => HONEYPOT.has(r));

    // shadow lanes: same sim, same tax limits
    for (const lane of lanes) {
      if (bad.length || !sim.ok) {
        if (honeypot) this.laneDone.get(lane.name)!.add(l.id);
        continue;
      }
      const ls = lane.sizeWei ?? size;
      const scaled = ls === size ? sim : { ...sim, qty: (sim.qty * ls) / size, bnbBack: (sim.bnbBack * ls) / size };
      lane.manager.openFrom({ ...this.entryArgs(l, c, lane.name as PositionProfile, ls), ...this.honest(firstBuyer) }, scaled);
      this.laneDone.get(lane.name)!.add(l.id);
      this.shadowEntries++;
    }

    if (!this.realDone.has(l.id)) {
      if (!real) this.skip(l, null, gate.reasons, gate.final || honeypot, sim, t0);
      else if (real.blocked) this.skip(l, real.profile, [real.blocked], false, sim, t0);
      else if (bad.length || !sim.ok) this.skip(l, real.profile, bad, honeypot, sim, t0);
      else {
        // re-check the caps: another launch may have entered while we simulated
        const late = this.block(l.token, size);
        if (late) this.skip(l, real.profile, [late], false, sim, t0);
        // multi-user: the live size follows the users' balances, so it may move during the sim; the buy is
        // priced per USDT from the sim's ratio, so any positive sim size prices it correctly
        else if (this.live?.active() && size > 0n) await this.enterLive(l, c, real.profile, sim, size, t0);
        else this.enter(l, c, real.profile, sim, size, t0, firstBuyer);
      }
    }
    if (never || honeypot || (!realOnly && this.flaggedDone(l.id, flags))) this.finish(l.id);
  }

  /** Honest paper: an entry as the first outside buyer is assumed pulled `pullAfterBlocks` later. */
  private honest(firstBuyer: boolean): { pullAfterBlocks?: number } {
    return firstBuyer && this.cfg.pullAfterBlocks ? { pullAfterBlocks: this.cfg.pullAfterBlocks } : {};
  }

  /** A red-flagged launch every flagged lane has taken: nothing can enter it any more. */
  private flaggedDone(id: string, flags: string[]): boolean {
    return flags.length > 0 && this.lanes.every((x) => !x.flagged || this.laneDone.get(x.name)!.has(id));
  }

  private entryArgs(l: LaunchLite, c: LaunchCheck, profile: PositionProfile, sizeWei: bigint) {
    const entryQuote = c.liqNow !== null ? BigInt(Math.floor(c.liqNow * 1e18)) : 0n;
    return { launchId: l.id, token: l.token, pair: l.pool as Address, symbol: c.symbol, profile, sizeWei, entryQuote, block: null };
  }

  /**
   * LIVE buy through the signer. One attempt per launch: the cap is reserved before sending and
   * given back if nothing filled (refused, not accepted, dropped or reverted: the value stays ours).
   */
  private async enterLive(l: LaunchLite, c: LaunchCheck, profile: Profile, sim: Extract<RoundTrip, { ok: true }>, size: bigint, t0: number): Promise<void> {
    const live = this.live!;
    this.realDone.add(l.id);
    const short = live.funds(size);
    if (short) {
      // never spend the BNB that open positions need to sell: no live buy, and no paper fill pretending to be one
      this.log(`[trade] LIVE BUY SKIPPED ${c.symbol ?? l.token} [${profile}]: ${short}`);
      this.skip(l, profile, ['live-low-balance'], true, sim, t0);
      return;
    }
    this.guards.onEntry(size);
    this.liveInflight++;
    let f: Fill;
    try {
      f = await live.buy({ token: l.token, pair: l.pool as Address, sizeWei: size, expectedTokens: sim.qty, head: live.head(), gasHint: { buy: sim.gasBuy, sell: sim.gasSell } });
    } catch (e) {
      f = { ok: false, stage: 'send', error: (e as Error).message };
    } finally {
      this.liveInflight--;
    }
    const name = c.symbol ?? l.token;
    if (!f.ok || !f.tokensOut) {
      this.guards.refund(size);
      const stage = f.ok ? 'no-tokens' : f.stage;
      const why = f.ok ? 'no Bought event' : f.error;
      this.log(`[trade] LIVE BUY FAILED ${name} [${profile}] at ${stage}: ${why}`);
      live.onFail(`LIVE buy failed: ${name} [${profile}] at ${stage}: ${why}`.slice(0, 300));
      this.skip(l, profile, [`live-${stage}`], true, sim, t0);
      return;
    }
    const minOut = (sim.qty * BigInt(10_000 - live.slippageBps)) / 10_000n;
    const p = this.manager.openLive(this.entryArgs(l, c, profile, size), f, live.tipWei, minOut);
    this.entries++;
    this.liveEntries++;
    this.log(
      `[trade] LIVE BUY ${name} [${profile}] ${Number(size) / 1e18} BNB · ${f.hash} block ${f.block} · ${f.inclusionMs} ms via ${f.firstBuilder} · ` +
        `tax ${(f.buyTaxBps ?? 0) / 100}%/${(f.sellTaxBps ?? 0) / 100}% (pos ${p.id.slice(0, 8)})`,
    );
    this.onVerdict({ launchId: l.id, pass: true, profile, reasons: [], sim, latencyMs: Date.now() - t0 });
  }

  private enter(l: LaunchLite, c: LaunchCheck, profile: Profile, sim: Extract<RoundTrip, { ok: true }>, size: bigint, t0: number, firstBuyer = false): void {
    const p = this.manager.openFrom({ ...this.entryArgs(l, c, profile, size), ...this.honest(firstBuyer) }, sim);
    this.guards.onEntry(size);
    this.entries++;
    this.realDone.add(l.id);
    this.log(
      `[trade] PAPER BUY ${c.symbol ?? l.token} [${profile}] ${Number(size) / 1e18} BNB · tax ${sim.buyTaxBps / 100}%/${sim.sellTaxBps / 100}% · ` +
        `round trip ${sim.roundTripBps / 100}% · ${Date.now() - t0} ms (pos ${p.id.slice(0, 8)})`,
    );
    this.onVerdict({ launchId: l.id, pass: true, profile, reasons: [], sim, latencyMs: Date.now() - t0 });
  }

  /**
   * After a restart: launches an earlier run entered (real book or a lane) are never re-entered, and a
   * verdict recorded earlier is not overwritten just because the launch is now too old to trade.
   */
  seedPrior(d: { verdicts: { launchId: string; pass: boolean }[]; positions: { launchId: string; profile: string }[] }): void {
    for (const v of d.verdicts) {
      this.prior.add(v.launchId);
      if (v.pass) this.realDone.add(v.launchId);
    }
    for (const p of d.positions) {
      const lane = this.laneDone.get(p.profile);
      if (lane) lane.add(p.launchId);
      else this.realDone.add(p.launchId);
    }
  }

  private finish(id: string): void {
    this.done.add(id);
    this.realDone.add(id);
    for (const s of this.laneDone.values()) s.delete(id);
    if (this.done.size > 50_000) this.done.clear();
    if (this.realDone.size > 50_000) this.realDone.clear();
  }

  private skip(l: LaunchLite, profile: Profile | null, reasons: string[], final: boolean, sim: RoundTrip | null, t0: number): void {
    const key = reasons.join(',');
    if (final) this.realDone.add(l.id);
    // a restart re-checks the last 24 h: keep the verdict the launch got while it was tradable
    if (reasons.includes('too-old') && this.prior.has(l.id)) {
      this.realDone.add(l.id);
      return;
    }
    // record only when the reasons change (checks repeat every few minutes)
    if (this.lastReasons.get(l.id) === key && !final) return;
    this.lastReasons.set(l.id, key);
    if (final) this.lastReasons.delete(l.id);
    if (this.lastReasons.size > 20_000) this.lastReasons.clear();
    this.onVerdict({ launchId: l.id, pass: false, profile, reasons, sim, latencyMs: Date.now() - t0 });
  }
}
