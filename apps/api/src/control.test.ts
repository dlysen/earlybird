import { commandResultKey, COMMANDS_CHANNEL, EngineCommand } from '@lh/shared';
import Fastify from 'fastify';
import type { Redis } from 'ioredis';
import { describe, expect, it } from 'vitest';
import { registerControl, tokenMatches } from './control';

const TOKEN = 'a'.repeat(32);

/** In-memory Redis with a fake engine that answers sell commands. */
function fakeRedis(opts: { engine?: boolean } = {}) {
  const kv = new Map<string, string>();
  const published: EngineCommand[] = [];
  const r = {
    get: async (k: string) => kv.get(k) ?? null,
    set: async (k: string, v: string, ..._ttl: unknown[]) => (kv.set(k, v), 'OK'),
    del: async (...ks: string[]) => ks.reduce((n, k) => n + Number(kv.delete(k)), 0),
    publish: async (ch: string, msg: string) => {
      if (ch !== COMMANDS_CHANNEL || !opts.engine) return 0;
      const c = EngineCommand.parse(JSON.parse(msg));
      published.push(c);
      const ok = 'positionId' in c && c.positionId === 'pos-1';
      kv.set(commandResultKey(c.id), JSON.stringify({ id: c.id, ok, message: ok ? 'queued' : 'no open position with that id', at: Date.now() }));
      return 1;
    },
  };
  return { redis: r as unknown as Redis, kv, published };
}

async function app(token: string | undefined, engine = true) {
  const f = fakeRedis({ engine });
  const a = Fastify();
  registerControl(a, { db: undefined, redis: f.redis, token });
  await a.ready();
  return { a, ...f };
}
const auth = { authorization: `Bearer ${TOKEN}` };

