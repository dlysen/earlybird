/**
 * Parallel private submission (spec §7.5, mode `direct-private`): the same signed tx goes to every
 * builder endpoint at once; the first acceptance wins. One nonce per tx, so duplicates can't land
 * twice. Then we watch for the receipt.
 *
 * LIVE never uses the public mempool: endpoints come only from BUILDER_*_URL. (On a local anvil or
 * testnet the "builder" is simply that node's RPC.)
 *
 * Not here yet: `backrun-bundle` (eth_sendBundle with noMerge). It needs a pending-tx stream and
 * each builder's documented bundle params; added when those are wired, not guessed.
 */
import type { Hex, TransactionReceipt } from 'viem';
import { RollingStats } from '@lh/shared';

import type { BuilderEndpoint } from '@lh/shared';
export type Builder = BuilderEndpoint;

export type SendResult = { builder: string; ok: boolean; ms: number; error?: string };

/** Errors that mean the tx is (already) in the pool: count as accepted. */
const ACCEPTED = /already known|known transaction|already imported|ALREADY_EXISTS/i;

/** The JSON-RPC body each endpoint documents (see BuilderEndpoint in @lh/shared). */
export function requestBody(b: Builder, raw: Hex): string {
  const method = b.method ?? 'eth_sendRawTransaction';
  const params =
    method === 'bsc_private_tx'
      ? { transaction: raw.replace(/^0x/i, ''), ...(b.mevBuilders?.length ? { mev_builders: b.mevBuilders } : {}) }
      : [raw];
  return JSON.stringify({ jsonrpc: '2.0', id: 1, method, params });
}

const normHash = (h: string) => (h.startsWith('0x') ? h : `0x${h}`).toLowerCase();

export async function sendRawTo(b: Builder, raw: Hex, timeoutMs = 2_000, hash?: Hex): Promise<SendResult> {
  const t0 = performance.now();
  try {
    const res = await fetch(b.url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(b.headers ?? {}) },
      body: requestBody(b, raw),
      signal: AbortSignal.timeout(timeoutMs),
    });
    const ms = performance.now() - t0;
    const j = (await res.json().catch(() => null)) as { result?: unknown; error?: { message?: string } } | null;
    if (typeof j?.result === 'string' && j.result) {
      // every documented endpoint answers with the tx hash; a different one means a different tx went out
      if (hash && /^(0x)?[0-9a-f]{64}$/i.test(j.result) && normHash(j.result) !== hash.toLowerCase())
        return { builder: b.name, ok: false, ms, error: 'endpoint returned a different tx hash' };
      return { builder: b.name, ok: true, ms };
    }
    const msg = j?.error?.message ?? `HTTP ${res.status}`;
    if (ACCEPTED.test(msg)) return { builder: b.name, ok: true, ms };
    return { builder: b.name, ok: false, ms, error: msg.slice(0, 200) };
  } catch (e) {
    // never echo the URL: builder URLs can carry auth keys
    return { builder: b.name, ok: false, ms: performance.now() - t0, error: (e as Error).name === 'TimeoutError' ? 'timeout' : 'network error' };
  }
}

export type BuilderStat = { sent: number; accepted: number; firstAccept: number; errors: number; lastError: string | null; ms: RollingStats };

export type Submission = { hash: Hex; results: SendResult[]; first: string | null; sentAt: number };

export type ReceiptSource = {
  getTransactionReceipt(a: { hash: Hex }): Promise<TransactionReceipt>;
  getBlockNumber(): Promise<bigint>;
};

/** One hour of one builder's sends, saved to builder_stats (spec §8). included = the tx landed on-chain and this builder had accepted it. */
export type BuilderWindow = { builder: string; windowStart: Date; sent: number; included: number; p50: number | null; p95: number | null };
type Win = { start: number; sent: number; included: number; ms: RollingStats };
const HOUR = 3_600_000;

export class Submitter {
  readonly stats = new Map<string, BuilderStat>();
  private readonly win = new Map<string, Win>();
  private readonly closed: BuilderWindow[] = [];
  private readonly acceptedBy = new Map<string, string[]>(); // tx hash → builders that accepted it

