/**
 * Control routes (spec §7.9). Every write needs `Authorization: Bearer <API_TOKEN>`; without
 * API_TOKEN set they answer 503, so nothing can change engine state by accident.
 *
 * - GET  /control                    kill switch state + whether control is enabled (no auth)
 * - POST /control/check              verify the token (changes nothing)
 * - POST /control/kill               SET lh:kill 1: stop new entries (exits keep running)
 * - POST /control/resume             DEL lh:kill
 * - POST /positions/:id/sell {pct}   sell 1–100 % of an open real paper position (re-simulated first)
 * - POST /positions/:id/emergency    sell everything on the next block
 * - POST /control/live/request       LIVE step 1 {book?}: one-time code (engine must be MODE=LIVE and ready)
 * - POST /control/live/confirm       LIVE step 2: {book?, code, phrase: "GO LIVE"} → that book armed
 * - POST /control/live/disarm        {book?}: that book back to PAPER (always allowed)
 * - POST /control/demo {on, lane?}   demo mode: a shadow lane shown as the book; ON disarms every LIVE book
 *
 * `book` = 'sniper' (the live feed's real book, the default) or 'scout' (Scout buys); each has its own
 * arm, code and audit. MODE=PAPER keeps both on paper (request is refused).
 *
 * Every accepted write lands in config_audit. No route opens a position or changes caps. MODE
 * itself is an env setting (restart); these routes only arm / disarm an engine that runs MODE=LIVE.
 */
import { createHash, randomInt, timingSafeEqual } from 'node:crypto';
import { schema, type Db } from '@lh/db';
import { DEMO_KEY, DEMO_LANES, DemoLaneSchema, LIVE_BOOKS, LIVE_CHALLENGE_TTL_SEC, LIVE_PHRASE, LiveBookSchema, liveChallengeKey, liveKey, parseArm, parseDemo, sendCommand, type DemoState, type LiveArm, type LiveBook } from '@lh/shared';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Redis } from 'ioredis';
import { z } from 'zod';

export const KILL_KEY = 'lh:kill';
/** Audit keys: the sniper keeps the original names (live.arm …), Scout gets live.scout.arm … */
const auditKey = (k: string, b: LiveBook) => (b === 'sniper' ? k : k.replace('live.', `live.${b}.`));
/** Shorter tokens are refused at boot: they could be guessed from the LAN. */
export const MIN_TOKEN_LEN = 24;

export type ControlDeps = { db: Db | undefined; redis: Redis | undefined; token: string | undefined };

const digest = (s: string) => createHash('sha256').update(s).digest();
/** Constant-time compare (hash first, so length differences don't leak either). */
export function tokenMatches(expected: string, header: string | undefined): boolean {
  const m = /^Bearer\s+(.+)$/i.exec(header ?? '');
  if (!m) return false;
  return timingSafeEqual(digest(expected), digest(m[1]!.trim()));
}

export const isOn = (v: string | null) => v !== null && v !== '' && v !== '0';

const SellBody = z.object({ pct: z.coerce.number().int().min(1).max(100) });
const ConfirmBody = z.object({ book: LiveBookSchema.default('sniper'), code: z.string().min(1).max(32), phrase: z.string().max(32) });
const BookBody = z.object({ book: LiveBookSchema.default('sniper') });
/** Hot wallet -> cold wallet sweep. No destination field: the engine always sends to the cold wallet. */
const SweepBody = z.object({
  asset: z.enum(['bnb', 'token']),
  token: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  amount: z.union([z.literal('all'), z.string().regex(/^[1-9][0-9]{0,40}$/)]),
});
/** `book` from the body (default sniper); null = not a known book. */
const bookOf = (body: unknown): LiveBook | null => {
  const b = BookBody.safeParse(body ?? {});
  return b.success ? b.data.book : null;
};
const DemoBody = z.object({ on: z.boolean(), lane: DemoLaneSchema.default(DEMO_LANES[0]) });
const offArm = { armed: false, by: null, at: null };
const CODE_ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no 0/O/1/I/L
const newCode = () => Array.from({ length: 6 }, () => CODE_ALPHABET[randomInt(CODE_ALPHABET.length)]).join('');
const HEALTH_KEY = 'lh:health';

type EngineLive = { mode?: string; live?: { ready?: boolean; reason?: string | null; configured?: boolean } };
const sameText = (a: string, b: string) => timingSafeEqual(digest(a), digest(b));

