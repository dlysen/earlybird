/**
 * Live execution through EarlyBirdExecutor (multi-user): build → sign (signer socket) → fan out to the
 * builders → receipt → decode Bought / Sold. V2 pools only for now (the paper book trades V2 only).
 *
 * The trader, Scout and position manager keep their single-book view (one position per token, sized
 * and priced in BNB). Underneath:
 * - a buy becomes one buyFor per lot (UserBook.nextLots: eligible users, sorted, capped per lot). The
 *   contract pulls each user's risk share of their own USDT; the hot wallet pays only gas (+ tip).
 *   `sizeWei` is the BNB equivalent of the lots' USDT and is what the round-trip sim was run at, so the
 *   sim's tokens-per-BNB turns into the contract's minTokensPerUsdt.
 * - a sell of `amount` tokens becomes sellLot(lot, bps) on every open lot of that token, bps = amount /
 *   tokens held (0 = all). minOut (BNB) is converted to a USDT floor at the USDT/WBNB pair price and
 *   split across lots by their shares. Proceeds (USDT, paid straight to the users) are reported back as
 *   their BNB equivalent so PnL stays in one unit.
 *
 * Nonces: taken just before signing; a refusal or a send that no builder accepted gives the nonce
 * back; a tx that never lands forces a resync from the chain.
 *
 * This module does not decide WHETHER to trade. MODE / LIVE confirmation / caps are checked by the
 * caller and again by the signer.
 */
import { EB_EXECUTOR_ABI, ROUTE, SKIP_REASON } from '@lh/chain';
import { decodeErrorResult, decodeEventLog, encodeFunctionData, getAddress, zeroAddress, type Address, type Hex, type PublicClient, type TransactionReceipt } from 'viem';
import type { NonceManager } from './nonce';
import type { SimCall } from './paperSim';
import { SignerRefused, type SignerClient } from './signerClient';
import type { Submitter } from './submit';
import { bnbToUsdt, minTokensPerUsdt, usdtToBnb, type Lot } from '../users/book';

export type LiveConfig = {
  chainId: number;
  executor: Address;
  wbnb: Address;
  /** minTokensPerUsdt = simulated tokens per USDT × (1 − slippage). */
  slippageBps: number;
  testSellBps: number;
  maxBuyTaxBps: number;
  maxSellTaxBps: number;
  maxRoundTripBps: number;
  deadlineBlocks: number;
  gasLimitBuy: bigint;
  gasLimitSell: bigint;
  /** Gas added to a buyFor per user in the lot. */
  gasPerUser: bigint;
  /** Optional builder tip, paid by the hot wallet (msg.value) only if the buy passes every check. */
  tipWei: bigint;
  tipTo: Address;
  maxBlocksToWait: number;
};

/** What the executor needs from the user book. */
export type LotSource = {
  nextLots(): Lot[];
  /** one member's lot (member buys) */
  lotsFor(user: Address): Lot[];
  used(): void;
  readonly pairPrice: { rUsdt: bigint; rWbnb: bigint };
};

export type Fill =
  | {
      ok: true;
      hash: Hex;
      block: bigint;
      gasUsed: bigint;
      gasPriceWei: bigint;
      firstBuilder: string | null;
      inclusionMs: number;
      tokensOut?: bigint; // buy: tokens kept after the test-sell, all lots
      testSold?: bigint;
      testBack?: bigint;
      buyTaxBps?: number;
      sellTaxBps?: number;
      roundTripBps?: number;
      amountOut?: bigint; // sell: BNB equivalent of the USDT paid to users
      // multi-user detail
      lotIds?: bigint[];
      users?: number;
      usdtIn?: bigint;
      usdtOut?: bigint;
      /** buy: position shares minted for the lot (equals tokens for a token's first lot) */
      sharesMinted?: bigint;
      skipped?: Record<string, number>;
      /** lots that did not fill when another one did */
      partialErrors?: string[];
    }
  | {
      ok: false;
      stage: 'sign' | 'send' | 'revert' | 'dropped' | 'no-users';
      hash?: Hex;
      error: string;
      block?: bigint;
      gasUsed?: bigint;
      gasPriceWei?: bigint;
      firstBuilder?: string | null;
      inclusionMs?: number;
    };

