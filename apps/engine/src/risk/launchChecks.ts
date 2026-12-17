/**
 * Per-launch safety + price snapshot (Phase 4, first slice): can the dev mint, is the LP burned
 * or locked, is the token upgradeable, and what is the price / market cap now vs at launch.
 *
 * Mint:  eth_simulateV1 runs `mint(...)` from each privileged candidate (owner, liquidity adder,
 *        deployer) and then reads totalSupply in the same simulated block. Supply up = "yes".
 *        Otherwise a mint selector in the bytecode = "function" (someone we can't see may mint).
 *        Renamed/hidden mint paths are NOT caught here; the position manager (Phase 5) watches
 *        Transfer-from-0x0 on held tokens as the backstop.
 * LP:    V2 = who holds the LP tokens (burned at 0x0/0xdEaD, PinkLock with unlock date, the dev,
 *        or moved elsewhere); supply collapse = removed. V3 / Infinity = the position NFT owner
 *        (an EOA can remove any time) and pool liquidity vs launch.
 * Price: from reserves / sqrtPrice, in quote units per whole token; mcap = price x totalSupply.
 *
 * All reads are one multicall or one eth_simulateV1 per step. Runs off the hot path.
 */
import type { Address, Hex, LaunchSource } from '@lh/shared';
import { encodeFunctionData, hexToString, keccak256, parseAbi, type PublicClient } from 'viem';

export const PINKLOCK_V2: Address = '0x407993575c91ce7643a4d4cCACc9A98c36eE1BBE';
export const V3_POSITION_MANAGER: Address = '0x46A15B0b27311cedF172AB29E4f4766fbE7F4364';
export const INF_CL_POSITION_MANAGER: Address = '0x55f4c8abA71A1e923edC303eb4fEfF14608cC226';
export const INF_CL_POOL_MANAGER: Address = '0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b';
const DEAD: Address = '0x000000000000000000000000000000000000dEaD';
const ZERO: Address = '0x0000000000000000000000000000000000000000';
const V2_MIN_LIQUIDITY = 1000n;
const EIP1967_IMPL = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc';
const EIP1967_BEACON = '0xa3f0ad74e5423aebfd80d3ef4346578335a9a72aeaee59ff6cb3582b35133d50';
const TRANSFER = '0xddf252ad1be2c89b69c2b068fc378daa952ba7f163c4a11628f55a4df523b3ef';

const ERC20 = parseAbi([
  'function totalSupply() view returns (uint256)',
  'function balanceOf(address) view returns (uint256)',
  'function decimals() view returns (uint8)',
  'function name() view returns (string)',
  'function symbol() view returns (string)',
]);
/** Old tokens (MKR-style) return bytes32 instead of string. */
const ERC20_B32 = parseAbi(['function name() view returns (bytes32)', 'function symbol() view returns (bytes32)']);

/** Token-supplied text: drop control/format characters, collapse spaces, cap the length. */
export function cleanText(v: unknown, max: number): string | null {
  if (typeof v !== 'string') return null;
  const s = v.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  return s ? [...s].slice(0, max).join('') : null;
}
const V2_PAIR = parseAbi(['function getReserves() view returns (uint112, uint112, uint32)']);
const V3_POOL = parseAbi([
  'function slot0() view returns (uint160, int24, uint16, uint16, uint16, uint32, bool)',
  'function liquidity() view returns (uint128)',
]);
const CL_MANAGER = parseAbi([
  'function getSlot0(bytes32 id) view returns (uint160, int24, uint24, uint24)',
  'function getLiquidity(bytes32 id) view returns (uint128)',
]);
const NFT = parseAbi(['function ownerOf(uint256) view returns (address)']);
const PINKLOCK = parseAbi([
  'function totalLockCountForToken(address) view returns (uint256)',
  'function getLocksForToken(address token, uint256 start, uint256 end) view returns ((uint256 id, address token, address owner, uint256 amount, uint256 lockDate, uint256 tgeDate, uint256 tgeBps, uint256 cycle, uint256 cycleBps, uint256 unlockedAmount, string description)[])',
]);
const MINTS = parseAbi([
  'function mint(address to, uint256 amount)',
  'function mint(uint256 amount)',
  'function mintTo(address to, uint256 amount)',
  'function issue(uint256 amount)',
  'function generateTokens(address owner, uint256 amount)',
]);
/** 4-byte selectors of MINTS, for the bytecode scan. */
export const MINT_SELECTORS = ['40c10f19', 'a0712d68', '449a52f8', 'cc872b66', '827f32c0'];

