import { EB_EXECUTOR_ABI, ROUTE } from '@lh/chain';
import { mkdtempSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { encodeFunctionData, parseEther, parseTransaction, recoverTransactionAddress, zeroAddress, type Address } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { SignerServer } from './server';

const EXEC = '0x1111111111111111111111111111111111111111' as Address;
const COLD = '0x2222222222222222222222222222222222222222' as Address;
const account = privateKeyToAccount(generatePrivateKey());
const dir = mkdtempSync(join(tmpdir(), 'lh-signer-'));
const sock = join(dir, 's.sock');
const state = join(dir, 'state.json');
const logs: string[] = [];

const server = new SignerServer(
  account,
  {
    chainId: 31337,
    executor: EXEC,
    coldWallet: COLD,
    maxDailyValueWei: parseEther('1'),
    maxTipWei: parseEther('0.01'),
    maxRefundWei: parseEther('0.01'),
    maxUsersPerLot: 20,
    maxGas: 8_000_000n,
    maxGasPriceWei: 5_000_000_000n,
    maxBuyTaxBps: 1000,
    maxSellTaxBps: 1000,
    maxRoundTripBps: 2000,
    maxSignsPerMinute: 10,
  },
  { socketPath: sock, statePath: state, log: (m) => logs.push(m) },
);

const pool = { route: ROUTE.V2, pool: '0x4444444444444444444444444444444444444444' as Address, fee: 0, hooks: zeroAddress, parameters: `0x${'00'.repeat(32)}` as const };
const buy = encodeFunctionData({
  abi: EB_EXECUTOR_ABI,
  functionName: 'buyFor',
  args: [
    { pool, token: '0x3333333333333333333333333333333333333333', quote: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', minTokensPerUsdt: 1n, testSellBps: 500, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 1500, deadlineBlock: 10n, builder: '0x2222222222222222222222222222222222222222', tip: parseEther('0.005') },
    ['0x00000000000000000000000000000000000000a1', '0x00000000000000000000000000000000000000b2'],
  ],
});

/** Send lines over the real socket, collect one answer per line. */
function call(lines: string[]): Promise<Record<string, unknown>[]> {
  return new Promise((resolve, reject) => {
    const c = connect(sock);
    const out: Record<string, unknown>[] = [];
    let buf = '';
    c.setEncoding('utf8');
    c.on('data', (d: string) => {
      buf += d;
      let i: number;
      while ((i = buf.indexOf('\n')) >= 0) {
        out.push(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
        buf = buf.slice(i + 1);
      }
      if (out.length === lines.length) (c.end(), resolve(out));
    });
    c.on('error', reject);
    c.write(lines.map((l) => `${l}\n`).join(''));
  });
}

beforeAll(() => server.listen());
afterAll(() => server.close());

describe('signer socket', () => {
  it('answers address and status without secrets', async () => {
    const [a, s] = await call([JSON.stringify({ id: 1, method: 'address' }), JSON.stringify({ id: 2, method: 'status' })]);
    expect(a).toEqual({ id: 1, ok: true, result: account.address });
    expect(JSON.stringify(s)).not.toMatch(/private|key|password/i);
  });

  it('signs an allowed buyFor (recoverable to the hot wallet) and persists the tip spend', async () => {
    const tx = { type: 'legacy', chainId: 31337, nonce: 7, to: EXEC, data: buy, value: parseEther('0.005').toString(), gas: '400000', gasPrice: '1000000000' };
    const [r] = await call([JSON.stringify({ id: 3, method: 'sign', tx })]);
    expect(r).toMatchObject({ id: 3, ok: true });
    const raw = (r!.result as { raw: `0x${string}` }).raw;
    expect(await recoverTransactionAddress({ serializedTransaction: raw as never })).toBe(account.address);
    expect(parseTransaction(raw)).toMatchObject({ to: EXEC, nonce: 7, value: parseEther('0.005') });
    expect(JSON.parse(readFileSync(state, 'utf8')).spentWei).toBe(parseEther('0.005').toString());
  });

  it('refuses a disallowed tx, junk and unknown fields', async () => {
    const bad = { type: 'legacy', chainId: 31337, nonce: 8, to: '0x5555555555555555555555555555555555555555', data: '0x', value: '1', gas: '21000', gasPrice: '1' };
    const res = await call([
      JSON.stringify({ id: 4, method: 'sign', tx: bad }),
      'not json',
      JSON.stringify({ id: 5, method: 'sign', tx: { ...bad, to: EXEC, authorizationList: [] } }),
      JSON.stringify({ id: 6, method: 'signMessage' }),
    ]);
    // answers come back in completion order; callers match them by id (junk lines answer id 0)
    const by = (id: number) => res.filter((r) => r.id === id);
    expect(by(4)[0]).toMatchObject({ ok: false, error: expect.stringMatching(/not the executor/) });
    expect(by(5)[0]).toMatchObject({ ok: false, error: 'malformed tx' });
    expect(by(0).map((r) => r.error).sort()).toEqual(['bad request', 'invalid json']);
    expect(logs.some((l) => l.includes('REFUSED'))).toBe(true);
  });
});