/** Highest gas limit we send (the signer refuses above SIGNER_MAX_GAS, default 8M). A 100-user lot needs ~11M: keep EB_LOT_MAX_USERS ≤ ~60. */
export const GAS_CAP = 8_000_000n;

/** Router round-trip sim gas: what one buy + one sell of this token cost. */
export type GasHint = { buy: number; sell: number };

/** USDT → WBNB hop on the canonical pair, plus the refund conversion back. */
const HOP_GAS = 140_000n;

/**
 * Buy limit: the sim's buy + sell (+30%, + executor overhead) plus the hops, plus `perUser` for each
 * user in the lot, never below the floor, never above GAS_CAP.
 */
export function buyGasLimit(floor: bigint, hint?: GasHint, users = 1, perUser = 110_000n): bigint {
  const base = hint && hint.buy > 0 ? (BigInt(Math.ceil(hint.buy + hint.sell)) * 13n) / 10n + 80_000n : floor;
  const need = (base > floor ? base : floor) + HOP_GAS + perUser * BigInt(users);
  return clampGas(need);
}

/** A limit from a measured / estimated gas: +30% and a margin, never below the floor. */
export function gasFromUsed(floor: bigint, used: bigint): bigint {
  const need = (used * 130n) / 100n + 50_000n;
  return clampGas(need > floor ? need : floor);
}

const clampGas = (g: bigint) => (g > GAS_CAP ? GAS_CAP : g);

/** Result of the exact buy run as a simulation (nothing sent). */
export type BuySim = { ok: true; gasUsed: bigint; gas: bigint } | { ok: false; error: string; outOfGas: boolean };

const v2Pool = (pair: Address) => ({ route: ROUTE.V2, pool: pair, fee: 0, hooks: zeroAddress, parameters: `0x${'00'.repeat(32)}` as Hex });

type LotState = { token: Address; pair: Address; open: bigint };

export class LiveExecutor {
  /** open lots by token (lower-case), recovered from the chain after a restart */
  private readonly lots = new Map<string, Map<bigint, LotState>>();
  private recovered = false;

  constructor(
    private readonly cfg: LiveConfig,
    private readonly signer: SignerClient,
    private readonly nonces: NonceManager,
    private readonly submitter: Submitter,
    private readonly gasPrice: () => bigint,
    private readonly book: LotSource,
    /** Replays a reverted tx at the block before it to read the revert reason (null = reason not read). */
    private readonly replay?: { client: Pick<PublicClient, 'call' | 'estimateGas' | 'request' | 'readContract'>; from: Address },
  ) {}

  // ------------------------------------------------------------------ buys

  buyData(a: { token: Address; pair: Address; sizeWei: bigint; expectedTokens: bigint; head: bigint }, lot: Lot): { data: Hex; value: bigint } {
    const tip = this.cfg.tipWei;
    const data = encodeFunctionData({
      abi: EB_EXECUTOR_ABI,
      functionName: 'buyFor',
      args: [
        {
          pool: v2Pool(a.pair),
          token: a.token,
          quote: this.cfg.wbnb,
          minTokensPerUsdt: minTokensPerUsdt(a.expectedTokens, a.sizeWei, this.book.pairPrice, this.cfg.slippageBps),
          testSellBps: this.cfg.testSellBps,
          maxBuyTaxBps: this.cfg.maxBuyTaxBps,
          maxSellTaxBps: this.cfg.maxSellTaxBps,
          maxRoundTripBps: this.cfg.maxRoundTripBps,
          deadlineBlock: a.head + BigInt(this.cfg.deadlineBlocks),
          builder: tip > 0n ? this.cfg.tipTo : zeroAddress,
          tip,
        },
        lot.users,
      ],
    });
    return { data, value: tip };
  }