export type MintStatus = 'yes' | 'function' | 'no' | 'unknown';
/**
 * removed = the LP itself was withdrawn. drained = the LP is still there (maybe locked) but the pool's
 * quote side fell below 10% of its peak, or the pool holds more tokens than the token's total supply
 * (forged balances dumped into the pool). Both mean the pool is gone for buyers.
 */
export type LpStatus = 'burned' | 'locked' | 'partly-locked' | 'dev-held' | 'moved' | 'removed' | 'drained' | 'unknown';

export const isRugged = (s: LpStatus) => s === 'removed' || s === 'drained';

/**
 * Bytecode fingerprint: keccak of the runtime code without its Solidity metadata trailer (the CBOR
 * blob whose length is the last 2 bytes), so recompiles of one scam template still match.
 */
export function codeFingerprint(code: Hex | undefined): Hex | null {
  if (!code || code.length <= 2) return null;
  let body = code.slice(2);
  if (body.length > 4) {
    const n = parseInt(body.slice(-4), 16) * 2 + 4;
    if (n > 4 && n < body.length && body.slice(-n, -n + 2) === 'a2') body = body.slice(0, -n);
  }
  return keccak256(`0x${body}`);
}

/** Pure: has the V2 pool been emptied while its LP stayed put? */
export function drainOf(p: { quoteReserve: bigint; baseline: bigint; tokenReserve: bigint; tokenSupply: bigint | undefined }): {
  drained: boolean;
  forged: boolean;
} {
  const forged = p.tokenSupply !== undefined && p.tokenSupply > 0n && p.tokenReserve > p.tokenSupply;
  const drained = forged || (p.baseline > 0n && p.quoteReserve * 10n < p.baseline);
  return { drained, forged };
}

export type LaunchLite = {
  id: string;
  chainId: number;
  source: LaunchSource;
  token: Address;
  quote: Address;
  /** V2 pair / V3 pool address, or Infinity PoolId (bytes32). */
  pool: Hex;
  txHash?: Hex | undefined;
  deployer?: Address | undefined;
  /** Block of the liquidity add (pool-flow reads start here; risk/poolFlow.ts). */
  block?: bigint | undefined;
  /** Quote liquidity at detection (raw units), the drain baseline when the first check comes late. */
  liquidityQuote?: bigint | undefined;
  /** Detection time (ms); set by the watcher. */
  detectedAt?: number | undefined;
  /** Earlier results (engine restart): keeps launch price, peaks and the check count. */
  prior?: { n: number; priceLaunch: number | null; priceMax: number | null; liqMax: number | null } | undefined;
};

export type LaunchCheck = {
  launchId: string;
  chainId: number;
  token: Address;
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  checkedAt: number;
  n: number;
  mint: MintStatus;
  mintBy: Address | null;
  upgradeable: boolean | null;
  lp: LpStatus;
  lpBurnedBps: number | null;
  lpLockedBps: number | null;
  lpDevBps: number | null;
  lpLocker: string | null;
  lpUnlockAt: number | null; // ms
  /** The pool held more tokens than the total supply: balances were forged. */
  supplyForged: boolean;
  /** Runtime bytecode fingerprint (see codeFingerprint). */
  codeHash: Hex | null;
  /** Same bytecode as a token whose pool was drained earlier. */
  knownScam: boolean;
  /** Quote units per whole token. */
  priceLaunch: number | null;
  priceNow: number | null;
  priceMax: number | null;
  mcapNow: number | null;
  /** Quote-side liquidity now / peak since detection, in quote units (V2 only). */
  liqNow: number | null;
  liqMax: number | null;
};