  constructor(
    private readonly builders: Builder[],
    private readonly reader: ReceiptSource,
  ) {
    if (!builders.length) throw new Error('no builder endpoints configured');
    for (const b of builders) this.stats.set(b.name, { sent: 0, accepted: 0, firstAccept: 0, errors: 0, lastError: null, ms: new RollingStats(500) });
  }

  private window(name: string, now: number): Win {
    const start = now - (now % HOUR);
    let w = this.win.get(name);
    if (!w || w.start !== start) {
      if (w && w.sent) this.closed.push(snap(name, w));
      w = { start, sent: 0, included: 0, ms: new RollingStats(500) };
      this.win.set(name, w);
    }
    return w;
  }

  /** The tx landed on-chain (success or revert): credit every builder that accepted it. */
  landed(hash: Hex, now = Date.now()): void {
    const by = this.acceptedBy.get(hash.toLowerCase());
    if (!by) return;
    this.acceptedBy.delete(hash.toLowerCase());
    for (const name of by) this.window(name, now).included++;
  }

  /** Windows to save: every finished hour not yet taken, plus the current one (an upsert updates it). */
  windows(now = Date.now()): BuilderWindow[] {
    const current: BuilderWindow[] = [];
    for (const name of this.stats.keys()) {
      const w = this.window(name, now); // rolls a finished hour into `closed` first
      if (w.sent) current.push(snap(name, w));
    }
    return [...this.closed.splice(0), ...current];
  }

  /** Fan out; resolves once every endpoint answered (each has its own short timeout). */
  async send(raw: Hex, hash: Hex): Promise<Submission> {
    const sentAt = Date.now();
    let first: string | null = null;
    const results = await Promise.all(
      this.builders.map((b) =>
        sendRawTo(b, raw, 2_000, hash).then((r) => {
          const s = this.stats.get(b.name)!;
          const w = this.window(b.name, sentAt);
          s.sent++;
          w.sent++;
          if (r.ok) {
            s.accepted++;
            s.ms.push(r.ms);
            w.ms.push(r.ms);
            const k = hash.toLowerCase();
            this.acceptedBy.set(k, [...(this.acceptedBy.get(k) ?? []), b.name]);
            if (this.acceptedBy.size > 1_000) this.acceptedBy.delete(this.acceptedBy.keys().next().value!);
            if (!first) {
              first = b.name;
              s.firstAccept++;
            }
          } else {
            s.errors++;
            s.lastError = r.error ?? null;
          }
          return r;
        }),
      ),
    );
    return { hash, results, first, sentAt };
  }

  /** Poll for the receipt until `maxBlocks` pass. null = not included (dropped or outbid). */
  async waitReceipt(hash: Hex, opts: { maxBlocks?: number; pollMs?: number; startBlock?: bigint } = {}): Promise<TransactionReceipt | null> {
    const maxBlocks = BigInt(opts.maxBlocks ?? 20);
    const start = opts.startBlock ?? (await this.reader.getBlockNumber());
    for (;;) {
      try {
        return await this.reader.getTransactionReceipt({ hash });
      } catch {
        /* not yet */
      }
      const now = await this.reader.getBlockNumber().catch(() => start);
      if (now - start > maxBlocks) return null;
      await new Promise((r) => setTimeout(r, opts.pollMs ?? 250));
    }
  }

  summary(): Record<string, { sent: number; acceptPct: number; firstPct: number; p50: number | null; p95: number | null; lastError: string | null }> {
    const out: ReturnType<Submitter['summary']> = {};
    for (const [name, s] of this.stats) {
      out[name] = {
        sent: s.sent,
        acceptPct: s.sent ? Math.round((s.accepted / s.sent) * 100) : 0,
        firstPct: s.sent ? Math.round((s.firstAccept / s.sent) * 100) : 0,
        p50: s.ms.count ? Math.round(s.ms.percentile(50)) : null,
        p95: s.ms.count ? Math.round(s.ms.percentile(95)) : null,
        lastError: s.lastError,
      };
    }
    return out;
  }
}

const snap = (builder: string, w: Win): BuilderWindow => ({
  builder,
  windowStart: new Date(w.start),
  sent: w.sent,
  included: w.included,
  p50: w.ms.count ? Math.round(w.ms.percentile(50)) : null,
  p95: w.ms.count ? Math.round(w.ms.percentile(95)) : null,
});
