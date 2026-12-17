import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { Hex } from 'viem';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { requestBody, sendRawTo, Submitter, type Builder } from './submit';
import { encodeErrorResult } from 'viem';
import { EB_EXECUTOR_ABI } from '@lh/chain';
import { explainRevert } from './live';

const RAW = '0xf86b01deadbeef' as Hex;
const HASH = ('0x' + 'ab'.repeat(32)) as Hex;

describe('requestBody', () => {
  it('builds each documented request shape', () => {
    expect(JSON.parse(requestBody({ name: 'n', url: 'x' }, RAW))).toEqual({ jsonrpc: '2.0', id: 1, method: 'eth_sendRawTransaction', params: [RAW] });
    expect(JSON.parse(requestBody({ name: 'br', url: 'x', method: 'eth_sendPrivateTransaction' }, RAW)).params).toEqual([RAW]);
    expect(JSON.parse(requestBody({ name: 'bx', url: 'x', method: 'bsc_private_tx', mevBuilders: ['all'] }, RAW))).toEqual({
      jsonrpc: '2.0',
      id: 1,
      method: 'bsc_private_tx',
      params: { transaction: 'f86b01deadbeef', mev_builders: ['all'] },
    });
    expect(JSON.parse(requestBody({ name: 'bx', url: 'x', method: 'bsc_private_tx' }, RAW)).params).toEqual({ transaction: 'f86b01deadbeef' });
  });
});

describe('sendRawTo', () => {
  let server: Server;
  let url = '';
  let reply: unknown = {};
  let lastAuth: string | undefined;
  beforeAll(async () => {
    server = createServer((req, res) => {
      lastAuth = req.headers.authorization;
      req.resume().on('end', () => res.setHeader('content-type', 'application/json').end(JSON.stringify(reply)));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => server.close());

  const b = (): Builder => ({ name: 'bx', url, method: 'bsc_private_tx', headers: { authorization: 'k' } });

  it('keeps hourly builder windows: sent, included (landed on-chain), latency', async () => {
    reply = { jsonrpc: '2.0', id: 1, result: HASH };
    const sub = new Submitter([b()], { getTransactionReceipt: async () => ({}) as never, getBlockNumber: async () => 1n });
    await sub.send(RAW, HASH);
    await sub.send(RAW, ('0x' + 'cd'.repeat(32)) as Hex);
    sub.landed(HASH);
    sub.landed(HASH); // counted once
    const [w] = sub.windows();
    expect(w).toMatchObject({ builder: 'bx', sent: 2, included: 1 });
    expect(w!.p50).not.toBeNull();
    expect(w!.windowStart.getTime() % 3_600_000).toBe(0);
    // next hour: the finished window is handed over once, then a fresh one starts
    const later = Date.now() + 3_600_000;
    expect(sub.windows(later)).toMatchObject([{ sent: 2, included: 1 }]); // the finished hour, final numbers
    expect(sub.windows(later)).toEqual([]); // handed over once; nothing sent in the new hour yet
  });

  it('accepts a hash without 0x (bloXroute) and sends the auth header', async () => {
    reply = { jsonrpc: '2.0', id: 1, result: 'ab'.repeat(32) };
    expect(await sendRawTo(b(), RAW, 2000, HASH)).toMatchObject({ ok: true });
    expect(lastAuth).toBe('k');
  });

  it('flags a different returned hash', async () => {
    reply = { jsonrpc: '2.0', id: 1, result: '0x' + 'cd'.repeat(32) };
    expect(await sendRawTo(b(), RAW, 2000, HASH)).toMatchObject({ ok: false, error: /different tx hash/ });
  });

  it('counts "already known" as accepted and reports other errors', async () => {
    reply = { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'already known' } };
    expect((await sendRawTo(b(), RAW)).ok).toBe(true);
    reply = { jsonrpc: '2.0', id: 1, error: { code: -32000, message: 'nonce too low: next nonce 57, tx nonce 56' } };
    expect(await sendRawTo(b(), RAW)).toMatchObject({ ok: false, error: /nonce too low/ });
  });
});

describe('explainRevert', () => {
  it('names the executor custom error', () => {
    const data = encodeErrorResult({ abi: EB_EXECUTOR_ABI, errorName: 'Expired' });
    expect(explainRevert({ shortMessage: 'reverted', cause: { data } })).toBe('Expired()');
  });
  it("falls back to the token's own message", () => {
    expect(explainRevert({ shortMessage: 'reverted', cause: { reason: 'TransferHelper: TRANSFER_FROM_FAILED' } })).toBe('TransferHelper: TRANSFER_FROM_FAILED');
    expect(explainRevert(new Error('Execution reverted with reason: You need to repurchase.\nmore'))).toBe('You need to repurchase.');
  });
});