/** What we learn once per launch (from its liquidity receipt) and keep across re-checks. */
type Static = {
  adder?: Address;
  lpMinted: bigint;
  lpRecipients: Address[];
  positionNft?: { manager: Address; ids: bigint[] };
  decimals?: number;
  decimalsKnown?: boolean;
  name?: string | null;
  symbol?: string | null;
  firstLiquidity?: bigint;
  maxLpSupply: bigint;
  priceLaunch?: number;
  priceMax?: number;
  liqMax?: number;
  liqMaxRaw?: bigint;
  mintChecked?: { status: MintStatus; by: Address | null; upgradeable: boolean | null; owner: Address | null };
  codeHash?: Hex | null;
};

const lower = (a: string) => a.toLowerCase() as Address;
const bps = (part: bigint, whole: bigint) => (whole === 0n ? 0 : Number((part * 10_000n) / whole));

/** Infinity pools are a 32-byte PoolId; V3 by source; everything else (incl. launchpad graduations) is a V2 pair. */
function routeOf(l: LaunchLite): 'v2' | 'v3' | 'inf' {
  if (l.pool.length === 66 || l.source === 'infinity-cl' || l.source === 'infinity-bin') return 'inf';
  return l.source === 'v3' ? 'v3' : 'v2';
}

// ------------------------------------------------------------------------------------ pure helpers

export function classifyLp(x: {
  supply: bigint;
  maxSupply: bigint;
  burned: bigint;
  locked: bigint;
  dev: bigint;
}): { status: LpStatus; burnedBps: number; lockedBps: number; devBps: number } {
  const { supply, maxSupply, burned, locked, dev } = x;
  if (maxSupply > 0n && supply * 10n < maxSupply) return { status: 'removed', burnedBps: 0, lockedBps: 0, devBps: 0 };
  const burnedBps = bps(burned, supply);
  const lockedBps = bps(locked, supply);
  const devBps = bps(dev, supply);
  const safe = burnedBps + lockedBps;
  let status: LpStatus;
  if (safe >= 9_500) status = lockedBps > 0 ? 'locked' : 'burned';
  else if (devBps >= 5_000) status = 'dev-held';
  else if (safe >= 5_000) status = 'partly-locked';
  else status = 'moved';
  return { status, burnedBps, lockedBps, devBps };
}

/** Price of 1 whole token in quote units from a sqrtPriceX96 (token/quote order aware). */
export function priceFromSqrt(sqrtPriceX96: bigint, tokenIs0: boolean, tokenDecimals: number, quoteDecimals = 18): number {
  const r = Number(sqrtPriceX96) / 2 ** 96;
  const p1per0 = r * r; // raw currency1 per raw currency0
  const raw = tokenIs0 ? p1per0 : p1per0 === 0 ? 0 : 1 / p1per0; // raw quote per raw token
  return raw * 10 ** (tokenDecimals - quoteDecimals);
}

export function priceFromReserves(tokenReserve: bigint, quoteReserve: bigint, tokenDecimals: number, quoteDecimals = 18): number {
  if (tokenReserve === 0n) return 0;
  return Number(quoteReserve) / 10 ** quoteDecimals / (Number(tokenReserve) / 10 ** tokenDecimals);
}

export function hasMintSelector(code: Hex | undefined): boolean {
  if (!code || code.length < 10) return false;
  const c = code.toLowerCase();
  return MINT_SELECTORS.some((s) => c.includes(`63${s}`)); // PUSH4 <selector> in the dispatcher
}

// ------------------------------------------------------------------------------------ checker

export type TokenMeta = { name: string | null; symbol: string | null; decimals: number | null };

export class LaunchChecker {
  private readonly statics = new Map<string, Static>();

