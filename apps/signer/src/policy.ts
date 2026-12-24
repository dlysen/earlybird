/**
 * Signing policy (spec §7.6, EarlyBird multi-user). The signer re-checks every transaction itself,
 * assuming the engine that built it may be compromised. Anything not explicitly allowed is refused.
 *
 * The hot wallet is the executor's operator. Users' USDT never passes through it: the contract pulls
 * each user's risk share itself and enforces per-user rate limits and guard ceilings. What leaves the
 * hot wallet as value is the builder tip (buyFor) and gas-credit refunds (refundGas); those are capped
 * per tx and per day here.
 *
 * Allowed:
 *   1. EarlyBirdExecutor.buyFor   value = tip ≤ cap, users 1..maxUsersPerLot, test-sell on, tax / round-trip
 *                                 caps within the signer's own limits, a deadline block, minTokensPerUsdt > 0
 *   2. EarlyBirdExecutor.sellLot  value 0, bps 1..10000
 *   3. EarlyBirdExecutor.refundGas value 1..maxRefundWei, counted against the daily value cap
 *   4. plain BNB to COLD_WALLET_ADDRESS (sweep of operator float), no data
 *   5. ERC-20 transfer(COLD_WALLET_ADDRESS, amount) on a token contract (a token that landed on the hot
 *      wallet): value 0, recipient fixed to the cold wallet, gas ≤ TOKEN_SWEEP_MAX_GAS
 * Always: chainId fixed, legacy or EIP-1559 only (no EIP-7702 authorizations, no blobs),
 * gas limit and gas price capped, a per-minute rate limit.
 */
import { EB_EXECUTOR_ABI, EB_SELECTORS } from '@lh/chain';
import { decodeFunctionData, getAddress, parseAbi, type Address, type Hex } from 'viem';

/** Token sweeps call a contract we don't control: keep their gas small so they can't be used to burn the float. */
export const TOKEN_SWEEP_MAX_GAS = 150_000n;
const ERC20_TRANSFER_ABI = parseAbi(['function transfer(address to, uint256 amount) returns (bool)']);
const ERC20_TRANSFER = '0xa9059cbb';
import { z } from 'zod';

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const uint = z.string().regex(/^\d{1,78}$/); // decimal string (JSON has no bigint)

/** What the engine may ask to sign. `.strict()`: unknown fields (authorizationList, blobs…) are refused. */
export const TxRequest = z
  .object({
    type: z.enum(['legacy', 'eip1559']),
    chainId: z.number().int().positive(),
    nonce: z.number().int().min(0),
    to: addr,
    data: z.string().regex(/^0x([0-9a-fA-F]{2})*$/).default('0x'),
    value: uint.default('0'),
    gas: uint,
    gasPrice: uint.optional(),
    maxFeePerGas: uint.optional(),
    maxPriorityFeePerGas: uint.optional(),
  })
  .strict();
export type TxRequest = z.infer<typeof TxRequest>;

export type PolicyConfig = {
  chainId: number;
  executor: Address;
  coldWallet: Address;
  /** BNB value (tips + refunds) the hot wallet may send to the executor per UTC day */
  maxDailyValueWei: bigint;
  maxTipWei: bigint;
  maxRefundWei: bigint;
  maxUsersPerLot: number;
  maxGas: bigint;
  maxGasPriceWei: bigint;
  maxBuyTaxBps: number;
  maxSellTaxBps: number;
  maxRoundTripBps: number;
  maxSignsPerMinute: number;
};

export type PolicyState = { day: string; spentWei: bigint; recent: number[] };

export type Verdict =
  | { ok: true; kind: 'buy' | 'sell' | 'refund' | 'sweep'; spendWei: bigint; summary: string }
  | { ok: false; reason: string };

export const utcDay = (t: number) => new Date(t).toISOString().slice(0, 10);

const no = (reason: string): Verdict => ({ ok: false, reason });