  /** Gas limit for a lot: an exact `gas` (from simulateBuy) wins, else from the round-trip sim's gas. */
  buyGas(a: { gas?: bigint; gasHint?: GasHint }, users = this.maxLotUsers()): bigint {
    return a.gas ? clampGas(a.gas) : buyGasLimit(this.cfg.gasLimitBuy, a.gasHint, users, this.cfg.gasPerUser);
  }

  private maxLotUsers(): number {
    return this.book.nextLots().reduce((m, l) => Math.max(m, l.users.length), 1);
  }

  /** The first lot's exact buyFor as an eth_simulateV1 call from the hot wallet. Nothing is signed or sent. */
  async simulateBuy(a: { token: Address; pair: Address; sizeWei: bigint; expectedTokens: bigint; head: bigint; only?: Address }): Promise<BuySim> {
    if (!this.replay) return { ok: false, error: 'LIVE not configured', outOfGas: false };
    const lot = (a.only ? this.book.lotsFor(a.only) : this.book.nextLots())[0];
    if (!lot) return { ok: false, error: 'no eligible users', outOfGas: false };
    const { data, value } = this.buyData({ ...a, head: a.head + 20n }, lot); // wide deadline: the sim must not fail on a lagging head
    const from = this.replay.from;
    const big = value + 10n ** 18n;
    const res = (await this.replay.client.request({
      method: 'eth_simulateV1' as never,
      params: [
        {
          blockStateCalls: [
            { stateOverrides: { [from]: { balance: `0x${big.toString(16)}` } }, calls: [{ from, to: this.cfg.executor, data, value: `0x${value.toString(16)}`, gas: `0x${GAS_CAP.toString(16)}` }] },
          ],
        },
        'latest',
      ] as never,
    })) as { calls: SimCall[] }[];
    const c = res[0]?.calls?.[0];
    if (!c) return { ok: false, error: 'no sim result', outOfGas: false };
    const used = BigInt(c.gasUsed);
    if (c.status === '0x1') return { ok: true, gasUsed: used, gas: gasFromUsed(this.cfg.gasLimitBuy, used) };
    const outOfGas = used * 100n >= GAS_CAP * 98n || /out of gas/i.test(c.error?.message ?? '');
    const why = outOfGas ? `needs more than ${GAS_CAP} gas` : explainRevert({ data: c.returnData, reason: c.error?.message });
    return { ok: false, error: why, outOfGas };
  }

  /** One buyFor per planned lot, in order. Ok when at least one lot filled; the fills are summed. */
  async buy(a: { token: Address; pair: Address; sizeWei: bigint; expectedTokens: bigint; head: bigint; gas?: bigint; gasHint?: GasHint; only?: Address }): Promise<Fill> {
    const plan = a.only ? this.book.lotsFor(a.only) : this.book.nextLots();
    if (plan.length === 0) return { ok: false, stage: 'no-users', error: a.only ? 'this member is not eligible right now (balance, gas credit, allowance, spacing or daily cap)' : 'no eligible users (balance, gas credit, allowance or daily cap)' };
    if (!a.only) this.book.used(); // a member buy doesn't move the rotation
    let agg: Extract<Fill, { ok: true }> | null = null;
    let lastFail: Extract<Fill, { ok: false }> | null = null;
    const errors: string[] = [];
    for (const lot of plan) {
      const { data, value } = this.buyData(a, lot);
      const gas = a.gas && plan.length === 1 ? clampGas(a.gas) : buyGasLimit(this.cfg.gasLimitBuy, a.gasHint, lot.users.length, this.cfg.gasPerUser);
      const f = await this.run(data, value, gas, a.head);
      if (!f.ok) {
        lastFail = f;
        errors.push(`${lot.users.length} users at ${f.stage}: ${f.error}`);
        continue;
      }
      for (const id of f.lotIds ?? []) this.track(id, a.token, a.pair, f.sharesMinted ?? f.tokensOut ?? 0n);
      agg = agg ? mergeFill(agg, f) : f;
    }
    if (!agg) return lastFail ?? { ok: false, stage: 'send', error: 'no lot sent' };
    if (errors.length) agg.partialErrors = errors;
    return agg;
  }

