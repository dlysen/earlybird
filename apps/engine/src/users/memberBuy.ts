// Checks a member's signed buy request (EIP-712, @lh/chain memberBuy.ts) before the bot spends anything.
import { MEMBER_BUY_TTL_SEC, MEMBER_BUY_TYPES, memberBuyDomain } from '@lh/chain';
import { getAddress, isAddress, recoverTypedDataAddress, type Address, type Hex } from 'viem';

export type MemberBuyRequest = { user: string; token: string; nonce: string; deadline: number; signature: string };

/** Single-use nonces per member, kept until their request could no longer be valid anyway. */
export class NonceBook {
  private used = new Map<string, number>();
  take(user: Address, nonce: string, nowMs = Date.now()): boolean {
    for (const [k, exp] of this.used) if (exp < nowMs) this.used.delete(k);
    const k = `${user}:${nonce}`;
    if (this.used.has(k)) return false;
    this.used.set(k, nowMs + 15 * 60_000);
    return true;
  }
}

export async function verifyMemberBuy(
  r: MemberBuyRequest,
  ctx: { chainId: number; executor: Address; nonces: NonceBook; nowSec?: number },
): Promise<{ ok: true; user: Address; token: Address } | { ok: false; message: string }> {
  const now = ctx.nowSec ?? Math.floor(Date.now() / 1000);
  if (!isAddress(r.user) || !isAddress(r.token)) return { ok: false, message: 'bad address' };
  if (!Number.isInteger(r.deadline) || r.deadline < now) return { ok: false, message: 'request expired: sign again' };
  if (r.deadline > now + MEMBER_BUY_TTL_SEC + 30) return { ok: false, message: 'deadline too far ahead' };
  if (!/^[0-9]{1,30}$/.test(r.nonce)) return { ok: false, message: 'bad nonce' };
  const user = getAddress(r.user);
  const token = getAddress(r.token);
  let signer: Address;
  try {
    signer = await recoverTypedDataAddress({
      domain: memberBuyDomain(ctx.chainId, ctx.executor),
      types: MEMBER_BUY_TYPES,
      primaryType: 'MemberBuy',
      message: { user, token, nonce: BigInt(r.nonce), deadline: BigInt(r.deadline) },
      signature: r.signature as Hex,
    });
  } catch {
    return { ok: false, message: 'bad signature' };
  }
  if (signer !== user) return { ok: false, message: 'signature is not from this wallet' };
  if (!ctx.nonces.take(user, r.nonce)) return { ok: false, message: 'this request was already used' };
  return { ok: true, user, token };
}
