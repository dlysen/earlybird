// Chart indicators and the market regime, pure functions over closing prices (oldest first).
// Used by the API (regime per token) and the dashboard (chart overlays). No node-only code.

/** Exponential moving average; the first `period - 1` values are null (not enough data). */
export function ema(values: number[], period: number): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (period < 1 || values.length < period) return out;
  const k = 2 / (period + 1);
  let prev = values.slice(0, period).reduce((a, b) => a + b, 0) / period; // seeded with the simple average
  out[period - 1] = prev;
  for (let i = period; i < values.length; i++) {
    prev = values[i]! * k + prev * (1 - k);
    out[i] = prev;
  }
  return out;
}

/** Wilder's RSI (0–100); null until `period` changes are known. */
export function rsi(values: number[], period = 14): (number | null)[] {
  const out: (number | null)[] = new Array(values.length).fill(null);
  if (values.length <= period) return out;
  let gain = 0;
  let loss = 0;
  for (let i = 1; i <= period; i++) {
    const d = values[i]! - values[i - 1]!;
    if (d >= 0) gain += d;
    else loss -= d;
  }
  gain /= period;
  loss /= period;
  out[period] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  for (let i = period + 1; i < values.length; i++) {
    const d = values[i]! - values[i - 1]!;
    gain = (gain * (period - 1) + Math.max(d, 0)) / period;
    loss = (loss * (period - 1) + Math.max(-d, 0)) / period;
    out[i] = loss === 0 ? 100 : 100 - 100 / (1 + gain / loss);
  }
  return out;
}

/** MACD (12, 26, 9): line = EMA12 − EMA26, signal = EMA9 of the line, histogram = line − signal. */
export function macd(values: number[], fast = 12, slow = 26, sig = 9): { line: (number | null)[]; signal: (number | null)[]; hist: (number | null)[] } {
  const f = ema(values, fast);
  const s = ema(values, slow);
  const line = values.map((_, i) => (f[i] != null && s[i] != null ? f[i]! - s[i]! : null));
  const first = line.findIndex((v) => v != null);
  const signal: (number | null)[] = new Array(values.length).fill(null);
  if (first >= 0) {
    const tail = ema(line.slice(first) as number[], sig);
    tail.forEach((v, j) => (signal[first + j] = v));
  }
  const hist = line.map((v, i) => (v != null && signal[i] != null ? v - signal[i]! : null));
  return { line, signal, hist };
}

export type Regime = 'uptrend' | 'downtrend' | 'range';

/**
 * Trend regime from daily closes: uptrend when price > EMA50 > EMA200 and EMA50 is rising over the last 10
 * days; downtrend when the mirror holds; anything else is a range. Null with under 200 + 10 days of data.
 */
export function regimeOf(closes: number[]): { regime: Regime; price: number; ema50: number; ema200: number; ema50Slope: number } | null {
  if (closes.length < 210) return null;
  const e50 = ema(closes, 50);
  const e200 = ema(closes, 200);
  const n = closes.length - 1;
  const price = closes[n]!;
  const a = e50[n]!;
  const b = e200[n]!;
  const slope = (a - e50[n - 10]!) / e50[n - 10]!;
  const regime: Regime = price > a && a > b && slope > 0 ? 'uptrend' : price < a && a < b && slope < 0 ? 'downtrend' : 'range';
  return { regime, price, ema50: a, ema200: b, ema50Slope: slope };
}
