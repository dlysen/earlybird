import { commandResultKey, COMMANDS_CHANNEL, EngineCommand } from '@lh/shared';
import Fastify from 'fastify';
import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { faceKind, parseVerdict, registerScout, SCOUT_MODE_KEY } from './scout';

const TOKEN = 'b'.repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };

function fakeRedis() {
  const kv = new Map<string, string>();
  const published: EngineCommand[] = [];
  const r = {
    get: async (k: string) => kv.get(k) ?? null,
    set: async (k: string, v: string, ..._ttl: unknown[]) => (kv.set(k, v), 'OK'),
    del: async (...ks: string[]) => ks.reduce((n, k) => n + Number(kv.delete(k)), 0),
    keys: async () => [],
    publish: async (ch: string, msg: string) => {
      if (ch !== COMMANDS_CHANNEL) return 0;
      const c = EngineCommand.parse(JSON.parse(msg));
      published.push(c);
      kv.set(commandResultKey(c.id), JSON.stringify({ id: c.id, ok: true, message: 'done', at: Date.now() }));
      return 1;
    },
  };
  return { redis: r as unknown as Redis, kv, published };
}

async function app() {
  const f = fakeRedis();
  const a = Fastify();
  registerScout(a, { db: undefined, redis: f.redis, token: TOKEN });
  await a.ready();
  return { a, ...f };
}