/** Auth gate, audit writer and caller id shared by every write route (control, flags, scout). */
export function controlKit(deps: ControlDeps) {
  const token = deps.token && deps.token.length >= MIN_TOKEN_LEN ? deps.token : undefined;
  if (deps.token && !token) console.warn(`[api] API_TOKEN ignored: shorter than ${MIN_TOKEN_LEN} characters (control routes disabled)`);

  const who = (req: FastifyRequest) => `dashboard@${String(req.headers['x-real-ip'] ?? req.ip).slice(0, 60)}`;

  /** Gate for every write: 503 when control is off, 401 on a bad token (after a short delay). */
  const guard = async (req: FastifyRequest, reply: FastifyReply): Promise<boolean> => {
    if (!token) {
      await reply.code(503).send({ error: 'control disabled: set API_TOKEN (24+ chars) in .env and restart the api' });
      return false;
    }
    if (!tokenMatches(token, req.headers.authorization)) {
      await new Promise((r) => setTimeout(r, 400));
      await reply.code(401).send({ error: 'bad or missing token' });
      return false;
    }
    if (!deps.redis) {
      await reply.code(503).send({ error: 'redis not configured' });
      return false;
    }
    return true;
  };

  const audit = (key: string, oldValue: unknown, newValue: unknown, by: string) => {
    deps.db
      ?.insert(schema.configAudit)
      // explicit UTC time: the column default is the server's local clock (Asia/Manila), read back as UTC
      .values({ key, oldValue: oldValue as never, newValue: newValue as never, changedBy: by, changedAt: new Date() })
      .catch((e: Error) => console.warn(`[api] audit write failed: ${e.message}`));
  };
  return { token, guard, audit, who };
}

