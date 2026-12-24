import { EB_EXECUTOR_ABI, ROUTE } from '@lh/chain';
import { encodeFunctionData, parseAbi, parseEther, zeroAddress, type Address } from 'viem';
import { describe, expect, it } from 'vitest';
import { applySigned, checkTx, TxRequest, type PolicyConfig, type PolicyState } from './policy';

const EXEC = '0x1111111111111111111111111111111111111111' as Address;
const COLD = '0x2222222222222222222222222222222222222222' as Address;
const TOKEN = '0x3333333333333333333333333333333333333333' as Address;
const WBNB = '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c' as Address;
const U1 = '0x00000000000000000000000000000000000000a1' as Address;
const U2 = '0x00000000000000000000000000000000000000b2' as Address;

const cfg: PolicyConfig = {
  chainId: 56,
  executor: EXEC,
  coldWallet: COLD,
  maxDailyValueWei: parseEther('0.025'),
  maxTipWei: parseEther('0.001'),
  maxRefundWei: parseEther('0.01'),
  maxUsersPerLot: 3,
  maxGas: 8_000_000n,
  maxGasPriceWei: 5_000_000_000n,
  maxBuyTaxBps: 1000,
  maxSellTaxBps: 1000,
  maxRoundTripBps: 1500,
  maxSignsPerMinute: 3,
};
const fresh = (): PolicyState => ({ day: '2026-12-05', spentWei: 0n, recent: [] });
const NOW = Date.parse('2026-12-05T10:00:00Z');

const pool = { route: ROUTE.V2, pool: '0x4444444444444444444444444444444444444444' as Address, fee: 0, hooks: zeroAddress, parameters: `0x${'00'.repeat(32)}` as const };
type BuyOver = Partial<{ tip: bigint; testSellBps: number; maxBuyTaxBps: number; maxSellTaxBps: number; maxRoundTripBps: number; deadlineBlock: bigint; minTokensPerUsdt: bigint }>;
const buyData = (o: BuyOver = {}, users: Address[] = [U1, U2]) =>
  encodeFunctionData({
    abi: EB_EXECUTOR_ABI,
    functionName: 'buyFor',
    args: [{ pool, token: TOKEN, quote: WBNB, minTokensPerUsdt: 1n, testSellBps: 500, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 1500, deadlineBlock: 100n, builder: COLD, tip: 0n, ...o }, users],
  });
const sellData = (bps = 10_000) => encodeFunctionData({ abi: EB_EXECUTOR_ABI, functionName: 'sellLot', args: [1n, bps, 0n] });
const refundData = () => encodeFunctionData({ abi: EB_EXECUTOR_ABI, functionName: 'refundGas', args: [U1] });

const tx = (o: Partial<TxRequest> = {}): TxRequest =>
  TxRequest.parse({ type: 'legacy', chainId: 56, nonce: 0, to: EXEC, data: buyData(), value: '0', gas: '1400000', gasPrice: '100000000', ...o });