describe('control routes', () => {
  it('compares tokens exactly', () => {
    expect(tokenMatches(TOKEN, `Bearer ${TOKEN}`)).toBe(true);
    expect(tokenMatches(TOKEN, `Bearer ${TOKEN}x`)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN, undefined)).toBe(false);
  });

  it('is disabled without a (long enough) API_TOKEN', async () => {
    for (const t of [undefined, 'short']) {
      const { a, kv } = await app(t);
      const r = await a.inject({ method: 'POST', url: '/control/kill', headers: auth });
      expect(r.statusCode).toBe(503);
      expect(kv.size).toBe(0);
      expect((await a.inject({ url: '/control' })).json()).toMatchObject({ kill: false, controlEnabled: false, live: { armed: false } });
    }
  });

  it('rejects a missing or wrong token', async () => {
    const { a, kv } = await app(TOKEN);
    expect((await a.inject({ method: 'POST', url: '/control/kill' })).statusCode).toBe(401);
    expect((await a.inject({ method: 'POST', url: '/control/kill', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
    expect(kv.size).toBe(0);
  });

  it('kills and resumes', async () => {
    const { a, kv } = await app(TOKEN);
    expect((await a.inject({ method: 'POST', url: '/control/kill', headers: auth })).json()).toEqual({ kill: true });
    expect(kv.get('lh:kill')).toBe('1');
    expect((await a.inject({ url: '/control' })).json()).toMatchObject({ kill: true, controlEnabled: true });
    await a.inject({ method: 'POST', url: '/control/resume', headers: auth });
    expect(kv.has('lh:kill')).toBe(false);
  });

  it('sends a manual sell to the engine and returns its answer', async () => {
    const { a, published } = await app(TOKEN);
    const ok = await a.inject({ method: 'POST', url: '/positions/pos-1/sell', headers: auth, payload: { pct: 25 } });
    expect(ok.statusCode).toBe(202);
    expect(published[0]).toMatchObject({ cmd: 'sell', positionId: 'pos-1', pct: 25, emergency: false });
    const missing = await a.inject({ method: 'POST', url: '/positions/other/emergency', headers: auth });
    expect(missing.statusCode).toBe(409);
    expect(published[1]).toMatchObject({ positionId: 'other', pct: 100, emergency: true });
    expect((await a.inject({ method: 'POST', url: '/positions/pos-1/sell', headers: auth, payload: { pct: 0 } })).statusCode).toBe(400);
  });

  it('says so when the engine is not listening', async () => {
    const { a } = await app(TOKEN, false);
    const r = await a.inject({ method: 'POST', url: '/positions/pos-1/sell', headers: auth, payload: { pct: 50 } });
    expect(r.statusCode).toBe(409);
    expect(r.json().message).toMatch(/not listening/);
  });

  describe('LIVE 2-step arm', () => {
    const health = (mode: string, ready: boolean) => JSON.stringify({ mode, live: { configured: true, ready, reason: ready ? null : 'signer unreachable' } });

    it('refuses to start when the engine is not MODE=LIVE and ready', async () => {
      const { a, kv } = await app(TOKEN);
      expect((await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).json().error).toMatch(/engine is down/);
      kv.set('lh:health', health('PAPER', false));
      expect((await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).json().error).toMatch(/MODE=PAPER/);
      kv.set('lh:health', health('LIVE', false));
      expect((await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).json().error).toMatch(/not ready: signer unreachable/);
      expect(kv.has('lh:live')).toBe(false);
    });

    it('arms only with the right code and phrase, one try per code', async () => {
      const { a, kv } = await app(TOKEN);
      kv.set('lh:health', health('LIVE', true));
      const r1 = (await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).json();
      expect(r1.code).toMatch(/^[A-Z2-9]{6}$/);
      const wrong = await a.inject({ method: 'POST', url: '/control/live/confirm', headers: auth, payload: { code: 'AAAAAA', phrase: 'GO LIVE' } });
      expect(wrong.statusCode).toBe(403);
      // the code is burned now
      const late = await a.inject({ method: 'POST', url: '/control/live/confirm', headers: auth, payload: { code: r1.code, phrase: 'GO LIVE' } });
      expect(late.statusCode).toBe(409);
      expect(kv.has('lh:live')).toBe(false);

      const r2 = (await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).json();
      const badPhrase = await a.inject({ method: 'POST', url: '/control/live/confirm', headers: auth, payload: { code: r2.code, phrase: 'go live' } });
      expect(badPhrase.statusCode).toBe(403);

      const r3 = (await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).json();
      const ok = await a.inject({ method: 'POST', url: '/control/live/confirm', headers: auth, payload: { code: r3.code.toLowerCase(), phrase: 'GO LIVE' } });
      expect(ok.statusCode).toBe(200);
      expect(JSON.parse(kv.get('lh:live')!)).toMatchObject({ armed: true });
      expect((await a.inject({ url: '/control' })).json().live.armed).toBe(true);
      expect((await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).json().error).toBe('sniper is already armed');

      await a.inject({ method: 'POST', url: '/control/live/disarm', headers: auth });
      expect(kv.has('lh:live')).toBe(false);
    });

    it('arms and disarms each book on its own (sniper = live feed, scout)', async () => {
      const { a, kv } = await app(TOKEN);
      kv.set('lh:health', health('LIVE', true));
      const r = (await a.inject({ method: 'POST', url: '/control/live/request', headers: auth, payload: { book: 'scout' } })).json();
      // a scout code does not arm the sniper, and vice versa
      expect((await a.inject({ method: 'POST', url: '/control/live/confirm', headers: auth, payload: { code: r.code, phrase: 'GO LIVE' } })).statusCode).toBe(409);
      const r2 = (await a.inject({ method: 'POST', url: '/control/live/request', headers: auth, payload: { book: 'scout' } })).json();
      const ok = await a.inject({ method: 'POST', url: '/control/live/confirm', headers: auth, payload: { book: 'scout', code: r2.code, phrase: 'GO LIVE' } });
      expect(ok.json()).toMatchObject({ book: 'scout', armed: true });
      expect(kv.has('lh:live:scout')).toBe(true);
      expect(kv.has('lh:live')).toBe(false);
      const c = (await a.inject({ url: '/control' })).json();
      expect(c.books.scout.armed).toBe(true);
      expect(c.books.sniper.armed).toBe(false);
      expect(c.live.armed).toBe(false); // `live` stays the sniper book
      // disarming the sniper leaves Scout armed
      await a.inject({ method: 'POST', url: '/control/live/disarm', headers: auth });
      expect(kv.has('lh:live:scout')).toBe(true);
      await a.inject({ method: 'POST', url: '/control/live/disarm', headers: auth, payload: { book: 'scout' } });
      expect(kv.has('lh:live:scout')).toBe(false);
      expect((await a.inject({ method: 'POST', url: '/control/live/disarm', headers: auth, payload: { book: 'nope' } })).statusCode).toBe(400);
    });

    it('MODE=PAPER: no book can be armed', async () => {
      const { a, kv } = await app(TOKEN);
      kv.set('lh:health', health('PAPER', true));
      for (const book of ['sniper', 'scout'])
        expect((await a.inject({ method: 'POST', url: '/control/live/request', headers: auth, payload: { book } })).json().error).toMatch(/MODE=PAPER/);
    });

    it('demo mode disarms every book and blocks arming until it is off', async () => {
      const { a, kv } = await app(TOKEN);
      kv.set('lh:health', health('LIVE', true));
      const code = (await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).json().code;
      const arm = JSON.stringify({ armed: true, by: 'x', at: 1 });
      kv.set('lh:live:scout', arm);
      const on = await a.inject({ method: 'POST', url: '/control/demo', headers: auth, payload: { on: true } });
      expect(on.json()).toMatchObject({ demo: { lane: 'shadow-lp-fast' }, disarmed: ['scout'] });
      expect(kv.has('lh:live:scout')).toBe(false);
      expect((await a.inject({ url: '/control' })).json().demo.lane).toBe('shadow-lp-fast');
      // the code issued before demo is dead, and no new one is given
      expect((await a.inject({ method: 'POST', url: '/control/live/confirm', headers: auth, payload: { code, phrase: 'GO LIVE' } })).statusCode).toBe(409);
      expect((await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).json().error).toMatch(/demo mode is on/);
      // off = PAPER: nothing is armed again by itself
      await a.inject({ method: 'POST', url: '/control/demo', headers: auth, payload: { on: false } });
      expect((await a.inject({ url: '/control' })).json()).toMatchObject({ demo: null, live: { armed: false }, books: { scout: { armed: false } } });
      expect((await a.inject({ method: 'POST', url: '/control/live/request', headers: auth })).statusCode).toBe(200);
    });

    it('demo mode needs the token and a known lane', async () => {
      const { a, kv } = await app(TOKEN);
      expect((await a.inject({ method: 'POST', url: '/control/demo', payload: { on: true } })).statusCode).toBe(401);
      expect((await a.inject({ method: 'POST', url: '/control/demo', headers: auth, payload: { on: true, lane: 'shadow-flagged' } })).statusCode).toBe(400);
      expect(kv.has('lh:demo')).toBe(false);
    });

    it('needs the token for every LIVE route', async () => {
      const { a } = await app(TOKEN);
      for (const u of ['/control/live/request', '/control/live/confirm', '/control/live/disarm']) expect((await a.inject({ method: 'POST', url: u })).statusCode).toBe(401);
    });
  });
});
