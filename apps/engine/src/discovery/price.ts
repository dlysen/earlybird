import type { Address } from '@lh/shared';
import { parseAbi, type PublicClient } from 'viem';
import type { Quotes } from './quotes';

const factoryAbi = parseAbi(['function getPair(address, address) view returns (address)']);
const pairAbi = parseAbi([
  'function getReserves() view returns (uint112, uint112, uint32)',
  'function token0() view returns (address)',
]);

/** BNB/USD from the PancakeSwap V2 WBNB/USDT pair, refreshed off the hot path. */
export class BnbPriceFeed {
  private timer: NodeJS.Timeout | undefined;
  private pair: Address | undefined;
  private wbnbIs0 = true;

  constructor(
    private readonly client: PublicClient,
    private readonly quotes: Quotes,
    private readonly a: { factory: Address; WBNB: Address; USDT: Address },
    private readonly onError: (e: Error) => void,
  ) {}

  async start(intervalMs = 30_000): Promise<number> {
    this.pair = await this.client.readContract({ address: this.a.factory, abi: factoryAbi, functionName: 'getPair', args: [this.a.WBNB, this.a.USDT] });
    const t0 = await this.client.readContract({ address: this.pair, abi: pairAbi, functionName: 'token0' });
    this.wbnbIs0 = t0.toLowerCase() === this.a.WBNB.toLowerCase();
    await this.refresh();
    this.timer = setInterval(() => void this.refresh().catch(this.onError), intervalMs);
    this.timer.unref();
    return this.quotes.bnbUsd;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private async refresh(): Promise<void> {
    const [r0, r1] = await this.client.readContract({ address: this.pair!, abi: pairAbi, functionName: 'getReserves' });
    const [bnb, usd] = this.wbnbIs0 ? [r0, r1] : [r1, r0];
    if (bnb > 0n) this.quotes.bnbUsd = Number(usd) / Number(bnb); // both 18 decimals
  }
}