describe('signer policy (multi-user executor)', () => {
  it('allows a well-formed buyFor with no value of ours at stake', () => {
    expect(checkTx(tx(), cfg, fresh(), NOW)).toMatchObject({ ok: true, kind: 'buy', spendWei: 0n });
  });

  it('counts a tipped buy against the daily value cap', () => {
    const t = parseEther('0.001');
    const v = checkTx(tx({ data: buyData({ tip: t }), value: t.toString() }), cfg, fresh(), NOW);
    expect(v).toMatchObject({ ok: true, spendWei: t });
    expect(applySigned(fresh(), v as never, NOW).spentWei).toBe(t);
  });

  it.each([
    ['wrong chain', { chainId: 97 }, /chainId/],
    ['other destination', { to: TOKEN }, /not the executor/],
    ['value ≠ tip', { value: '1' }, /tip/],
    ['big tip', { data: buyData({ tip: parseEther('0.002') }), value: parseEther('0.002').toString() }, /tip above/],
    ['too many users', { data: buyData({}, [U1, U2, '0x00000000000000000000000000000000000000c3', '0x00000000000000000000000000000000000000d4']) }, /users 4/],
    ['no users', { data: buyData({}, []) }, /users 0/],
    ['unsorted users', { data: buyData({}, [U2, U1]) }, /ascending/],
    ['duplicate users', { data: buyData({}, [U1, U1]) }, /ascending/],
    ['test-sell off', { data: buyData({ testSellBps: 0 }) }, /test-sell/],
    ['loose sell-tax cap', { data: buyData({ maxSellTaxBps: 2500 }) }, /maxSellTaxBps/],
    ['loose round-trip cap', { data: buyData({ maxRoundTripBps: 3000 }) }, /maxRoundTripBps/],
    ['no deadline', { data: buyData({ deadlineBlock: 0n }) }, /deadline/],
    ['no price floor', { data: buyData({ minTokensPerUsdt: 0n }) }, /minTokensPerUsdt/],
    ['gas limit', { gas: '9000000' }, /gas limit/],
    ['gas price', { gasPrice: '50000000000' }, /gasPrice/],
    ['value on a sell', { data: sellData(), value: '1' }, /no value/],
    ['sell of 0 bps', { data: sellData(0) }, /bps/],
    ['empty refund', { data: refundData(), value: '0' }, /empty refund/],
    ['big refund', { data: refundData(), value: parseEther('0.02').toString() }, /refund above/],
    ['unknown selector', { data: '0xdeadbeef' }, /not allowed/],
    ['proposeRoles is not allowed', { data: encodeFunctionData({ abi: [{ type: 'function', name: 'proposeRoles', inputs: [{ type: 'address' }, { type: 'address' }], outputs: [], stateMutability: 'nonpayable' }], functionName: 'proposeRoles', args: [U1, U2] }) }, /not allowed/],
    ['a user-side call (configure) is not allowed', { data: encodeFunctionData({ abi: EB_EXECUTOR_ABI, functionName: 'configure', args: [100, 10] }) }, /not allowed/],
    ['data to cold', { to: COLD, data: '0x1234', value: '1' }, /plain transfers/],
  ] as [string, Partial<TxRequest>, RegExp][])('refuses %s', (_n, o, re) => {
    const v = checkTx(tx(o), cfg, fresh(), NOW);
    expect(v.ok).toBe(false);
    expect((v as { reason: string }).reason).toMatch(re);
  });

  it('refuses unknown tx fields (EIP-7702 authorizations, blobs)', () => {
    expect(() => TxRequest.parse({ ...tx(), authorizationList: [] })).toThrow();
    expect(() => TxRequest.parse({ ...tx(), type: 'eip7702' })).toThrow();
  });

  it('caps refunds per day and resets on a new UTC day', () => {
    let st = fresh();
    const r = tx({ data: refundData(), value: parseEther('0.01').toString() });
    for (let i = 0; i < 5; i++) {
      const v = checkTx(r, cfg, { ...st, recent: [] }, NOW);
      if (!v.ok) {
        expect(v.reason).toMatch(/daily value cap/);
        expect(st.spentWei).toBe(parseEther('0.02'));
        break;
      }
      st = applySigned(st, v, NOW);
    }
    expect(checkTx(r, cfg, { ...st, recent: [] }, NOW + 86_400_000).ok).toBe(true);
  });

  it('rate-limits signatures', () => {
    let st = fresh();
    const s = tx({ data: sellData() });
    for (let i = 0; i < 3; i++) st = applySigned(st, checkTx(s, cfg, st, NOW) as never, NOW);
    expect(checkTx(s, cfg, st, NOW)).toMatchObject({ ok: false, reason: expect.stringMatching(/rate limit/) });
    expect(checkTx(s, cfg, st, NOW + 61_000).ok).toBe(true);
  });

  it('allows sells, refunds and a sweep to cold', () => {
    expect(checkTx(tx({ data: sellData(5000) }), cfg, fresh(), NOW)).toMatchObject({ ok: true, kind: 'sell' });
    expect(checkTx(tx({ data: refundData(), value: '1000' }), cfg, fresh(), NOW)).toMatchObject({ ok: true, kind: 'refund', spendWei: 1000n });
    expect(checkTx(tx({ to: COLD, data: '0x', value: '1000' }), cfg, fresh(), NOW)).toMatchObject({ ok: true, kind: 'sweep' });
  });

  it('checks EIP-1559 fees', () => {
    const base = { type: 'eip1559' as const, gasPrice: undefined };
    expect(checkTx(tx({ ...base, maxFeePerGas: '1000000000', maxPriorityFeePerGas: '0' }), cfg, fresh(), NOW).ok).toBe(true);
    expect(checkTx(tx({ ...base, maxFeePerGas: '9000000000', maxPriorityFeePerGas: '0' }), cfg, fresh(), NOW).ok).toBe(false);
  });

  it('allows a token sweep only to the cold wallet, with no value and little gas', () => {
    const erc20 = parseAbi(['function transfer(address to, uint256 amount) returns (bool)', 'function approve(address spender, uint256 amount) returns (bool)']);
    const xfer = (to: Address, amt = 5n) => encodeFunctionData({ abi: erc20, functionName: 'transfer', args: [to, amt] });
    const t = (o: Partial<TxRequest>) => tx({ to: TOKEN, gas: '100000', ...o });
    const ok = checkTx(t({ data: xfer(COLD) }), cfg, fresh(), NOW);
    expect(ok.ok && ok.kind).toBe('sweep');
    expect(checkTx(t({ data: xfer(U1) }), cfg, fresh(), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining('not the cold wallet') });
    expect(checkTx(t({ data: xfer(COLD), value: '1' }), cfg, fresh(), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining('must not carry BNB') });
    expect(checkTx(t({ data: xfer(COLD), gas: '200000' }), cfg, fresh(), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining('gas above') });
    expect(checkTx(t({ data: xfer(COLD, 0n) }), cfg, fresh(), NOW)).toMatchObject({ ok: false, reason: expect.stringContaining('empty') });
    expect(checkTx(t({ data: `${xfer(COLD)}00` }), cfg, fresh(), NOW)).toMatchObject({ ok: false });
    expect(checkTx(t({ data: encodeFunctionData({ abi: erc20, functionName: 'approve', args: [COLD, 5n] }) }), cfg, fresh(), NOW)).toMatchObject({ ok: false });
  });
});