  // ------------------------------------------------------------------ sells

  /**
   * Sell `amount` tokens (0 = all) across the token's open lots. `minOut` is the BNB floor for the
   * whole sale; 0 = any price (emergency).
   */
  async sell(a: { token: Address; pair: Address; amount: bigint; minOut: bigint; emergency: boolean; head: bigint; lotIds?: bigint[]; of?: bigint }): Promise<Fill> {
    await this.recover();
    // a position's own lots only (several positions can hold one token); without lotIds: every lot of the token
    const all = [...(this.lots.get(a.token.toLowerCase())?.entries() ?? [])];
    const open = pickLots(all, a.lotIds);
    if (open.length === 0) return { ok: false, stage: 'send', error: a.lotIds?.length ? `no open lot ${a.lotIds.join(', ')} for this token` : 'no open lot for this token' };
    const totalOpen = open.reduce((s, [, l]) => s + l.open, 0n);
    // part of a position: `amount` out of the position's `of` tokens; part of everything: out of the executor's balance
    const held = a.lotIds?.length && a.of ? a.of : await this.held(a.token, totalOpen);
    const bps = sellBps(a.amount, held);
    const minUsdt = bnbToUsdt(a.minOut, this.book.pairPrice);

    let agg: Extract<Fill, { ok: true }> | null = null;
    let lastFail: Extract<Fill, { ok: false }> | null = null;
    const errors: string[] = [];
    for (const [id, l] of open) {
      const floor = (minUsdt * l.open) / totalOpen;
      const data = this.sellData(id, bps, floor);
      const f = await this.run(data, 0n, await this.sellGas(data), a.head);
      if (!f.ok) {
        lastFail = f;
        errors.push(`lot ${id} at ${f.stage}: ${f.error}`);
        continue;
      }
      l.open = bps === 10_000 ? 0n : l.open - (l.open * BigInt(bps)) / 10_000n;
      agg = agg ? mergeFill(agg, f) : f;
    }
    if (!agg) return lastFail ?? { ok: false, stage: 'send', error: 'no lot sold' };
    agg.amountOut = usdtToBnb(agg.usdtOut ?? 0n, this.book.pairPrice);
    if (errors.length) agg.partialErrors = errors;
    return agg;
  }

  sellData(lotId: bigint, bps: number, minUsdtOut: bigint): Hex {
    return encodeFunctionData({ abi: EB_EXECUTOR_ABI, functionName: 'sellLot', args: [lotId, bps, minUsdtOut] });
  }

  /** Tokens the executor holds for this token (falls back to the share count, 1:1 for a first lot). */
  private async held(token: Address, fallback: bigint): Promise<bigint> {
    if (!this.replay) return fallback;
    try {
      return await this.replay.client.readContract({
        address: token,
        abi: [{ type: 'function', name: 'balanceOf', stateMutability: 'view', inputs: [{ type: 'address' }], outputs: [{ type: 'uint256' }] }] as const,
        functionName: 'balanceOf',
        args: [this.cfg.executor],
      });
    } catch {
      return fallback;
    }
  }

  private track(id: bigint, token: Address, pair: Address, open: bigint): void {
    const k = token.toLowerCase();
    if (!this.lots.has(k)) this.lots.set(k, new Map());
    this.lots.get(k)!.set(id, { token, pair, open: open > 0n ? open : 1n });
  }

  /** Open lots this process tracks (positions whose exits still need the hot wallet's gas). */
  openLotCount(): number {
    let n = 0;
    for (const m of this.lots.values()) n += m.size;
    return n;
  }