  constructor(
    private readonly client: PublicClient,
    /** Fingerprints of tokens whose pools were drained (shared with the watcher, grows at runtime). */
    readonly scamCodes: Set<string> = new Set(),
  ) {}

  forget(launchId: string): void {
    this.statics.delete(launchId);
  }

  async check(l: LaunchLite, owner: Address | null, n: number): Promise<LaunchCheck> {
    const st = await this.static(l);
    const route = routeOf(l);
    const [mint, lpPrice] = await Promise.all([
      this.mint(l, st, owner),
      route === 'v2' ? this.v2(l, st) : this.concentrated(l, st, route),
    ]);
    const removed = isRugged(lpPrice.lp.lp);
    if (lpPrice.price !== null && !removed) {
      st.priceLaunch ??= lpPrice.price;
      st.priceMax = Math.max(st.priceMax ?? 0, lpPrice.price);
    }
    if (lpPrice.liq !== null) st.liqMax = Math.max(st.liqMax ?? 0, lpPrice.liq);
    return {
      launchId: l.id,
      chainId: l.chainId,
      token: lower(l.token),
      name: st.name ?? null,
      symbol: st.symbol ?? null,
      decimals: st.decimalsKnown ? (st.decimals ?? null) : null,
      checkedAt: Date.now(),
      n,
      mint: mint.status,
      mintBy: mint.by,
      upgradeable: mint.upgradeable,
      ...lpPrice.lp,
      supplyForged: lpPrice.forged,
      codeHash: st.codeHash ?? null,
      knownScam: !!st.codeHash && this.scamCodes.has(st.codeHash),
      priceLaunch: st.priceLaunch ?? null,
      // a drained pool's leftover dust gives a meaningless price
      priceNow: removed ? null : lpPrice.price,
      priceMax: st.priceMax ?? null,
      mcapNow: removed ? null : lpPrice.mcap,
      liqNow: lpPrice.liq,
      liqMax: st.liqMax ?? null,
    };
  }

  async codeHash(token: Address): Promise<Hex | null> {
    return codeFingerprint(await this.client.getCode({ address: token }));
  }

  /** Token metadata only (for backfilling rows checked before metadata existed). */
  async tokenMeta(token: Address): Promise<TokenMeta> {
    const st: Static = { lpMinted: 0n, lpRecipients: [], maxLpSupply: 0n };
    await this.meta(token, st);
    return { name: st.name ?? null, symbol: st.symbol ?? null, decimals: st.decimalsKnown ? (st.decimals ?? null) : null };
  }

  /** decimals / name / symbol in one multicall; bytes32 fallback for name and symbol. */
  private async meta(token: Address, st: Static): Promise<void> {
    const fns = ['decimals', 'name', 'symbol'] as const;
    let r: { status: 'success' | 'failure'; result?: unknown }[] = [];
    try {
      r = (await this.client.multicall({
        contracts: fns.map((functionName) => ({ address: token, abi: ERC20, functionName })) as never,
        allowFailure: true,
      })) as typeof r;
    } catch {
      /* RPC error: defaults below */
    }
    const dec = r[0]?.status === 'success' ? Number(r[0].result) : NaN;
    st.decimalsKnown = Number.isInteger(dec) && dec >= 0 && dec <= 36;
    st.decimals = st.decimalsKnown ? dec : 18;
    const text = async (i: 1 | 2, max: number) => {
      if (r[i]?.status === 'success') return cleanText(r[i]!.result, max);
      try {
        const b = await this.client.readContract({ address: token, abi: ERC20_B32, functionName: fns[i] as 'name' | 'symbol' });
        return cleanText(hexToString(b, { size: 32 }).replace(/\0+$/, ''), max);
      } catch {
        return null;
      }
    };
    [st.name, st.symbol] = await Promise.all([text(1, 64), text(2, 32)]);
  }

