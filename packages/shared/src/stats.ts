/** Fixed-size ring of numbers with percentile reads. Allocation-free after construction. */
export class RollingStats {
  private readonly buf: Float64Array;
  private n = 0;
  private i = 0;

  constructor(readonly capacity: number) {
    this.buf = new Float64Array(capacity);
  }

  push(v: number): void {
    this.buf[this.i] = v;
    this.i = (this.i + 1) % this.capacity;
    if (this.n < this.capacity) this.n++;
  }

  get count(): number {
    return this.n;
  }

  /** Nearest-rank percentile, p in [0, 100]. NaN when empty. */
  percentile(p: number): number {
    if (this.n === 0) return Number.NaN;
    const sorted = Array.from(this.buf.subarray(0, this.n)).sort((a, b) => a - b);
    const rank = Math.min(this.n, Math.max(1, Math.ceil((p / 100) * this.n)));
    return sorted[rank - 1]!;
  }
}