  /**
   * Admin sweep from the hot wallet (dashboard → API → engine). `to` is the cold wallet for BNB, or a
   * token contract whose transfer(cold, amount) is in `data`; the signer refuses any other recipient.
   */
  async sendOut(a: { to: Address; data: Hex; value: bigint; gas: bigint; head: bigint }): Promise<{ ok: true; hash: Hex; block: bigint } | { ok: false; stage: string; error: string; hash?: Hex }> {
    const nonce = await this.nonces.take();
    let signed;
    try {
      signed = await this.signer.sign({ type: 'legacy', chainId: this.cfg.chainId, nonce, to: a.to, data: a.data, value: a.value, gas: a.gas, gasPrice: this.gasPrice() });
    } catch (e) {
      this.nonces.release(nonce);
      return { ok: false, stage: 'sign', error: e instanceof SignerRefused ? `refused: ${e.message}` : (e as Error).message };
    }
    const sub = await this.submitter.send(signed.raw, signed.hash);
    if (!sub.first) {
      this.nonces.release(nonce);
      void this.nonces.resync().catch(() => {});
      return { ok: false, stage: 'send', hash: signed.hash, error: sub.results.map((r) => `${r.builder}: ${r.error}`).join('; ') };
    }
    const receipt = await this.submitter.waitReceipt(signed.hash, { maxBlocks: this.cfg.maxBlocksToWait, startBlock: a.head });
    if (!receipt) {
      void this.nonces.resync().catch(() => {});
      return { ok: false, stage: 'dropped', hash: signed.hash, error: `not included within ${this.cfg.maxBlocksToWait} blocks` };
    }
    this.submitter.landed(signed.hash);
    if (receipt.status !== 'success') return { ok: false, stage: 'revert', hash: signed.hash, error: 'reverted on-chain (gas spent)' };
    return { ok: true, hash: signed.hash, block: receipt.blockNumber };
  }

  /** After a restart: rebuild open lots from the chain (lot(1..lotCount)). Once per process. */
  async recover(): Promise<number> {
    if (this.recovered || !this.replay) return 0;
    const c = this.replay.client;
    const n = await c.readContract({ address: this.cfg.executor, abi: EB_EXECUTOR_ABI, functionName: 'lotCount' });
    let found = 0;
    for (let i = 1n; i <= n; i++) {
      if ([...this.lots.values()].some((m) => m.has(i))) continue;
      const [token, , pool, , , open] = await c.readContract({ address: this.cfg.executor, abi: EB_EXECUTOR_ABI, functionName: 'lot', args: [i] });
      if (open > 0n) {
        this.track(i, getAddress(token), getAddress(pool.pool), open);
        this.lots.get(token.toLowerCase())!.get(i)!.open = open;
        found++;
      }
    }
    this.recovered = true;
    return found;
  }

  /** Open lots per token (for the dashboard / recovery checks). */
  openLots(): { token: Address; lotId: bigint; open: bigint }[] {
    const out: { token: Address; lotId: bigint; open: bigint }[] = [];
    for (const m of this.lots.values()) for (const [id, l] of m) if (l.open > 0n) out.push({ token: l.token, lotId: id, open: l.open });
    return out;
  }

  /**
   * Sell gas: estimated on the exact call (1.5 s at most), +30%; the configured limit is the floor plus
   * a per-user payout allowance. A sell the estimate says reverts still goes out (an emergency must try).
   */
  private async sellGas(data: Hex): Promise<bigint> {
    const floor = this.cfg.gasLimitSell + 40_000n * BigInt(this.maxLotUsers());
    if (!this.replay) return clampGas(floor);
    const est = await Promise.race([
      this.replay.client.estimateGas({ account: this.replay.from, to: this.cfg.executor, data, gas: GAS_CAP }).catch(() => null),
      new Promise<null>((r) => setTimeout(() => r(null), 1_500).unref?.()),
    ]);
    return est ? gasFromUsed(this.cfg.gasLimitSell, est) : clampGas(floor);
  }