/** Pure check. The caller applies `spendWei` to the state only after it has signed. */
export function checkTx(tx: TxRequest, cfg: PolicyConfig, st: PolicyState, now = Date.now()): Verdict {
  if (tx.chainId !== cfg.chainId) return no(`chainId ${tx.chainId} is not ${cfg.chainId}`);
  const gas = BigInt(tx.gas);
  if (gas === 0n || gas > cfg.maxGas) return no(`gas limit ${gas} outside 1..${cfg.maxGas}`);
  if (tx.type === 'legacy') {
    if (tx.gasPrice === undefined || tx.maxFeePerGas !== undefined || tx.maxPriorityFeePerGas !== undefined) return no('legacy tx needs gasPrice only');
    if (BigInt(tx.gasPrice) > cfg.maxGasPriceWei) return no(`gasPrice above ${cfg.maxGasPriceWei} wei`);
  } else {
    if (tx.maxFeePerGas === undefined || tx.maxPriorityFeePerGas === undefined || tx.gasPrice !== undefined) return no('eip1559 tx needs maxFeePerGas + maxPriorityFeePerGas');
    if (BigInt(tx.maxFeePerGas) > cfg.maxGasPriceWei) return no(`maxFeePerGas above ${cfg.maxGasPriceWei} wei`);
    if (BigInt(tx.maxPriorityFeePerGas) > BigInt(tx.maxFeePerGas)) return no('priority fee above max fee');
  }
  const recent = st.recent.filter((t) => now - t < 60_000);
  if (recent.length >= cfg.maxSignsPerMinute) return no(`rate limit: ${cfg.maxSignsPerMinute} signatures per minute`);

  const to = getAddress(tx.to);
  const value = BigInt(tx.value);
  const data = tx.data as Hex;

  // 4. sweep to cold
  if (to === getAddress(cfg.coldWallet)) {
    if (data !== '0x') return no('calls to the cold wallet are not allowed, only plain transfers');
    if (value === 0n) return no('empty sweep');
    return { ok: true, kind: 'sweep', spendWei: 0n, summary: `sweep ${value} wei to cold` };
  }
  // 5. token sweep to cold (only an ERC-20 transfer whose recipient is the cold wallet)
  if (to !== getAddress(cfg.executor) && data.slice(0, 10).toLowerCase() === ERC20_TRANSFER) {
    if (value !== 0n) return no('token sweep must not carry BNB');
    if (gas > TOKEN_SWEEP_MAX_GAS) return no(`token sweep gas above ${TOKEN_SWEEP_MAX_GAS}`);
    if (data.length !== 2 + 8 + 128) return no('token sweep data is not a plain transfer(address,uint256)');
    let args: readonly [Address, bigint];
    try {
      args = decodeFunctionData({ abi: ERC20_TRANSFER_ABI, data }).args;
    } catch {
      return no('token sweep data does not decode');
    }
    if (getAddress(args[0]) !== getAddress(cfg.coldWallet)) return no(`token sweep recipient ${args[0]} is not the cold wallet`);
    if (args[1] === 0n) return no('empty token sweep');
    return { ok: true, kind: 'sweep', spendWei: 0n, summary: `sweep ${args[1]} of token ${to} to cold` };
  }
  if (to !== getAddress(cfg.executor)) return no(`destination ${to} is not the executor or the cold wallet`);

  const selector = data.slice(0, 10).toLowerCase();
  let decoded: ReturnType<typeof decodeFunctionData<typeof EB_EXECUTOR_ABI>>;
  try {
    decoded = decodeFunctionData({ abi: EB_EXECUTOR_ABI, data });
  } catch {
    return no(`selector ${selector} not allowed or calldata malformed`);
  }
  const day = utcDay(now);
  const spent = st.day === day ? st.spentWei : 0n;
  const dailyCap = (v: bigint): Verdict | null =>
    spent + v > cfg.maxDailyValueWei ? no(`daily value cap: ${spent} + ${v} > ${cfg.maxDailyValueWei}`) : null;

  switch (decoded.functionName) {
    case 'buyFor': {
      if (selector !== EB_SELECTORS.buyFor) return no('selector mismatch');
      const [p, users] = decoded.args;
      if (value !== p.tip) return no('value is not the tip');
      if (p.tip > cfg.maxTipWei) return no(`tip above ${cfg.maxTipWei}`);
      if (p.tip > 0n) {
        const capped = dailyCap(value);
        if (capped) return capped;
      }
      if (users.length === 0 || users.length > cfg.maxUsersPerLot) return no(`users ${users.length} outside 1..${cfg.maxUsersPerLot}`);
      for (let i = 1; i < users.length; i++) {
        if (users[i]!.toLowerCase() <= users[i - 1]!.toLowerCase()) return no('users must be strictly ascending');
      }
      if (p.testSellBps === 0 || p.testSellBps > 5000) return no('test-sell must be on (1–5000 bps)');
      if (p.maxBuyTaxBps > cfg.maxBuyTaxBps) return no(`maxBuyTaxBps above ${cfg.maxBuyTaxBps}`);
      if (p.maxSellTaxBps > cfg.maxSellTaxBps) return no(`maxSellTaxBps above ${cfg.maxSellTaxBps}`);
      if (p.maxRoundTripBps > cfg.maxRoundTripBps) return no(`maxRoundTripBps above ${cfg.maxRoundTripBps}`);
      if (p.deadlineBlock === 0n) return no('a deadline block is required');
      if (p.minTokensPerUsdt === 0n) return no('minTokensPerUsdt must be set');
      return { ok: true, kind: 'buy', spendWei: value, summary: `buyFor ${p.token} for ${users.length} users, tip ${p.tip}` };
    }
    case 'sellLot': {
      if (selector !== EB_SELECTORS.sellLot) return no('selector mismatch');
      if (value !== 0n) return no('sells carry no value');
      const [lotId, bps] = decoded.args;
      if (bps === 0 || bps > 10_000) return no('bps outside 1..10000');
      return { ok: true, kind: 'sell', spendWei: 0n, summary: `sellLot ${lotId} ${bps} bps` };
    }
    case 'refundGas': {
      if (selector !== EB_SELECTORS.refundGas) return no('selector mismatch');
      if (value === 0n) return no('empty refund');
      if (value > cfg.maxRefundWei) return no(`refund above ${cfg.maxRefundWei}`);
      const capped = dailyCap(value);
      if (capped) return capped;
      return { ok: true, kind: 'refund', spendWei: value, summary: `refundGas ${decoded.args[0]} ${value} wei` };
    }
    default:
      return no(`function ${decoded.functionName} is not allowed`);
  }
}

/** Record a signature that was produced. */
export function applySigned(st: PolicyState, v: Extract<Verdict, { ok: true }>, now = Date.now()): PolicyState {
  const day = utcDay(now);
  return {
    day,
    spentWei: (st.day === day ? st.spentWei : 0n) + v.spendWei,
    recent: [...st.recent.filter((t) => now - t < 60_000), now],
  };
}