describe('scout routes', () => {
  it('starts in manual mode and needs the token for writes', async () => {
    const { a, kv } = await app();
    expect((await a.inject({ url: '/scout/meta' })).json()).toMatchObject({ mode: 'manual' });
    expect((await a.inject({ method: 'POST', url: '/scout/mode', payload: { mode: 'auto' } })).statusCode).toBe(401);
    expect(kv.has(SCOUT_MODE_KEY)).toBe(false);
  });

  it('turns auto mode on only after the 2-step confirm; manual is immediate', async () => {
    const { a, kv } = await app();
    const r1 = (await a.inject({ method: 'POST', url: '/scout/mode', headers: auth, payload: { mode: 'auto' } })).json();
    expect(r1.code).toMatch(/^[A-Z2-9]{6}$/);
    expect(kv.has(SCOUT_MODE_KEY)).toBe(false);
    const bad = await a.inject({ method: 'POST', url: '/scout/confirm', headers: auth, payload: { code: r1.code, phrase: 'auto' } });
    expect(bad.statusCode).toBe(403);
    // burned
    expect((await a.inject({ method: 'POST', url: '/scout/confirm', headers: auth, payload: { code: r1.code, phrase: 'AUTO' } })).statusCode).toBe(409);
    const r2 = (await a.inject({ method: 'POST', url: '/scout/mode', headers: auth, payload: { mode: 'auto' } })).json();
    const ok = await a.inject({ method: 'POST', url: '/scout/confirm', headers: auth, payload: { code: r2.code, phrase: 'AUTO' } });
    expect(ok.json()).toMatchObject({ ok: true, mode: 'auto' });
    expect(kv.get(SCOUT_MODE_KEY)).toBe('auto');
    expect((await a.inject({ method: 'POST', url: '/scout/mode', headers: auth, payload: { mode: 'manual' } })).json()).toEqual({ mode: 'manual' });
    expect(kv.get(SCOUT_MODE_KEY)).toBe('manual');
  });

  it('refuses a buy of an unknown token or above the cap', async () => {
    const { a, published } = await app();
    const tok = '0x' + '1'.repeat(40);
    expect((await a.inject({ method: 'POST', url: `/scout/${tok}/buy`, headers: auth, payload: { bnb: 5 } })).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url: `/scout/${tok}/buy`, headers: auth, payload: { bnb: 1 } })).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url: `/scout/${tok}/buy`, headers: auth, payload: { bnb: 0.005 } })).statusCode).toBe(404);
    expect((await a.inject({ method: 'POST', url: '/scout/nope/buy', headers: auth, payload: { bnb: 0.005 } })).statusCode).toBe(400);
    expect(published).toHaveLength(0);
  });

  it('sends exit-mode to the engine', async () => {
    const { a, published } = await app();
    const r = await a.inject({ method: 'POST', url: '/positions/pos-9/exit-mode', headers: auth, payload: { mode: 'auto' } });
    expect(r.statusCode).toBe(200);
    expect(published[0]).toMatchObject({ cmd: 'exit-mode', positionId: 'pos-9', mode: 'auto' });
    expect((await a.inject({ method: 'POST', url: '/positions/pos-9/exit-mode', headers: auth, payload: { mode: 'x' } })).statusCode).toBe(400);
  });

  it('sell orders: validated, then sent to the engine', async () => {
    const { a, published } = await app();
    const url = '/positions/pos-3/sell-orders';
    expect((await a.inject({ method: 'POST', url, payload: { kind: 'gain', gainPct: 50, sellPct: 50 } })).statusCode).toBe(401);
    expect((await a.inject({ method: 'POST', url, headers: auth, payload: { kind: 'gain', gainPct: 0, sellPct: 50 } })).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url, headers: auth, payload: { kind: 'gain', gainPct: 50, sellPct: 101 } })).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url, headers: auth, payload: { kind: 'time', sellPct: 100 } })).statusCode).toBe(400);
    expect((await a.inject({ method: 'POST', url, headers: auth, payload: { kind: 'price', priceUsd: 0.5, sellPct: 100 } })).statusCode).toBe(400);
    expect(published).toHaveLength(0);
    const t0 = Date.now();
    expect((await a.inject({ method: 'POST', url, headers: auth, payload: { kind: 'time', afterMin: 60, sellPct: 100 } })).statusCode).toBe(200);
    expect((await a.inject({ method: 'POST', url, headers: auth, payload: { kind: 'price', priceUsd: 0.5, dir: 'below', sellPct: 25 } })).statusCode).toBe(200);
    expect((await a.inject({ method: 'DELETE', url: `${url}/ord-1`, headers: auth })).statusCode).toBe(200);
    expect(published[0]).toMatchObject({ cmd: 'sell-order', action: 'add', positionId: 'pos-3', order: { kind: 'time', sellPct: 100 } });
    const at = (published[0] as { order: { atMs: number } }).order.atMs;
    expect(at - t0).toBeGreaterThanOrEqual(3_600_000 - 1_000);
    expect(published[1]).toMatchObject({ order: { kind: 'price', priceUsd: 0.5, dir: 'below', sellPct: 25 } });
    expect(published[2]).toMatchObject({ cmd: 'sell-order', action: 'cancel', orderId: 'ord-1' });
  });

  it('Face found: auth first, then needs the database', async () => {
    const { a } = await app();
    const tok = '0x' + '1'.repeat(40);
    expect((await a.inject({ method: 'POST', url: `/scout/${tok}/face`, payload: { url: 'https://x.com/abc' } })).statusCode).toBe(401);
    expect((await a.inject({ method: 'DELETE', url: `/scout/${tok}/face` })).statusCode).toBe(401);
    expect((await a.inject({ method: 'POST', url: `/scout/${tok}/face`, headers: auth, payload: { url: 'https://x.com/abc' } })).statusCode).toBe(503);
  });

  it('faceKind accepts only plain https links and sorts them', () => {
    expect(faceKind('https://x.com/proj')).toBe('x');
    expect(faceKind('https://www.twitter.com/proj')).toBe('x');
    expect(faceKind('https://t.me/proj')).toBe('telegram');
    expect(faceKind('https://proj.io/about')).toBe('web');
    expect(faceKind('http://proj.io')).toBeNull();
    expect(faceKind('javascript:alert(1)')).toBeNull();
    expect(faceKind('https://user:pw@proj.io')).toBeNull();
    expect(faceKind('https://localhost')).toBeNull();
    expect(faceKind('not a url')).toBeNull();
  });

  it('research is off without ANTHROPIC_API_KEY', async () => {
    const saved = process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_API_KEY;
    const { a } = await app();
    const r = await a.inject({ method: 'POST', url: `/scout/0x${'2'.repeat(40)}/research`, headers: auth });
    expect(r.statusCode).toBe(503);
    if (saved !== undefined) process.env.ANTHROPIC_API_KEY = saved;
  });
});

describe('parseVerdict', () => {
  it('reads the last json block and drops non-http sources', () => {
    const t = 'notes\n```json\n{"rating":"avoid","summary":"x","report":"r","sources":[]}\n```\nmore\n```json\n{"rating":"legit","summary":"ok","report":"## Team","sources":["https://a.io","javascript:alert(1)"]}\n```';
    expect(parseVerdict(t)).toEqual({ rating: 'legit', summary: 'ok', report: '## Team', sources: ['https://a.io'] });
  });
  it('falls back to a bare object, rejects bad ratings', () => {
    expect(parseVerdict('here {"rating":"unclear","summary":"s","report":"r","sources":[]} end')?.rating).toBe('unclear');
    expect(parseVerdict('```json\n{"rating":"great","summary":"s","report":"r","sources":[]}\n```')).toBeNull();
    expect(parseVerdict('no json')).toBeNull();
  });
});