  // ------------------------------------------------------------------ send

  private async run(data: Hex, value: bigint, gas: bigint, head: bigint): Promise<Fill> {
    const nonce = await this.nonces.take();
    let signed;
    try {
      signed = await this.signer.sign({ type: 'legacy', chainId: this.cfg.chainId, nonce, to: this.cfg.executor, data, value, gas, gasPrice: this.gasPrice() });
    } catch (e) {
      this.nonces.release(nonce);
      return { ok: false, stage: 'sign', error: e instanceof SignerRefused ? `refused: ${e.message}` : (e as Error).message };
    }
    const sub = await this.submitter.send(signed.raw, signed.hash);
    if (!sub.first) {
      this.nonces.release(nonce);
      void this.nonces.resync().catch(() => {});
      return { ok: false, stage: 'send', hash: signed.hash, error: sub.results.map((r) => `${r.builder}: ${r.error}`).join('; ') };
    }
    const receipt = await this.submitter.waitReceipt(signed.hash, { maxBlocks: this.cfg.maxBlocksToWait, startBlock: head });
    if (!receipt) {
      void this.nonces.resync().catch(() => {});
      return { ok: false, stage: 'dropped', hash: signed.hash, error: `not included within ${this.cfg.maxBlocksToWait} blocks` };
    }
    this.submitter.landed(signed.hash);
    const inclusionMs = Date.now() - sub.sentAt;
    if (receipt.status !== 'success') {
      const why = await this.revertReason(data, value, gas, receipt.blockNumber);
      return {
        ok: false,
        stage: 'revert',
        hash: signed.hash,
        error: `reverted on-chain (gas spent)${why ? `: ${why}` : ''}`,
        block: receipt.blockNumber,
        gasUsed: receipt.gasUsed,
        gasPriceWei: receipt.effectiveGasPrice,
        firstBuilder: sub.first,
        inclusionMs,
      };
    }
    return {
      ok: true,
      hash: signed.hash,
      block: receipt.blockNumber,
      gasUsed: receipt.gasUsed,
      gasPriceWei: receipt.effectiveGasPrice,
      firstBuilder: sub.first,
      inclusionMs,
      ...decodeReceipt(receipt, this.cfg.executor, this.book.pairPrice),
    };
  }

  /** Re-run the same call at the end of the previous block: a pass there means the state changed inside the block. */
  async revertReason(data: Hex, value: bigint, gas: bigint, block: bigint): Promise<string | null> {
    if (!this.replay) return null;
    try {
      await this.replay.client.call({ account: this.replay.from, to: this.cfg.executor, data, value, gas, blockNumber: block - 1n });
      return 'passes at the previous block: state changed inside the block (price moved or sells switched off)';
    } catch (e) {
      return explainRevert(e);
    }
  }
}

/** Decode an executor receipt: Bought (+ Joined count, Skipped reasons) or Sold. */
export function decodeReceipt(r: Pick<TransactionReceipt, 'logs'>, executor: Address, price: { rUsdt: bigint; rWbnb: bigint }): Partial<Extract<Fill, { ok: true }>> {
  const out: Partial<Extract<Fill, { ok: true }>> = {};
  let joined = 0;
  const skipped: Record<string, number> = {};
  for (const log of r.logs) {
    if (log.address.toLowerCase() !== executor.toLowerCase()) continue;
    let ev;
    try {
      ev = decodeEventLog({ abi: EB_EXECUTOR_ABI, data: log.data, topics: log.topics });
    } catch {
      continue;
    }
    if (ev.eventName === 'Joined') joined++;
    else if (ev.eventName === 'Skipped') {
      const why = SKIP_REASON[ev.args.reason] ?? `skip-${ev.args.reason}`;
      skipped[why] = (skipped[why] ?? 0) + 1;
    } else if (ev.eventName === 'Bought') {
      const a = ev.args;
      out.lotIds = [a.lotId];
      out.tokensOut = a.tokensKept;
      out.sharesMinted = a.sharesMinted;
      out.usdtIn = a.usdtIn;
      out.testBack = usdtToBnb(a.usdtBack, price);
      out.buyTaxBps = Number(a.buyTaxBps);
      out.sellTaxBps = Number(a.sellTaxBps);
      out.roundTripBps = Number(a.roundTripBps);
    } else if (ev.eventName === 'Sold') {
      out.lotIds = [ev.args.lotId];
      out.usdtOut = ev.args.usdtOut;
      out.amountOut = usdtToBnb(ev.args.usdtOut, price);
    }
  }
  if (joined) out.users = joined;
  if (Object.keys(skipped).length) out.skipped = skipped;
  return out;
}