  /** Once per launch: liquidity receipt (adder, LP recipients, position NFTs) and token decimals. */
  private async static(l: LaunchLite): Promise<Static> {
    const have = this.statics.get(l.id);
    if (have) return have;
    const st: Static = { lpMinted: 0n, lpRecipients: [], maxLpSupply: 0n };
    if (l.prior) {
      st.priceLaunch = l.prior.priceLaunch ?? undefined;
      st.priceMax = l.prior.priceMax ?? undefined;
      st.liqMax = l.prior.liqMax ?? undefined;
      if (l.prior.liqMax) st.liqMaxRaw = BigInt(Math.floor(l.prior.liqMax * 1e18));
    }
    if (l.liquidityQuote && l.liquidityQuote > (st.liqMaxRaw ?? 0n)) st.liqMaxRaw = l.liquidityQuote;
    await this.meta(l.token, st);
    if (l.txHash) {
      try {
        const r = await this.client.getTransactionReceipt({ hash: l.txHash });
        st.adder = lower(r.from);
        const pool = l.pool.toLowerCase();
        const ids = new Map<Address, bigint[]>();
        for (const g of r.logs) {
          if (g.topics[0] !== TRANSFER || !g.topics[1] || BigInt(g.topics[1]) !== 0n) continue;
          const addr = lower(g.address);
          const to = `0x${g.topics[2]!.slice(26)}` as Address;
          if (addr === pool && g.topics.length === 3) {
            const amt = BigInt(g.data);
            st.lpMinted += amt;
            if (BigInt(to) !== 0n) st.lpRecipients.push(lower(to));
          } else if (g.topics.length === 4 && (addr === lower(V3_POSITION_MANAGER) || addr === lower(INF_CL_POSITION_MANAGER))) {
            ids.set(addr, [...(ids.get(addr) ?? []), BigInt(g.topics[3]!)]);
          }
        }
        const [mgr, list] = [...ids.entries()][0] ?? [];
        if (mgr && list) st.positionNft = { manager: mgr, ids: list };
        st.maxLpSupply = st.lpMinted;
      } catch {
        /* receipt unavailable: LP holders unknown */
      }
    }
    this.statics.set(l.id, st);
    return st;
  }

  // ---- mint / upgradeable -------------------------------------------------------------------

  private async mint(l: LaunchLite, st: Static, owner: Address | null) {
    // re-run only when the owner changed (e.g. renounced) or the first run failed
    if (st.mintChecked && st.mintChecked.status !== 'unknown' && st.mintChecked.owner === owner) return st.mintChecked;
    let status: MintStatus = 'unknown';
    let by: Address | null = null;
    let upgradeable: boolean | null = null;
    try {
      const [code, impl, beacon] = await Promise.all([
        this.client.getCode({ address: l.token }),
        this.client.getStorageAt({ address: l.token, slot: EIP1967_IMPL }),
        this.client.getStorageAt({ address: l.token, slot: EIP1967_BEACON }),
      ]);
      upgradeable = [impl, beacon].some((v) => v !== undefined && BigInt(v) !== 0n);
      st.codeHash = codeFingerprint(code);
      const candidates = [...new Set([owner, st.adder, l.deployer].filter((a): a is Address => !!a && BigInt(a) !== 0n).map(lower))];
      for (const from of candidates) {
        if (await this.simulateMint(l.token, from)) {
          status = 'yes';
          by = from;
          break;
        }
      }
      if (status !== 'yes') status = hasMintSelector(code) || upgradeable ? 'function' : 'no';
    } catch {
      status = 'unknown';
    }
    st.mintChecked = { status, by, upgradeable, owner };
    return st.mintChecked;
  }

