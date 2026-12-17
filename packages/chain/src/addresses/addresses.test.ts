import { getAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { BSC, addressBook, requireAddress } from './index';

function leaves(o: unknown, path = ''): [string, unknown][] {
  if (o && typeof o === 'object') return Object.entries(o).flatMap(([k, v]) => leaves(v, path ? `${path}.${k}` : k));
  return [[path, o]];
}

describe('BSC address book', () => {
  it('stores every set address in EIP-55 checksum form', () => {
    for (const [name, v] of leaves(BSC)) {
      if (typeof v !== 'string') continue;
      expect(getAddress(v), name).toBe(v);
    }
  });

  it('resolves by chain id and rejects unknown chains', () => {
    expect(addressBook(56)).toBe(BSC);
    expect(() => addressBook(1)).toThrow(/No address book/);
  });

  it('fails closed on unsourced addresses', () => {
    expect(() => requireAddress(BSC.USD1, 'USD1')).toThrow(/not verified/);
  });
});
