/**
 * Token ownership check (early piece of the Phase 4 static scan).
 *
 * Reads `owner()` (Ownable), falling back to `getOwner()` (BEP-20). Status:
 *  - renounced: the owner is 0x0 or 0x…dEaD
 *  - owned:     any other address (the dev can still call owner-only functions)
 *  - none:      neither function exists (no Ownable-style owner to renounce)
 *  - unknown:   the RPC failed; retried on the schedule
 *
 * "Renounced" only means owner() returns a dead address. Hidden admin roles, proxies or a
 * second privileged address are not covered here (the Phase 4 static scan handles those).
 *
 * Devs often renounce minutes after launch, so an owned/unknown token is re-checked on a
 * schedule (default: now, +1 m, +5 m, +15 m, +60 m) and every change is reported.
 * Runs off the hot path: discovery never waits for it.
 */
import type { Address, Hex } from '@lh/shared';

export type OwnershipStatus = 'renounced' | 'owned' | 'none' | 'unknown';

export type Ownership = {
  status: OwnershipStatus;
  owner: Address | null;
  /** Which getter answered: 'owner()' | 'getOwner()'. */
  method: string | null;
  checkedAt: number;
};

/** Minimal client surface (viem PublicClient satisfies it). */
export type CallClient = { call(args: { to: Address; data: Hex }): Promise<{ data?: Hex | undefined }> };

const GETTERS: { method: string; data: Hex }[] = [
  { method: 'owner()', data: '0x8da5cb5b' },
  { method: 'getOwner()', data: '0x893d20e8' },
];

export const DEAD_OWNERS = new Set(['0x0000000000000000000000000000000000000000', '0x000000000000000000000000000000000000dead']);

/** A revert / missing function, as opposed to a transport failure. */
function isRevert(e: unknown): boolean {
  const s = `${(e as Error)?.name ?? ''} ${(e as Error)?.message ?? ''}`.toLowerCase();
  return /revert|execution reverted|invalid opcode|out of gas|callexecutionerror/.test(s);
}

/** 32-byte return whose top 12 bytes are zero → the address; anything else is not an owner getter. */
export function decodeOwner(data: Hex | undefined): Address | undefined {
  if (!data || data.length < 66) return undefined;
  const word = data.slice(2, 66);
  if (!/^0{24}[0-9a-fA-F]{40}$/.test(word)) return undefined;
  return `0x${word.slice(24).toLowerCase()}` as Address;
}

export async function checkOwnership(client: CallClient, token: Address, now = Date.now): Promise<Ownership> {
  let transportError = false;
  for (const g of GETTERS) {
    try {
      const { data } = await client.call({ to: token, data: g.data });
      const owner = decodeOwner(data);
      if (owner === undefined) continue; // empty/odd return: no such getter
      return { status: DEAD_OWNERS.has(owner) ? 'renounced' : 'owned', owner, method: g.method, checkedAt: now() };
    } catch (e) {
      if (!isRevert(e)) transportError = true;
    }
  }
  return { status: transportError ? 'unknown' : 'none', owner: null, method: null, checkedAt: now() };
}

export type OwnershipUpdate = { chainId: number; token: Address; ownership: Ownership; changed: boolean };

/**
 * Tracks tokens and re-checks them until they are renounced (or have no owner getter) or the
 * schedule runs out. One entry per token, however many launches it has.
 */
export class OwnershipWatcher {
  private readonly last = new Map<string, Ownership>();
  private readonly tracked = new Set<string>();
  private readonly timers = new Set<NodeJS.Timeout>();
  private inFlight = 0;
  private readonly queue: (() => void)[] = [];
  checks = 0;
  errors = 0;

  constructor(
    private readonly client: CallClient,
    private readonly chainId: number,
    private readonly onUpdate: (u: OwnershipUpdate) => void,
    private readonly scheduleMs: number[] = [0, 60_000, 300_000, 900_000, 3_600_000],
    private readonly maxConcurrent = 8,
  ) {}

  get watching(): number {
    return this.tracked.size;
  }

  /** Last known owner address (null when renounced, none, or not checked yet). */
  ownerOf(token: Address): Address | null {
    const o = this.last.get(token.toLowerCase());
    return o?.status === 'owned' ? o.owner : null;
  }

  /** Last known status (null = not checked yet). */
  statusOf(token: Address): OwnershipStatus | null {
    return this.last.get(token.toLowerCase())?.status ?? null;
  }

  /** Start watching a token (no-op if already watched). */
  track(token: Address): void {
    const key = token.toLowerCase();
    if (this.tracked.has(key)) return;
    this.tracked.add(key);
    this.step(key as Address, 0);
  }

  private step(token: Address, i: number): void {
    const delay = (this.scheduleMs[i] ?? 0) - (i > 0 ? (this.scheduleMs[i - 1] ?? 0) : 0);
    const run = () => this.enqueue(() => this.check(token, i));
    if (delay <= 0) return run();
    const t = setTimeout(() => {
      this.timers.delete(t);
      run();
    }, delay);
    t.unref();
    this.timers.add(t);
  }

  private enqueue(job: () => Promise<void>): void {
    const start = () => {
      this.inFlight++;
      void job().finally(() => {
        this.inFlight--;
        this.queue.shift()?.();
      });
    };
    if (this.inFlight < this.maxConcurrent) start();
    else this.queue.push(start);
  }

  private async check(token: Address, i: number): Promise<void> {
    let o: Ownership;
    try {
      o = await checkOwnership(this.client, token);
    } catch {
      o = { status: 'unknown', owner: null, method: null, checkedAt: Date.now() };
    }
    this.checks++;
    if (o.status === 'unknown') this.errors++;
    const prev = this.last.get(token);
    // an RPC blip never overwrites a known answer
    const keep = o.status === 'unknown' && prev && prev.status !== 'unknown';
    if (!keep) {
      this.last.set(token, o);
      const changed = !prev || prev.status !== o.status || prev.owner !== o.owner;
      this.onUpdate({ chainId: this.chainId, token, ownership: o, changed });
    }
    const final = (keep ? prev! : o).status;
    const done = final === 'renounced' || final === 'none' || i + 1 >= this.scheduleMs.length;
    if (done) {
      this.tracked.delete(token);
      if (this.last.size > 50_000) this.last.clear();
    } else {
      this.step(token, i + 1);
    }
  }

  stop(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    this.queue.length = 0;
  }
}
