import type { AddressBook } from '@lh/chain';
import type { Config, LaunchEvent } from '@lh/shared';
import { parseAbi, type PublicClient } from 'viem';
import { InfinityBinSource, InfinityClSource } from './infinity';
import { FlapSource, FourMemeSource } from './launchpads';
import { Quotes } from './quotes';
import { Discovery, type SkipReason } from './router';
import { TradingEnabledScanner } from './tradingEnabled';
import { logId, type DiscoverySource } from './types';
import { V2Source } from './v2';
import { V3Source } from './v3';

export { Discovery, Quotes, TradingEnabledScanner };
export { subscribeLogs } from './subscribe';
export { BnbPriceFeed } from './price';

const NATIVE = '0x0000000000000000000000000000000000000000' as const;
const pairAbi = parseAbi(['function token0() view returns (address)', 'function token1() view returns (address)']);

export type DiscoveryStack = {
  discovery: Discovery;
  quotes: Quotes;
  scanner: TradingEnabledScanner;
  sources: {
    v2: V2Source;
    v3: V3Source;
    cl: InfinityClSource;
    bin: InfinityBinSource;
    fourmeme: FourMemeSource;
    flap: FlapSource;
  };
};

function need<T>(v: T | null, name: string): T {
  if (v === null) throw new Error(`address ${name} missing (docs/addresses.md)`);
  return v;
}

export function createDiscovery(
  cfg: Config,
  book: AddressBook,
  http: PublicClient,
  onLaunch: (e: LaunchEvent) => void,
  onSkip: (r: SkipReason, e: Partial<LaunchEvent> | undefined, err?: Error) => void,
  onError: (e: Error) => void,
): DiscoveryStack {
  const quotes = new Quotes([
    { address: book.WBNB, kind: 'bnb' },
    { address: NATIVE, kind: 'bnb' }, // Infinity native currency
    { address: book.USDT, kind: 'usd' },
    { address: book.USD1, kind: 'usd' },
  ]);

  const holder: { discovery?: Discovery } = {};
  const scanner = new TradingEnabledScanner(http, cfg.CHAIN_ID, (e) => holder.discovery?.accept(e), onError);
  const watch = (token: `0x${string}`, pool: `0x${string}`, quote: `0x${string}`) => {
    // Infinity pools are PoolIds, not contracts; the scanner reads balanceOf(pool), so only V2/V3 pools.
    if (pool.length === 42) scanner.watch(token, pool, quote);
  };

  const sources = {
    v2: new V2Source(book.pancakeV2.factory, quotes, watch),
    v3: new V3Source(book.pancakeV3.factory, quotes, watch),
    cl: new InfinityClSource(need(book.infinity.clPoolManager, 'infinity.clPoolManager'), quotes, watch),
    bin: new InfinityBinSource(need(book.infinity.binPoolManager, 'infinity.binPoolManager'), quotes, watch),
    fourmeme: new FourMemeSource(need(book.launchpads.fourMemeTokenManager2, 'launchpads.fourMemeTokenManager2')),
    flap: new FlapSource(need(book.launchpads.flapPortal, 'launchpads.flapPortal'), book.WBNB, {
      readPair: async (pool) => {
        const [t0, t1] = await Promise.all([
          http.readContract({ address: pool, abi: pairAbi, functionName: 'token0' }),
          http.readContract({ address: pool, abi: pairAbi, functionName: 'token1' }),
        ]);
        return [t0, t1];
      },
      emit: (e, log) =>
        holder.discovery?.accept({
          ...e,
          chainId: cfg.CHAIN_ID,
          detectedAt: process.hrtime.bigint(),
          id: logId(cfg.CHAIN_ID, 'flap-grad', log),
        }),
      onError,
    }),
  };

  const discovery = new Discovery({
    chainId: cfg.CHAIN_ID,
    sources: Object.values(sources) as DiscoverySource[],
    quotes,
    minLiquidityBnb: cfg.MIN_LIQUIDITY_BNB,
    labelers: [sources.fourmeme, sources.flap],
    onLaunch,
    onSkip,
  });
  holder.discovery = discovery;
  return { discovery, quotes, scanner, sources };
}
