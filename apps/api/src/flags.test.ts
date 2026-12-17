import Fastify from 'fastify';
import { describe, expect, it } from 'vitest';
import { catches, matchIndex, registerFlags, type L as Launch } from './flags';

const TOKEN = 'x'.repeat(32);
const auth = { authorization: `Bearer ${TOKEN}` };
const L = (o: Record<string, unknown> = {}) =>
  ({ id: 'l', token: '0xb30e557bd72f00e34e6eea0634186f6f6eed7777', symbol: 'G', detected: new Date(), lp: 'removed', forged: 0, code: '0xc0de',
     creator: '0x00000000000000000000000000000000000000c1', funder: '0x00000000000000000000000000000000000000f1', adder: null, launcher: '0x37dc', trapped: 0, roi: null, ...o }) as never;

describe('red flag routes', () => {
  it('catches by suffix, token, code, launcher and any wallet role', () => {
    expect(catches({ kind: 'suffix', value: '7777' }, L())).toBe(true);
    expect(catches({ kind: 'suffix', value: '9999' }, L())).toBe(false);
    expect(catches({ kind: 'code', value: '0xC0DE' }, L())).toBe(true);
    expect(catches({ kind: 'launcher', value: '0x37dc' }, L())).toBe(true);
    expect(catches({ kind: 'wallet', value: '0x00000000000000000000000000000000000000f1' }, L())).toBe(true);
    expect(catches({ kind: 'token', value: '0x0000000000000000000000000000000000000001' }, L())).toBe(false);
  });

  it('catches a copycat series by symbol or name, case and width insensitive', () => {
    expect(catches({ kind: 'name', value: 'p=nis' }, L({ symbol: 'P=NIS', name: 'p=nis' }))).toBe(true);
    expect(catches({ kind: 'name', value: 'grokbot trencher' }, L({ symbol: 'GrokBot', name: ' GrokBot   Trencher ' }))).toBe(true);
    expect(catches({ kind: 'name', value: 'p=nis' }, L({ symbol: 'PENIS', name: null }))).toBe(false);
  });

  it('writes need the token; bad values are refused before touching the DB', async () => {
    const a = Fastify();
    registerFlags(a, { db: {} as never, token: TOKEN });
    expect((await a.inject({ method: 'POST', url: '/flags', payload: { kind: 'suffix', value: '7777', reason: 'test' } })).statusCode).toBe(401);
    expect((await a.inject({ method: 'DELETE', url: '/flags/1', headers: { authorization: 'Bearer nope' } })).statusCode).toBe(401);
    const bad = await a.inject({ method: 'POST', url: '/flags', headers: auth, payload: { kind: 'wallet', value: '0x123', reason: 'test' } });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error).toMatch(/valid wallet/);
  });

  it('control off (no API token): writes are disabled', async () => {
    const a = Fastify();
    registerFlags(a, { db: {} as never, token: undefined });
    expect((await a.inject({ method: 'POST', url: '/flags', headers: auth, payload: { kind: 'suffix', value: '7777', reason: 'test' } })).statusCode).toBe(503);
  });
});

describe('matchIndex', () => {
  it('finds exactly what the catches() scan finds, each launch once', () => {
    const w = (n: number) => `0x${n.toString(16).padStart(40, '0')}`;
    const ls: Launch[] = Array.from({ length: 60 }, (_, i) =>
      L({
        id: `l${i}`,
        token: `${w(1000 + i).slice(0, 38)}${i % 3 ? '77' : '44'}`,
        symbol: i % 5 ? `Sym ${i % 4}` : null,
        name: i % 7 ? `  NAME ${i % 3}` : null,
        code: i % 4 ? `0xc${i % 3}` : null,
        launcher: i % 2 ? '0x37dc' : null,
        creator: w(i % 6),
        funder: w(i % 6), // same wallet in two roles must count once
        adder: i % 3 ? w(50 + (i % 2)) : null,
      }),
    );
    const flags = [
      { kind: 'suffix', value: '77' }, { kind: 'token', value: ls[5]!.token.toUpperCase() }, { kind: 'code', value: '0xC1' },
      { kind: 'launcher', value: '0x37DC' }, { kind: 'wallet', value: w(3) }, { kind: 'wallet', value: w(51) }, { kind: 'wallet', value: w(999) },
      { kind: 'name', value: 'sym 2' }, { kind: 'name', value: 'name 1' },
    ] as const;
    const of = matchIndex(ls);
    for (const f of flags) expect(of(f).map((l) => l.id).sort(), `${f.kind} ${f.value}`).toEqual(ls.filter((l) => catches(f, l)).map((l) => l.id).sort());
  });
});
