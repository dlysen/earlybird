/**
 * Risk features + score (Phase 4): one record per launch at the moment a book or lane would enter.
 *
 *   holders  (risk/holders.ts)  top-10 / insider / early-holder shares, bundled buyers in the LP block
 *   static   (risk/static.ts)   owner powers in the bytecode (blacklist, fee setter, limits, pause, …)
 *   limits   (risk/limits.ts)   transfer tax, large-size buy / sell
 *
 * The score (0–100) and its marks are recorded for every launch; only the rules the study proves
 * (docs/risk-study.md) refuse anything, through RISK_RULES. Off the hot path: an entry waits for the
 * features at most RISK_WAIT_MS, and missing pieces never block.
 */
import type { Address, Hex } from '@lh/shared';
import type { PublicClient } from 'viem';
import { fetchTransfers, holderFeatures, type HolderFeatures } from './holders';
import { probeLimits, type Limits } from './limits';
import { scanBytecode, type StaticScan } from './static';

export type OriginLite = { creator: Address | null; launcher: Address | null; lpAdder: Address | null; funder: Address | null } | null;

export type RiskFeatures = {
  launchId: string;
  token: Address;
  atBlock: number | null;
  holders: HolderFeatures | null;
  scan: StaticScan | null;
  limits: Limits | null;
  origin: OriginLite;
  score: number;
  marks: string[];
  latencyMs: number;
  errors: string[];
};

/** Mark → points taken off 100. Names are what RISK_RULES lists (e.g. "bundled>=3,top10>50"). */
export const MARK_POINTS: Record<string, number> = {
  'big-sell-fail': 60,
  'transfer-fail': 40,
  'big-buy-fail': 25,
  'transfer-tax>10': 20,
  'big-sell-tax>20': 20,
  blacklist: 20,
  'holder-lock': 40,
  pause: 15,
  'top10>50': 15,
  'insider>5': 15,
  'bundled>=3': 15,
  'early-sells': 25,
  'first3>=3': 20,
  'late-entry': 15,
  'early>20': 10,
  'top1>20': 10,
  'fee-setter': 10,
  delegatecall: 10,
  selfdestruct: 10,
  limits: 5,
  'no-renounce': 5,
};

export function riskScore(f: Pick<RiskFeatures, 'holders' | 'scan' | 'limits'>): { score: number; marks: string[] } {
  const m: string[] = [];
  const h = f.holders;
  const s = f.scan;
  const x = f.limits;
  if (x) {
    if (x.bigSellOk === false) m.push('big-sell-fail');
    if (x.transferOk === false) m.push('transfer-fail');
    if (x.bigBuyOk === false) m.push('big-buy-fail');
    if ((x.transferTaxBps ?? 0) > 1000) m.push('transfer-tax>10');
    if ((x.bigSellTaxBps ?? 0) > 2000) m.push('big-sell-tax>20');
  }
  if (s) {
    if (s.powers.blacklist) m.push('blacklist');
    if (s.powers.freeze) m.push('holder-lock'); // owner can lock a holder's transfers (setLock & co.)
    if (s.powers.pause) m.push('pause');
    if (s.powers.fee) m.push('fee-setter');
    if (s.powers.limits) m.push('limits');
    if (s.delegatecall) m.push('delegatecall');
    if (s.selfdestruct) m.push('selfdestruct');
    if (s.powers.ownable && !s.powers.renounce) m.push('no-renounce');
  }
  if (h) {
    if (h.top10Bps > 5000) m.push('top10>50');
    if (h.top1Bps > 2000) m.push('top1>20');
    if (h.insiderBps > 500) m.push('insider>5');
    if (h.sameBlockBuyers >= 3) m.push('bundled>=3');
    if (h.earlyBps > 2000) m.push('early>20');
    // docs/risk-study.md (739 shadow-lp-fast trades): the three signals that marked fast rugs
    if (h.sells >= 1) m.push('early-sells'); // someone sold into the pool before our entry
    if (h.first3Buyers >= 3) m.push('first3>=3'); // 3+ wallets bought in the LP block + 2
    if (h.ageBlocks !== null && h.ageBlocks >= 10) m.push('late-entry'); // 10+ blocks after the LP add
  }
  const score = Math.max(0, 100 - m.reduce((t, k) => t + (MARK_POINTS[k] ?? 0), 0));
  return { score, marks: m };
}

export type FeatureClients = {
  /** eth_getLogs over ~9k blocks (ORIGIN_RPC_URL) */
  logs: PublicClient;
  /** eth_simulateV1 / getCode (node HTTP) */
  sim: PublicClient;
};

export class RiskFeatureCheck {
  private readonly cache = new Map<string, { at: number; p: Promise<RiskFeatures> }>();
  computed = 0;
  errors = 0;
  private readonly lat: number[] = [];

