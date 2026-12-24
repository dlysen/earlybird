// Member buys: a member asks the bot to buy a Scout token for them (their on-chain risk share, LIVE,
// managed by the bot's exits). The request is EIP-712 typed data signed in the member's wallet; the
// ENGINE recovers and checks the signature before spending anything (apps/engine/src/users/memberBuy.ts).
// Here: shape, a single-use nonce and a per-wallet rate limit, then the engine command.
import { schema, type Db } from '@lh/db';
import { sendCommand } from '@lh/shared';
import type { FastifyInstance } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';

const hex40 = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
const Body = z.object({
  user: hex40,
  token: hex40,
  nonce: z.string().regex(/^[0-9]{1,30}$/),
  deadline: z.number().int().positive(),
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
});
/** one member buy request per wallet per this many seconds (the contract also spaces buys 30 s) */
export const MEMBER_BUY_GAP_SEC = 20;

export function registerMembers(app: FastifyInstance, deps: { db: Db | undefined; redis: Redis | undefined }): void {
  app.post('/users/buy', async (req, reply) => {
    if (!deps.redis) return reply.code(503).send({ ok: false, message: 'redis not configured' });
    const b = Body.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ ok: false, message: 'user, token, nonce, deadline and signature are required' });
    const user = b.data.user.toLowerCase();
    const now = Math.floor(Date.now() / 1000);
    if (b.data.deadline < now) return reply.code(400).send({ ok: false, message: 'request expired: sign again' });
    // single use (the engine checks again); kept past any possible deadline
    const fresh = await deps.redis.set(`eb:mbuy:nonce:${user}:${b.data.nonce}`, '1', 'EX', 900, 'NX');
    if (!fresh) return reply.code(409).send({ ok: false, message: 'this request was already used' });
    const gap = await deps.redis.set(`eb:mbuy:gap:${user}`, '1', 'EX', MEMBER_BUY_GAP_SEC, 'NX');
    if (!gap) return reply.code(429).send({ ok: false, message: `one buy request per ${MEMBER_BUY_GAP_SEC} s` });
    const by = `member:${user.slice(0, 12)}@${String(req.headers['x-real-ip'] ?? req.ip).slice(0, 40)}`;
    const r = await sendCommand(deps.redis, { cmd: 'user-buy', ...b.data, by }, { timeoutMs: 90_000 });
    deps.db
      ?.insert(schema.configAudit)
      .values({ key: 'member.buy', oldValue: null as never, newValue: { user, token: b.data.token.toLowerCase(), ok: r.ok, message: r.message } as never, changedBy: by.slice(0, 80), changedAt: new Date() })
      .catch((e: Error) => console.warn(`[api] audit write failed: ${e.message}`));
    return reply.code(r.ok ? 202 : 409).send(r);
  });
}
