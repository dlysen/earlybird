import { encodeFunctionData, zeroAddress } from 'viem';
import { describe, expect, it } from 'vitest';
import { EB_EXECUTOR_ABI, EB_SELECTORS } from './earlyBird';

// from chain/out/EarlyBirdExecutor.sol/EarlyBirdExecutor.json methodIdentifiers
const COMPILED = { buyFor: '0xef22eac3', sellLot: '0xff771092', refundGas: '0x9574ee25' };

describe('EarlyBirdExecutor ABI', () => {
  it('matches the compiled selectors', () => {
    expect(EB_SELECTORS).toEqual(COMPILED);
  });
  it('encodes buyFor with the pinned selector', () => {
    const pool = { route: 0, pool: zeroAddress, fee: 0, hooks: zeroAddress, parameters: `0x${'00'.repeat(32)}` as const };
    const data = encodeFunctionData({
      abi: EB_EXECUTOR_ABI,
      functionName: 'buyFor',
      args: [
        { pool, token: zeroAddress, quote: zeroAddress, minTokensPerUsdt: 1n, testSellBps: 100, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 1500, deadlineBlock: 1n, builder: zeroAddress, tip: 0n },
        [zeroAddress],
      ],
    });
    expect(data.slice(0, 10)).toBe(COMPILED.buyFor);
  });
  it('encodes the user-side calls', () => {
    expect(encodeFunctionData({ abi: EB_EXECUTOR_ABI, functionName: 'configure', args: [100, 0] }).slice(0, 10)).toBe('0x56e25c74');
    expect(encodeFunctionData({ abi: EB_EXECUTOR_ABI, functionName: 'exitMine', args: [1n, 0n, 0n] }).slice(0, 10)).toBe('0xb00420d5');
  });
});