  /** True when any mint variant called by `from` raises totalSupply in a simulated block. */
  private async simulateMint(token: Address, from: Address): Promise<boolean> {
    const amount = 10n ** 24n;
    const supplyCall = { to: token, data: encodeFunctionData({ abi: ERC20, functionName: 'totalSupply' }) };
    const variants: Hex[] = [
      encodeFunctionData({ abi: MINTS, functionName: 'mint', args: [from, amount] }),
      encodeFunctionData({ abi: MINTS, functionName: 'mint', args: [amount] }),
      encodeFunctionData({ abi: MINTS, functionName: 'mintTo', args: [from, amount] }),
      encodeFunctionData({ abi: MINTS, functionName: 'issue', args: [amount] }),
      encodeFunctionData({ abi: MINTS, functionName: 'generateTokens', args: [from, amount] }),
    ];
    const blockStateCalls = variants.map((data) => ({ calls: [supplyCall, { from, to: token, data }, supplyCall] }));
    // one simulation per variant, all in one request (each block starts from the same state? no:
    // state carries over between blocks, which only makes a later mint easier to see; fine here)
    type SimCall = { status: Hex; returnData: Hex };
    const res = (await this.client.request({
      method: 'eth_simulateV1' as never,
      params: [{ blockStateCalls }, 'latest'] as never,
    })) as { calls: SimCall[] }[];
    for (const blk of res) {
      const [before, m, after] = blk.calls;
      if (!before || !m || !after || m.status !== '0x1' || after.status !== '0x1') continue;
      if (BigInt(after.returnData) > BigInt(before.returnData)) return true;
    }
    return false;
  }

  // ---- V2 ----------------------------------------------------------------------------------

  private async v2(l: LaunchLite, st: Static) {
    const pair = l.pool as Address;
    const holders = st.lpRecipients;
    const calls = [
      { address: pair, abi: ERC20, functionName: 'totalSupply' },
      { address: pair, abi: ERC20, functionName: 'balanceOf', args: [DEAD] },
      { address: pair, abi: ERC20, functionName: 'balanceOf', args: [ZERO] },
      { address: pair, abi: ERC20, functionName: 'balanceOf', args: [PINKLOCK_V2] },
      { address: pair, abi: V2_PAIR, functionName: 'getReserves' },
      { address: l.token, abi: ERC20, functionName: 'totalSupply' },
      ...holders.map((h) => ({ address: pair, abi: ERC20, functionName: 'balanceOf', args: [h] })),
    ] as const;
    const r = (await this.client.multicall({ contracts: calls as never, allowFailure: true })) as { status: 'success' | 'failure'; result?: unknown }[];
    const ok = <T>(i: number): T | undefined => (r[i]?.status === 'success' ? (r[i]!.result as T) : undefined);
    const supply = ok<bigint>(0);
    const reserves = ok<readonly [bigint, bigint, number]>(4);
    const tokenSupply = ok<bigint>(5);

    let lp: Pick<LaunchCheck, 'lp' | 'lpBurnedBps' | 'lpLockedBps' | 'lpDevBps' | 'lpLocker' | 'lpUnlockAt'> = {
      lp: 'unknown', lpBurnedBps: null, lpLockedBps: null, lpDevBps: null, lpLocker: null, lpUnlockAt: null,
    };
    if (supply !== undefined) {
      if (supply > st.maxLpSupply) st.maxLpSupply = supply;
      const zero = ok<bigint>(2) ?? 0n;
      const burned = (ok<bigint>(1) ?? 0n) + (zero > V2_MIN_LIQUIDITY ? zero - V2_MIN_LIQUIDITY : 0n);
      const locked = ok<bigint>(3) ?? 0n;
      const dev = holders.reduce((s, _h, i) => s + (ok<bigint>(6 + i) ?? 0n), 0n);
      const effective = supply > V2_MIN_LIQUIDITY ? supply - V2_MIN_LIQUIDITY : supply;
      const c = classifyLp({ supply: effective, maxSupply: st.maxLpSupply, burned, locked, dev });
      lp = { lp: c.status, lpBurnedBps: c.burnedBps, lpLockedBps: c.lockedBps, lpDevBps: c.devBps, lpLocker: null, lpUnlockAt: null };
      if (locked > 0n && c.status !== 'removed') {
        lp.lpLocker = 'PinkLock';
        lp.lpUnlockAt = await this.pinkUnlock(pair);
      }
    }

    let price: number | null = null;
    let liq: number | null = null;
    let mcap: number | null = null;
    let forged = false;
    if (reserves) {
      const tokenIs0 = lower(l.token) < lower(l.quote);
      const [rt, rq] = tokenIs0 ? [reserves[0], reserves[1]] : [reserves[1], reserves[0]];
      price = priceFromReserves(rt, rq, st.decimals ?? 18);
      liq = Number(rq) / 1e18;
      if (tokenSupply !== undefined) mcap = price * (Number(tokenSupply) / 10 ** (st.decimals ?? 18));
      const d = drainOf({ quoteReserve: rq, baseline: st.liqMaxRaw ?? 0n, tokenReserve: rt, tokenSupply });
      forged = d.forged;
      if (d.drained && lp.lp !== 'removed') lp = { ...lp, lp: 'drained' };
      if (rq > (st.liqMaxRaw ?? 0n)) st.liqMaxRaw = rq;
    }
    return { lp, price, liq, mcap, forged };
  }

