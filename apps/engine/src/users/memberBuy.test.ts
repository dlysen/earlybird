import { describe, expect, it } from 'vitest';
import { privateKeyToAccount } from 'viem/accounts';
import { MEMBER_BUY_TYPES, memberBuyDomain } from '@lh/chain';
import { NonceBook, verifyMemberBuy } from './memberBuy';

// throwaway test keys (hardhat/anvil defaults; never funded on mainnet)
const alice = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const bob = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const EX = '0xc7f4a8AD6A56E5A3C6549bCD65E55c17C780Fd19' as const;
const TOKEN = '0xc4807907aaea6f6e3c3d9148ac305dd8f7847777';
const NOW = 1_800_000_000;

async function sign(acct = alice, over: Partial<{ chainId: number; executor: `0x${string}`; deadline: number; nonce: string; user: string }> = {}) {
  const deadline = over.deadline ?? NOW + 60;
  const nonce = over.nonce ?? '42';
  const user = over.user ?? acct.address;
  const signature = await acct.signTypedData({
    domain: memberBuyDomain(over.chainId ?? 56, over.executor ?? EX),
    types: MEMBER_BUY_TYPES,
    primaryType: 'MemberBuy',
    message: { user: user as `0x${string}`, token: TOKEN as `0x${string}`, nonce: BigInt(nonce), deadline: BigInt(deadline) },
  });
  return { user, token: TOKEN, nonce, deadline, signature };
}
const ctx = () => ({ chainId: 56, executor: EX as `0x${string}`, nonces: new NonceBook(), nowSec: NOW });

describe('verifyMemberBuy', () => {
  it('accepts the member’s own signature once', async () => {
    const c = ctx();
    const r = await sign();
    expect(await verifyMemberBuy(r, c)).toMatchObject({ ok: true, user: alice.address });
    expect(await verifyMemberBuy(r, c)).toEqual({ ok: false, message: 'this request was already used' });
  });

  it('refuses a request signed by someone else for this wallet', async () => {
    const r = await sign(bob, { user: alice.address });
    expect(await verifyMemberBuy(r, ctx())).toEqual({ ok: false, message: 'signature is not from this wallet' });
  });

  it('refuses a signature for another chain or another executor', async () => {
    expect((await verifyMemberBuy(await sign(alice, { chainId: 31337 }), ctx())).ok).toBe(false);
    expect((await verifyMemberBuy(await sign(alice, { executor: '0x1111111111111111111111111111111111111111' }), ctx())).ok).toBe(false);
  });

  it('refuses expired and far-future requests', async () => {
    expect(await verifyMemberBuy(await sign(alice, { deadline: NOW - 1 }), ctx())).toEqual({ ok: false, message: 'request expired: sign again' });
    expect(await verifyMemberBuy(await sign(alice, { deadline: NOW + 3600 }), ctx())).toEqual({ ok: false, message: 'deadline too far ahead' });
  });

  it('refuses a tampered token', async () => {
    const r = await sign();
    expect((await verifyMemberBuy({ ...r, token: '0x2222222222222222222222222222222222222222' }, ctx())).ok).toBe(false);
  });
});
