/**
 * Scout buys (docs/scout.md): the owner's manual buy from the dashboard, or Scout auto mode on a token
 * that passes the standard. Same path as the sniper's real book: paper fill from the round-trip sim,
 * or LIVE through the signer / executor (guarded buy with test-sell) when LIVE is armed.
 *
 * A manual buy is the owner's call ("on a hunch"): the token may be passing, watching or failed, never
 * removed or rugged. Auto mode buys only a passing token.
 *
 * Refused unless, at the moment of the buy: the token is re-checked (and passing for auto), the size fits
 * SCOUT_MAX_BNB and MAX_BNB_PER_TRADE, fewer than SCOUT_MAX_OPEN scout positions are open, the token
 * is not held, entries are not paused (kill switch, daily loss, trapped streak) and the daily spend
 * cap has room, and the sim sells within the tax limit.
 */
import type { Address } from '@lh/shared';
import { parseAbi, parseEther, type PublicClient } from 'viem';
import type { Fill } from '../execution/live';
import { simulateRoundTrip } from '../execution/paperSim';
import type { Guards } from '../guards';
import type { PositionManager } from '../positions/manager';
import type { LiveEntry } from '../strategy/trader';
import { candleText, type CandleMode } from '@lh/shared';
import type { Scout, ScoutRow } from './scout';

const PAIR = parseAbi(['function getReserves() view returns (uint112, uint112, uint32)']);
const DECIMALS = parseAbi(['function decimals() view returns (uint8)']);

export type ScoutBuyConfig = {
  router: Address;
  wbnb: Address;
  maxBnb: number;
  maxBnbPerTrade: number;
  maxOpen: number;
  maxTaxBps: number;
  needResearch: boolean;
  /** buy timing (SCOUT_CANDLE_4H): auto buys wait for a bullish 4 h candle; a manual buy is the owner's call */
  candleMode?: CandleMode;
};

export type BuyResult = { ok: boolean; message: string };

export class ScoutBuyer {
  private readonly inflight = new Set<string>();
  buys = 0;

  constructor(
    private readonly client: PublicClient,
    private readonly cfg: ScoutBuyConfig,
    private readonly scout: Pick<Scout, 'get' | 'checkNow'>,
    private readonly manager: PositionManager,
    private readonly guards: Guards,
    private readonly live: () => LiveEntry | undefined,
    /** current exit mode for new positions (= the Scout mode) */
    private readonly exitMode: () => 'manual' | 'auto',
    private readonly log: (m: string) => void,
  ) {}

  /** New cap on open Scout positions (Settings → Trade size); positions already open stay open. */
  setMaxOpen(n: number): void {
    this.cfg.maxOpen = n;
  }

  /** New largest Scout buy (Settings → Trade size); MAX_BNB_PER_TRADE still applies. */
  setMaxBnb(bnb: number): void {
    this.cfg.maxBnb = bnb;
  }

  /** Why a buy of `bnb` can't go ahead before touching the chain (null = go on). */
  precheck(row: ScoutRow | undefined, bnb: number, member?: Address): string | null {
    if (!row) return 'not a Scout token';
    if (!(bnb > 0)) return 'size must be above 0';
    const cap = Math.min(this.cfg.maxBnb, this.cfg.maxBnbPerTrade);
    if (bnb > cap + 1e-12) return `size ${bnb} BNB is above the Scout cap ${cap} BNB`;
    // a member buy is its own position (own lot, entry and exits): another member, or the bot, holding the token is fine
    if (!member && this.manager.holds(row.token as Address, true)) return 'already holding this token';
    if (!member && this.manager.ownCount >= this.cfg.maxOpen) return `${this.manager.ownCount} Scout positions open (max ${this.cfg.maxOpen})`;
    if (this.inflight.has(flightKey(row.token, member))) return 'a buy of this token is already in progress';
    return null;
  }

  /** `only`: a member buy: LIVE for that one member (their risk share), never paper. */
  async buy(token: string, bnb: number, trigger: 'manual' | 'auto', by: string, only?: Address): Promise<BuyResult> {
    const t = token.toLowerCase();
    const pre = this.precheck(this.scout.get(t), bnb, only);
    if (pre) return { ok: false, message: pre };
    const k = flightKey(t, only);
    this.inflight.add(k);
    try {
      return await this.run(t, bnb, trigger, by, only);
    } finally {
      this.inflight.delete(k);
    }
  }