  constructor(
    private readonly c: FeatureClients,
    private readonly cfg: { router: Address; wbnb: Address; smallWei: bigint; bigWei?: bigint; lookback?: bigint; ttlMs?: number; originWaitMs?: number },
  ) {}

  /** Per launch; calls within ttlMs (default 20 s: holders change fast) share one result. */
  of(l: { id: string; token: Address; pool: Hex; detectedAt?: number | undefined }, origin: Promise<OriginLite> | null): Promise<RiskFeatures> {
    const hit = this.cache.get(l.id);
    if (hit && Date.now() - hit.at < (this.cfg.ttlMs ?? 20_000)) return hit.p;
    const p = this.compute(l, origin).catch((e: Error): RiskFeatures => {
      // never reject: a caller's background save must not become an unhandled rejection
      this.errors++;
      return { launchId: l.id, token: l.token, atBlock: null, holders: null, scan: null, limits: null, origin: null, score: 100, marks: [], latencyMs: 0, errors: [`compute: ${e.message.slice(0, 80)}`] };
    });
    this.cache.delete(l.id);
    this.cache.set(l.id, { at: Date.now(), p });
    if (this.cache.size > 5_000) this.cache.delete(this.cache.keys().next().value!);
    return p;
  }

  /** p50 / p95 of the feature computation, ms (last 500). */
  latency(): { p50: number | null; p95: number | null; n: number } {
    const s = [...this.lat].sort((a, b) => a - b);
    const q = (f: number) => (s.length ? s[Math.min(s.length - 1, Math.floor(f * s.length))]! : null);
    return { p50: q(0.5), p95: q(0.95), n: s.length };
  }

  /**
   * Log window: from a little before detection (the LP add) to now. The enforced marks (sells before
   * entry, bundled buyers, blocks since the LP add) only need logs from the LP block on; a 9k-block
   * window took 10+ s on the public RPC under load. Unknown detection time = the full lookback.
   */
  private window(detectedAt: number | undefined): bigint {
    const max = this.cfg.lookback ?? 9000n;
    if (!detectedAt) return max;
    const blocks = BigInt(Math.ceil(Math.max(0, Date.now() - detectedAt) / 450)) + 400n;
    return blocks < max ? blocks : max;
  }

  private async compute(l: { id: string; token: Address; pool: Hex; detectedAt?: number | undefined }, originP: Promise<OriginLite> | null): Promise<RiskFeatures> {
    const t0 = Date.now();
    const errors: string[] = [];
    const head = await this.c.logs.getBlockNumber().catch(() => null);
    const [logs, code, limits, origin, supply] = await Promise.all([
      head === null
        ? Promise.resolve(null)
        : fetchTransfers(this.c.logs, l.token, head - this.window(l.detectedAt), head).catch((e: Error) => (errors.push(`logs: ${e.message.slice(0, 80)}`), null)),
      this.c.sim.getCode({ address: l.token }).catch(() => (errors.push('code'), undefined)),
      probeLimits(this.c.sim, { router: this.cfg.router, wbnb: this.cfg.wbnb, token: l.token, smallWei: this.cfg.smallWei, ...(this.cfg.bigWei ? { bigWei: this.cfg.bigWei } : {}) }).catch(
        () => null,
      ),
      // the origin trace (funder search) takes seconds; it only feeds the insider share, which no rule
      // uses: wait for it just briefly after starting, so it never sets the features' latency
      originP ? Promise.race([originP.catch(() => null), new Promise<null>((r) => setTimeout(() => r(null), this.cfg.originWaitMs ?? 250))]) : Promise.resolve(null),
      this.c.sim
        .readContract({ address: l.token, abi: [{ type: 'function', name: 'totalSupply', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint256' }] }], functionName: 'totalSupply' })
        .catch(() => null),
    ]);
    const holders =
      logs && head !== null
        ? holderFeatures(logs, {
            token: l.token,
            pool: l.pool,
            atBlock: Number(head),
            launcher: origin?.launcher ?? null,
            insiders: [origin?.creator, origin?.lpAdder, origin?.funder],
            supply: supply as bigint | null,
          })
        : null;
    const scan = scanBytecode(code as Hex | undefined);
    const { score, marks } = riskScore({ holders, scan, limits });
    const latencyMs = Date.now() - t0;
    this.computed++;
    if (errors.length) this.errors++;
    this.lat.push(latencyMs);
    if (this.lat.length > 500) this.lat.shift();
    return { launchId: l.id, token: l.token, atBlock: head === null ? null : Number(head), holders, scan, limits, origin, score, marks, latencyMs, errors };
  }
}

/** The marks that refuse an entry under RISK_RULES ("" = none). */
export function riskReasons(marks: string[], rules: ReadonlySet<string>): string[] {
  return marks.filter((m) => rules.has(m)).map((m) => `risk:${m}`);
}