  /** Earliest unlock (ms) among this LP's PinkLock locks that still hold tokens. */
  private async pinkUnlock(pair: Address): Promise<number | null> {
    try {
      const count = await this.client.readContract({ address: PINKLOCK_V2, abi: PINKLOCK, functionName: 'totalLockCountForToken', args: [pair] });
      if (count === 0n) return null;
      const locks = await this.client.readContract({
        address: PINKLOCK_V2,
        abi: PINKLOCK,
        functionName: 'getLocksForToken',
        args: [pair, 0n, count > 20n ? 19n : count - 1n],
      });
      const live = locks.filter((k) => k.amount > k.unlockedAmount);
      if (!live.length) return null;
      const s = live.reduce((m, k) => (k.tgeDate < m ? k.tgeDate : m), live[0]!.tgeDate);
      // some lockers pass milliseconds by mistake: anything past year 3000 is "forever"
      return s > 32_503_680_000n ? Number.MAX_SAFE_INTEGER : Number(s) * 1000;
    } catch {
      return null;
    }
  }

  // ---- V3 / Infinity CL --------------------------------------------------------------------

  private async concentrated(l: LaunchLite, st: Static, route: 'v3' | 'inf') {
    const nft = st.positionNft;
    const calls = [
      route === 'v3'
        ? { address: l.pool as Address, abi: V3_POOL, functionName: 'slot0' }
        : { address: INF_CL_POOL_MANAGER, abi: CL_MANAGER, functionName: 'getSlot0', args: [l.pool] },
      route === 'v3'
        ? { address: l.pool as Address, abi: V3_POOL, functionName: 'liquidity' }
        : { address: INF_CL_POOL_MANAGER, abi: CL_MANAGER, functionName: 'getLiquidity', args: [l.pool] },
      { address: l.token, abi: ERC20, functionName: 'totalSupply' },
      ...(nft?.ids ?? []).map((id) => ({ address: nft!.manager, abi: NFT, functionName: 'ownerOf', args: [id] })),
    ];
    const r = (await this.client.multicall({ contracts: calls as never, allowFailure: true })) as { status: 'success' | 'failure'; result?: unknown }[];
    const ok = <T>(i: number): T | undefined => (r[i]?.status === 'success' ? (r[i]!.result as T) : undefined);
    const slot0 = ok<readonly [bigint, ...unknown[]]>(0);
    const liquidity = ok<bigint>(1);
    const tokenSupply = ok<bigint>(2);

    let status: LpStatus = 'unknown';
    if (liquidity !== undefined) {
      st.firstLiquidity ??= liquidity;
      const first = st.firstLiquidity;
      if (first > 0n && liquidity * 10n < first) status = 'removed';
      else if (nft?.ids.length) {
        const owners = nft.ids.map((_, i) => ok<Address>(3 + i)).filter((a): a is Address => !!a).map(lower);
        if (!owners.length) status = 'removed'; // position NFT burned = liquidity withdrawn
        else if (owners.every((o) => o === lower(DEAD) || o === lower(ZERO))) status = 'burned';
        else if (owners.some((o) => o === st.adder || o === lower(l.deployer ?? ZERO))) status = 'dev-held';
        else status = 'moved';
      } else status = 'dev-held'; // added straight to the pool by a contract we can't see into: removable
    }

    let price: number | null = null;
    let mcap: number | null = null;
    if (slot0 && slot0[0] > 0n) {
      const quote = route === 'inf' && BigInt(l.quote) === 0n ? ZERO : lower(l.quote);
      const tokenIs0 = lower(l.token) < quote;
      price = priceFromSqrt(slot0[0], tokenIs0, st.decimals ?? 18);
      if (tokenSupply !== undefined) mcap = price * (Number(tokenSupply) / 10 ** (st.decimals ?? 18));
    }
    return {
      lp: { lp: status, lpBurnedBps: null, lpLockedBps: null, lpDevBps: null, lpLocker: null, lpUnlockAt: null },
      price,
      liq: null,
      mcap,
      forged: false,
    };
  }
}