export function registerControl(app: FastifyInstance, deps: ControlDeps): void {
  const { token, guard, audit, who } = controlKit(deps);

  app.get('/control', async () => {
    let kill: boolean | null = null;
    const arms: Record<LiveBook, LiveArm | null> = { sniper: null, scout: null };
    let demo: DemoState | null = null;
    try {
      if (deps.redis) {
        const [k, dm, ...ls] = await Promise.all([deps.redis.get(KILL_KEY), deps.redis.get(DEMO_KEY), ...LIVE_BOOKS.map((b) => deps.redis!.get(liveKey(b)))]);
        kill = isOn(k);
        demo = parseDemo(dm);
        LIVE_BOOKS.forEach((b, i) => (arms[b] = parseArm(ls[i] ?? null)));
      }
    } catch {
      kill = null;
    }
    const view = (a: LiveArm | null) => (a ? { armed: true, by: a.by, at: a.at } : offArm);
    // `live` = the sniper book (older dashboards); `books` = each book's arm
    return { kill, controlEnabled: !!token, live: view(arms.sniper), books: { sniper: view(arms.sniper), scout: view(arms.scout) }, demo };
  });

  /** Why the engine can't be armed right now (null = it can). */
  const notArmable = async (): Promise<string | null> => {
    if (parseDemo(await deps.redis!.get(DEMO_KEY))) return 'demo mode is on: turn it off first';
    const h = await deps.redis!.get(HEALTH_KEY);
    if (!h) return 'engine is down (no heartbeat)';
    let e: EngineLive;
    try {
      e = JSON.parse(h) as EngineLive;
    } catch {
      return 'engine heartbeat unreadable';
    }
    if (e.mode !== 'LIVE') return 'engine runs MODE=PAPER: set MODE=LIVE in .env and restart the engine first';
    if (!e.live?.configured) return `LIVE not configured: ${e.live?.reason ?? 'see the engine log'}`;
    if (!e.live.ready) return `LIVE not ready: ${e.live.reason ?? 'boot checks pending'}`;
    return null;
  };

  app.post('/control/live/request', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const book = bookOf(req.body);
    if (!book) return reply.code(400).send({ error: `book must be one of ${LIVE_BOOKS.join(', ')}` });
    if (parseArm(await deps.redis!.get(liveKey(book)))) return reply.code(409).send({ error: `${book} is already armed` });
    const why = await notArmable();
    if (why) return reply.code(409).send({ error: why });
    const code = newCode();
    const by = who(req);
    await deps.redis!.set(liveChallengeKey(book), JSON.stringify({ code, by, at: Date.now() }), 'EX', LIVE_CHALLENGE_TTL_SEC);
    audit(auditKey('live.request', book), null, { by }, by);
    return { code, phrase: LIVE_PHRASE, expiresInSec: LIVE_CHALLENGE_TTL_SEC };
  });

  app.post('/control/live/confirm', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const b = ConfirmBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: 'code and phrase required' });
    const book = b.data.book;
    const raw = await deps.redis!.get(liveChallengeKey(book));
    const ch = raw ? (JSON.parse(raw) as { code: string; by: string }) : null;
    const by = who(req);
    // one try per code: a wrong answer burns it
    await deps.redis!.del(liveChallengeKey(book));
    if (!ch) return reply.code(409).send({ error: 'no pending request (expired after 2 minutes, or already used): start again' });
    const codeOk = sameText(ch.code, b.data.code.trim().toUpperCase());
    const phraseOk = b.data.phrase === LIVE_PHRASE;
    if (!codeOk || !phraseOk || ch.by !== by) {
      audit(auditKey('live.arm', book), null, { ok: false, why: !codeOk ? 'code' : !phraseOk ? 'phrase' : 'requester' }, by);
      return reply.code(403).send({ error: !codeOk ? 'wrong code' : !phraseOk ? `type ${LIVE_PHRASE} exactly` : 'confirm from the same place you requested' });
    }
    const why = await notArmable();
    if (why) return reply.code(409).send({ error: why });
    const arm: LiveArm = { armed: true, by, at: Date.now() };
    await deps.redis!.set(liveKey(book), JSON.stringify(arm));
    // demo mode switched on between the check above and this write: demo wins
    if (parseDemo(await deps.redis!.get(DEMO_KEY))) {
      await deps.redis!.del(liveKey(book));
      return reply.code(409).send({ error: 'demo mode is on: turn it off first' });
    }
    audit(auditKey('live.arm', book), { armed: false }, { armed: true }, by);
    return { book, armed: true, by, at: arm.at };
  });

  app.post('/control/live/disarm', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const book = bookOf(req.body);
    if (!book) return reply.code(400).send({ error: `book must be one of ${LIVE_BOOKS.join(', ')}` });
    const before = parseArm(await deps.redis!.get(liveKey(book)));
    await deps.redis!.del(liveKey(book), liveChallengeKey(book));
    audit(auditKey('live.disarm', book), { armed: !!before }, { armed: false }, who(req));
    return { book, armed: false };
  });

  app.post('/control/demo', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const b = DemoBody.safeParse(req.body ?? {});
    if (!b.success) return reply.code(400).send({ error: `on (true/false) required; lane one of ${DEMO_LANES.join(', ')}` });
    const by = who(req);
    const before = parseDemo(await deps.redis!.get(DEMO_KEY));
    if (!b.data.on) {
      await deps.redis!.del(DEMO_KEY);
      audit('control.demo', before, null, by);
      return { demo: null, disarmed: [] };
    }
    const demo: DemoState = { lane: b.data.lane, by, at: Date.now() };
    // demo first, then the arms: a confirm racing this one is refused, or its arm is deleted here
    await deps.redis!.set(DEMO_KEY, JSON.stringify(demo));
    const disarmed: LiveBook[] = [];
    for (const book of LIVE_BOOKS) {
      const armed = !!parseArm(await deps.redis!.get(liveKey(book)));
      await deps.redis!.del(liveKey(book), liveChallengeKey(book));
      if (!armed) continue;
      disarmed.push(book);
      audit(auditKey('live.disarm', book), { armed: true }, { armed: false, why: 'demo mode' }, by);
    }
    audit('control.demo', before, demo, by);
    return { demo, disarmed };
  });

  /** Lets the dashboard test a saved token without changing anything. */
  app.post('/control/check', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    return { ok: true };
  });

  app.post('/control/kill', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const before = await deps.redis!.get(KILL_KEY);
    await deps.redis!.set(KILL_KEY, '1');
    audit('control.kill', { on: isOn(before) }, { on: true }, who(req));
    return { kill: true };
  });

  app.post('/control/resume', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const before = await deps.redis!.get(KILL_KEY);
    await deps.redis!.del(KILL_KEY);
    audit('control.kill', { on: isOn(before) }, { on: false }, who(req));
    return { kill: false };
  });

  const sell = async (req: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply, emergency: boolean) => {
    if (!(await guard(req, reply))) return;
    let pct = 100;
    if (!emergency) {
      const b = SellBody.safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: 'pct must be an integer 1–100' });
      pct = b.data.pct;
    }
    const id = req.params.id.slice(0, 64);
    const by = who(req);
    const r = await sendCommand(deps.redis!, { cmd: 'sell', positionId: id, pct, emergency, by });
    audit(emergency ? 'position.emergency' : 'position.sell', null, { positionId: id, pct, ok: r.ok, message: r.message }, by);
    return reply.code(r.ok ? 202 : 409).send(r);
  };

  app.post<{ Params: { id: string } }>('/positions/:id/sell', (req, reply) => sell(req, reply, false));
  app.post<{ Params: { id: string } }>('/positions/:id/emergency', (req, reply) => sell(req, reply, true));

  /** Admin: send BNB or a token from the hot wallet to the cold wallet (engine + signer re-check it). */
  app.post('/control/sweep', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const b = SweepBody.safeParse(req.body ?? {});
    if (!b.success || (b.data.asset === 'token' && !b.data.token)) return reply.code(400).send({ error: "asset 'bnb' | 'token' (+ token), amount = wei/units string or 'all'" });
    const by = who(req);
    const r = await sendCommand(deps.redis!, { cmd: 'sweep', ...b.data, by }, { timeoutMs: 45_000 });
    audit('wallet.sweep', null, { ...b.data, ok: r.ok, message: r.message }, by);
    return reply.code(r.ok ? 202 : 409).send(r);
  });

  /** Retry selling a TRAPPED position (the engine checks the pool, our balance and a sell sim first). */
  app.post<{ Params: { id: string } }>('/positions/:id/recover', async (req, reply) => {
    if (!(await guard(req, reply))) return;
    const id = req.params.id.slice(0, 64);
    const by = who(req);
    const r = await sendCommand(deps.redis!, { cmd: 'recover', positionId: id, pct: 100, emergency: false, by }, { timeoutMs: 20_000 });
    audit('position.recover', null, { positionId: id, ok: r.ok, message: r.message }, by);
    return reply.code(r.ok ? 202 : 409).send(r);
  });
}
