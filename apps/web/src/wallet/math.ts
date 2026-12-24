// Pure helpers for the user page: the same rules the contract enforces, shown before the user signs.
import { formatUnits } from 'viem';

export const LIMITS = {
  minRiskBps: 10,
  maxRiskBps: 1000,
  maxTradesPerDay: 50,
  maxDailyRiskBps: 3000,
  minBuyIntervalSec: 30,
} as const;

/** Most trades a day allowed for a risk (riskBps × trades ≤ 30 %/day, trades ≤ 50). */
export function maxTradesFor(riskBps: number): number {
  if (riskBps <= 0) return 0;
  return Math.max(0, Math.min(LIMITS.maxTradesPerDay, Math.floor(LIMITS.maxDailyRiskBps / riskBps)));
}

export function validConfig(riskBps: number, tradesPerDay: number): string | null {
  if (!Number.isInteger(riskBps) || riskBps < LIMITS.minRiskBps || riskBps > LIMITS.maxRiskBps) return 'Risk must be between 0.1 % and 10 %.';
  if (!Number.isInteger(tradesPerDay) || tradesPerDay < 1) return 'Pick at least 1 trade a day.';
  if (tradesPerDay > maxTradesFor(riskBps)) return `At ${pct(riskBps)} risk the most is ${maxTradesFor(riskBps)} trades a day.`;
  return null;
}

/**
 * USDT one trade uses (mirrors the contract's nextTradeSize): balance × risk, never taking the wallet
 * below the floor. Returns 0 when the wallet is at or below the floor.
 */
export function tradeSize(balance: bigint, riskBps: number, floor: bigint): bigint {
  if (balance <= floor) return 0n;
  const byRisk = (balance * BigInt(riskBps)) / 10_000n;
  const room = balance - floor;
  return byRisk < room ? byRisk : room;
}

/** Worst case for one day if every trade went to zero: each trade takes risk of what is left. */
export function worstDay(balance: bigint, riskBps: number, trades: number, floor: bigint): bigint {
  let left = balance;
  for (let i = 0; i < trades; i++) left -= tradeSize(left, riskBps, floor);
  return balance - left;
}

/** Trades a BNB amount buys at the current fee. */
export function tradesFor(wei: bigint, feePerTrade: bigint): bigint {
  return feePerTrade > 0n ? wei / feePerTrade : 0n;
}

/** Plain-words reason from nextTradeSize's skip code. */
export const SKIP_TEXT: Record<number, string> = {
  0: 'Ready for the next launch',
  1: 'Paused by you',
  2: 'No gas credit: send BNB to keep trading',
  3: 'Wallet USDT is at or below the 10 USDT floor',
  4: 'USDT approval is too low',
  5: 'Daily trade limit reached',
  6: 'Last USDT pull failed',
  7: 'Cooling down (30 s between buys)',
};

export function skipText(code: number): string {
  return SKIP_TEXT[code] ?? `Not eligible (code ${code})`;
}

export function pct(bps: number): string {
  return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : bps % 10 === 0 ? 1 : 2)} %`;
}

/** Fixed-point display: up to `dp` decimals, trailing zeros trimmed, thousands separated. */
export function fmt(v: bigint | undefined, decimals = 18, dp = 4): string {
  if (v === undefined) return '—';
  const s = formatUnits(v, decimals);
  const [i, f = ''] = s.split('.');
  const frac = f.slice(0, dp).replace(/0+$/, '');
  const int = BigInt(i!.replace('-', '')).toLocaleString('en-US');
  return `${s.startsWith('-') ? '-' : ''}${int}${frac ? `.${frac}` : ''}`;
}

/** minOut with a slippage allowance, never 0 when the quote is above 0. */
export function withSlippage(quote: bigint, bps: number): bigint {
  if (quote <= 0n) return 0n;
  const v = (quote * BigInt(10_000 - bps)) / 10_000n;
  return v > 0n ? v : 1n;
}

export function short(a: string | undefined): string {
  return a ? `${a.slice(0, 6)}…${a.slice(-4)}` : '';
}