// ------------------------------------------------------------------------------------ scheduler

export type LaunchCheckUpdate = { check: LaunchCheck; launch: LaunchLite };

/**
 * Re-checks each launch on a schedule measured from its detection time (default 0, 30 s, 1, 2,
 * 5, 10, 15, 30, 60 min). Stops early once the LP is removed. Max `maxConcurrent` checks at once.
 */
export class LaunchCheckWatcher {
  private readonly checker: LaunchChecker;

  tokenMeta(token: Address): Promise<TokenMeta> {
    return this.checker.tokenMeta(token);
  }

  async codeHash(token: Address): Promise<Hex | null> {
    return this.checker.codeHash(token);
  }
  private readonly tracked = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private inFlight = 0;
  private readonly queue: (() => void)[] = [];
  checks = 0;
  errors = 0;

  constructor(
    client: PublicClient,
    scamCodes: Set<string>,
    private readonly ownerOf: (token: Address) => Address | null,
    private readonly onUpdate: (u: LaunchCheckUpdate) => void,
    private readonly scheduleMs: number[] = [0, 30_000, 60_000, 120_000, 300_000, 600_000, 900_000, 1_800_000, 3_600_000],
    private readonly maxConcurrent = 6,
  ) {
    this.checker = new LaunchChecker(client, scamCodes);
  }

  get watching(): number {
    return this.tracked.size;
  }

  track(l: LaunchLite, detectedAtMs = Date.now()): void {
    if (this.tracked.has(l.id)) return;
    this.tracked.add(l.id);
    // first check now, then every schedule point (from detection) still in the future
    const now = Date.now();
    const dues = this.scheduleMs.map((t) => detectedAtMs + t).filter((at) => at > now);
    this.run({ ...l, detectedAt: detectedAtMs }, (l.prior?.n ?? 0) + 1, dues);
  }

  private run(l: LaunchLite, n: number, dues: number[]): void {
    this.enqueue(async () => {
      let removed = false;
      try {
        const c = await this.checker.check(l, this.ownerOf(l.token), n);
        this.checks++;
        removed = isRugged(c.lp);
        this.onUpdate({ check: c, launch: l });
      } catch {
        this.errors++;
      }
      const [next, ...rest] = dues;
      if (removed || next === undefined) {
        this.tracked.delete(l.id);
        this.checker.forget(l.id);
        return;
      }
      const t = setTimeout(() => {
        this.timers.delete(t);
        this.run(l, n + 1, rest);
      }, Math.max(0, next - Date.now()));
      t.unref();
      this.timers.add(t);
    });
  }

  private enqueue(job: () => Promise<void>): void {
    const start = () => {
      this.inFlight++;
      void job().finally(() => {
        this.inFlight--;
        this.queue.shift()?.();
      });
    };
    if (this.inFlight < this.maxConcurrent) start();
    else this.queue.push(start);
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.queue.length = 0;
  }
}