  private async run(token: string, bnb: number, trigger: 'manual' | 'auto', by: string, only?: Address): Promise<BuyResult> {
    // re-check now: the standard must hold at the moment we buy
    const row = await this.scout.checkNow(token);
    if (!row) return { ok: false, message: 'not a Scout token' };
    const name = row.symbol ?? token;
    if (row.rugged) return { ok: false, message: `${name} was rugged` };
    if (row.status === 'removed') return { ok: false, message: `${name} was removed from Scout (${row.failedGate ?? '?'}: ${row.failReason ?? ''})` };
    if (only && row.status !== 'passing' && row.status !== 'watching')
      return { ok: false, message: `${name} is ${row.status}${row.failedGate ? ` (${row.failedGate})` : ''}: member buys are for Passing and Watching tokens only` };
    if (trigger === 'auto' && row.status !== 'passing') return { ok: false, message: `${name} is not passing now (${row.failedGate ?? 'pending'}: ${row.failReason ?? 'checks incomplete'})` };
    const timed = (this.cfg.candleMode ?? 'off') !== 'off';
    if (trigger === 'auto' && timed && !row.candle4h?.bullish) return { ok: false, message: `${name}: waiting for a green 4h candle (${row.candle4h ? candleText(row.candle4h) : 'not checked yet'})` };
    const red = timed && row.status === 'passing' && !row.candle4h?.bullish ? ` · 4h candle not green${row.candle4h ? ` (${candleText(row.candle4h)})` : ''}` : '';
    const hunch = (row.status !== 'passing' ? ` · hunch: ${row.status}${row.failedGate ? ` (${row.failedGate})` : ''}` : '') + red;
    if (trigger === 'auto' && this.cfg.needResearch && row.research !== 'legit') return { ok: false, message: `${name}: auto-buy needs a "legit" research rating (has ${row.research ?? 'none'})` };
    if (!row.pair) return { ok: false, message: 'no V2 pair' };
    const again = this.precheck(row, bnb, only);
    if (again && !again.startsWith('a buy of this token')) return { ok: false, message: again };
    const size = parseEther(String(bnb));
    const block = this.guards.entryBlock(size, 0); // Scout has its own open cap (SCOUT_MAX_OPEN)
    if (block) return { ok: false, message: `entries blocked: ${block}` };

    const sim = await simulateRoundTrip(this.client, { router: this.cfg.router, wbnb: this.cfg.wbnb, token: token as Address, sizeWei: size });
    if (!sim.ok) return { ok: false, message: `sim failed at ${sim.stage}: ${sim.error.slice(0, 120)}` };
    if (sim.buyTaxBps > this.cfg.maxTaxBps || sim.sellTaxBps > this.cfg.maxTaxBps) return { ok: false, message: `tax ${sim.buyTaxBps / 100}% / ${sim.sellTaxBps / 100}% above the limit` };

    const pair = row.pair as Address;
    const reserves = await this.client.readContract({ address: pair, abi: PAIR, functionName: 'getReserves' }).catch(() => null);
    const tokenIs0 = token < this.cfg.wbnb.toLowerCase();
    const entryQuote = reserves ? (tokenIs0 ? reserves[1] : reserves[0]) : 0n;
    const dec = await this.client.readContract({ address: token as Address, abi: DECIMALS, functionName: 'decimals' }).catch(() => null);
    const exitMode = only ? 'auto' : this.exitMode(); // a member buy is always bot-managed (TP, trail, SL, fail exit)
    const args = {
      launchId: row.launchId ?? `scout:${token}`, token: token as Address, pair, symbol: row.symbol, profile: 'scout' as const, sizeWei: size, entryQuote, block: null, exitMode, entryTrigger: trigger,
      ...(only && { member: only }),
      ...(dec !== null && Number(dec) <= 36 && { decimals: Number(dec) }),
    };

    const live = this.live();
    if (only && !live?.active()) return { ok: false, message: 'member buys are LIVE only, and Scout is on paper now' };
    if (live?.active()) {
      const short = live.funds(size);
      if (short) return { ok: false, message: `LIVE wallet: ${short}` };
      // pre-flight: the exact guarded buy as a simulation; a revert here costs nothing, on-chain it costs gas
      const pre = await live.simulateBuy({ token: token as Address, pair, sizeWei: size, expectedTokens: sim.qty, head: live.head(), ...(only && { only }) }).catch((e: Error) => ({ ok: false as const, error: e.message.split('\n')[0]!, outOfGas: false }));
      if (!pre.ok) {
        this.log(`[scout] LIVE buy refused before sending ${name} (${trigger}, ${by}): executor sim: ${pre.error}`);
        return { ok: false, message: `not sent (no gas spent): our executor's buy would revert: ${pre.error}`.slice(0, 200) };
      }
      this.guards.onEntry(size);
      let f: Fill;
      try {
        f = await live.buy({ token: token as Address, pair, sizeWei: size, expectedTokens: sim.qty, head: live.head(), gas: pre.gas, ...(only && { only }) });
      } catch (e) {
        f = { ok: false, stage: 'send', error: (e as Error).message };
      }
      if (!f.ok || !f.tokensOut) {
        this.guards.refund(size);
        const why = f.ok ? 'no Bought event' : `${f.stage}: ${f.error}`;
        this.log(`[scout] LIVE BUY FAILED ${name} (${trigger}, ${by}): ${why}`);
        live.onFail(`Scout LIVE buy failed: ${name}: ${why}`.slice(0, 300));
        return { ok: false, message: `LIVE buy failed: ${why}`.slice(0, 200) };
      }
      const minOut = (sim.qty * BigInt(10_000 - live.slippageBps)) / 10_000n;
      const p = this.manager.openLive(args, f, live.tipWei, minOut);
      this.buys++;
      this.log(`[scout] LIVE BUY ${name} ${bnb} BNB (${trigger}, ${by}, exits ${exitMode}${hunch}) · ${f.hash} (pos ${p.id.slice(0, 8)})`);
      return { ok: true, message: `LIVE buy filled: ${f.hash} (position ${p.id})` };
    }
    const p = this.manager.openFrom(args, sim);
    this.guards.onEntry(size);
    this.buys++;
    this.log(`[scout] PAPER BUY ${name} ${bnb} BNB (${trigger}, ${by}, exits ${exitMode}${hunch}) · tax ${sim.buyTaxBps / 100}%/${sim.sellTaxBps / 100}% (pos ${p.id.slice(0, 8)})`);
    return { ok: true, message: `paper buy filled (position ${p.id})` };
  }
}

/** in-flight buys: one per token for the bot, one per token per member */
const flightKey = (token: string, member?: Address) => (member ? `${token.toLowerCase()}:${member.toLowerCase()}` : token.toLowerCase());
