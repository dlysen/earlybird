import { describe, expect, it } from 'vitest';
import { readableRevert } from './Builders';

const T = '0xbfe266d0f6f25285c8631de4ee2ed8e50d8961c5';

describe('readableRevert', () => {
  it('names known custom errors and keeps the rest', () => {
    expect(readableRevert(`0x39f1c8d9000000000000000000000000${T.slice(2)}`, T)).toBe('TransferFailed(token): the token blocked our executor sending it to the pool');
    expect(readableRevert(`0xb958f4d0${(1234n).toString(16).padStart(64, '0')}`, T)).toMatch(/^MinOut\(1234\)/);
    expect(readableRevert('0xdeadbeef00', T)).toBe('0xdeadbeef00');
    expect(readableRevert('execution reverted: Pancake: K', T)).toBe('execution reverted: Pancake: K');
  });
});