/** Sum two successful fills (several lots of one buy or sell). Hash / block / builder: the first's. */
export function mergeFill(a: Extract<Fill, { ok: true }>, b: Extract<Fill, { ok: true }>): Extract<Fill, { ok: true }> {
  const add = (x?: bigint, y?: bigint) => (x === undefined && y === undefined ? undefined : (x ?? 0n) + (y ?? 0n));
  const skipped = { ...(a.skipped ?? {}) };
  for (const [k, v] of Object.entries(b.skipped ?? {})) skipped[k] = (skipped[k] ?? 0) + v;
  return {
    ...a,
    gasUsed: a.gasUsed + b.gasUsed,
    tokensOut: add(a.tokensOut, b.tokensOut),
    testBack: add(a.testBack, b.testBack),
    amountOut: add(a.amountOut, b.amountOut),
    usdtIn: add(a.usdtIn, b.usdtIn),
    usdtOut: add(a.usdtOut, b.usdtOut),
    sharesMinted: add(a.sharesMinted, b.sharesMinted),
    users: (a.users ?? 0) + (b.users ?? 0),
    lotIds: [...(a.lotIds ?? []), ...(b.lotIds ?? [])],
    buyTaxBps: Math.max(a.buyTaxBps ?? 0, b.buyTaxBps ?? 0),
    sellTaxBps: Math.max(a.sellTaxBps ?? 0, b.sellTaxBps ?? 0),
    roundTripBps: Math.max(a.roundTripBps ?? 0, b.roundTripBps ?? 0),
    skipped: Object.keys(skipped).length ? skipped : undefined,
  };
}

/** A readable revert reason: the executor's custom errors by name, else the token's / pair's message. */
export function explainRevert(e: unknown): string {
  let cur: unknown = e;
  for (let i = 0; i < 6 && cur; i++) {
    const c = cur as { data?: unknown; reason?: string; cause?: unknown };
    if (typeof c.data === 'string' && /^0x[0-9a-f]{8}/i.test(c.data)) {
      try {
        const d = decodeErrorResult({ abi: EB_EXECUTOR_ABI, data: c.data as Hex });
        return `${d.errorName}(${(d.args ?? []).map(String).join(', ')})`;
      } catch {
        /* not one of ours */
      }
    }
    if (c.reason) return c.reason.slice(0, 160);
    cur = c.cause;
  }
  const m = String((e as { shortMessage?: string })?.shortMessage ?? (e as Error)?.message ?? e);
  return m.replace(/^Execution reverted with reason:\s*/i, '').split('\n')[0]!.slice(0, 160);
}

/** The lots a sell touches: open ones, and only `lotIds` when given (a position's own lots). */
export function pickLots<L extends { open: bigint }>(lots: [bigint, L][], lotIds?: bigint[]): [bigint, L][] {
  const want = lotIds?.length ? new Set(lotIds.map(String)) : null;
  return lots.filter(([id, l]) => l.open > 0n && (!want || want.has(String(id))));
}

/** Share of each lot to sell: `amount` out of `held` tokens (0 or more than held = all). */
export function sellBps(amount: bigint, held: bigint): number {
  return amount === 0n || held === 0n || amount >= held ? 10_000 : Math.max(1, Number((amount * 10_000n) / held));
}
