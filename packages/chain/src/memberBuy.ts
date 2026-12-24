// A member's request for the bot to buy a token for them (their on-chain risk share, through buyFor).
// Signed in the member's wallet as EIP-712 typed data: free, no transaction. The engine recovers the
// signer and only buys for that address; the API keeps each nonce single-use. Bound to one chain and one
// executor by the domain, so a signature can't be replayed against another deployment.
import type { Address } from 'viem';

export const MEMBER_BUY_TYPES = {
  MemberBuy: [
    { name: 'user', type: 'address' },
    { name: 'token', type: 'address' },
    { name: 'nonce', type: 'uint256' },
    { name: 'deadline', type: 'uint256' },
  ],
} as const;

export const memberBuyDomain = (chainId: number, executor: Address) => ({ name: 'EarlyBird', version: '1', chainId, verifyingContract: executor }) as const;

/** How long a signed request stays valid (seconds). */
export const MEMBER_BUY_TTL_SEC = 120;
