import { describe, expect, it } from 'vitest';
import { flagReason, RedFlags, type RedFlagKind } from './redflags';

const F = (id: number, kind: RedFlagKind, value: string) => ({ id, kind, value, reason: 'r' });

describe('RedFlags', () => {
  const f = new RedFlags();
  f.set([
    F(1, 'suffix', '7777'),
    F(2, 'code', '0xAB'),
    F(3, 'launcher', '0x37dc44b63a0a31058a72ab0b5e53e20a1716395e'),
    F(4, 'wallet', '0x00000000000000000000000000000000000000f1'),
    F(5, 'token', '0x00000000000000000000000000000000000000aa'),
    F(6, 'name', ' P=NIS '),
  ]);

  it('matches a copycat series by symbol or name (new contract and wallets each time)', () => {
    const t = '0x11d1e893caf71ae355ff6901b114030bd728a72c';
    expect(f.match({ token: t, symbol: 'p=nis', name: 'Something' }).map(flagReason)).toEqual(['red-flag:name']);
    expect(f.match({ token: t, symbol: 'X', name: 'P=NIS' }).map((h) => h.on)).toEqual(['name']);
    expect(f.match({ token: t, symbol: 'P=NIS', name: 'P=NIS' })).toHaveLength(1);
    expect(f.match({ token: t, symbol: 'PNIS', name: null })).toEqual([]);
  });

  it('matches a suffix case-insensitively', () => {
    expect(f.match({ token: '0xB30E557BD72F00E34E6EEA0634186F6F6EED7777' }).map((h) => h.flag.id)).toEqual([1]);
  });

  it('matches code, launcher, token and each wallet role', () => {
    const hits = f.match({
      token: '0x00000000000000000000000000000000000000aa',
      codeHash: '0xab',
      launcher: '0x37DC44B63A0A31058A72AB0B5E53E20A1716395E',
      creator: '0x1',
      funder: '0x00000000000000000000000000000000000000F1',
    });
    expect(hits.map((h) => flagReason(h)).sort()).toEqual(['red-flag:code', 'red-flag:launcher', 'red-flag:token', 'red-flag:wallet:funder']);
  });

  it('a clean launch hits nothing', () => {
    expect(f.match({ token: '0x0000000000000000000000000000000000001234', creator: '0x2', lpAdder: '0x3' })).toEqual([]);
  });

  it('counts the creator once when it also added the LP', () => {
    const w = '0x00000000000000000000000000000000000000f1';
    expect(f.match({ token: '0x0000000000000000000000000000000000001234', creator: w, lpAdder: w })).toHaveLength(1);
  });
});
