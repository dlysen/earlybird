import { COMMAND_RESULT_TTL_SEC, COMMANDS_CHANNEL, commandResultKey, EngineCommand, liveKey, type CommandResult, type LaunchEvent, type LiveBook } from '@lh/shared';
import { Redis } from 'ioredis';
import { serializeLaunch } from './serialize';
import type { OwnershipUpdate } from '../risk/ownership';
import type { LaunchCheck } from '../risk/launchChecks';

export const LAUNCH_CHANNEL = 'lh:events';
export const HEALTH_KEY = 'lh:health';
export const OWNERSHIP_CHANNEL = 'lh:ownership';
export const CHECKS_CHANNEL = 'lh:checks';
export const POSITIONS_CHANNEL = 'lh:positions';
export const KILL_KEY = 'lh:kill';
export const ALERTS_CHANNEL = 'lh:alerts';
export const SCOUT_CHANNEL = 'lh:scout';

/** Alert for the Telegram service (and later the dashboard). Real paper book only, never shadow lanes. */
export type Alert = { kind: 'buy' | 'sell' | 'close' | 'trapped' | 'emergency' | 'pause' | 'resume' | 'engine' | 'manual'; text: string; positionId?: string; at: number };

/** Fire-and-forget pub/sub. No offline queue: if Redis is down, events are dropped and counted. */
export class RedisSink {
  private readonly redis: Redis;
  published = 0;
  dropped = 0;

  constructor(url: string, onState: (msg: string) => void) {
    this.redis = new Redis(url, {
      lazyConnect: false,
      enableOfflineQueue: false,
      maxRetriesPerRequest: 0,
      retryStrategy: (n) => Math.min(30_000, 500 * 2 ** Math.min(n, 6)),
    });
    let wasReady = false;
    this.redis.on('ready', () => {
      wasReady = true;
      onState('redis connected');
    });
    this.redis.on('error', (e) => {
      if (wasReady) onState(`redis error: ${e.message}`);
      wasReady = false;
    });
  }

  get connected(): boolean {
    return this.redis.status === 'ready';
  }

  /** Engine heartbeat for the dashboard control bar. Expires, so a dead engine reads as down. */
  setHealth(health: Record<string, unknown>, ttlSeconds = 15): void {
    if (!this.connected) return;
    this.redis.set(HEALTH_KEY, JSON.stringify(health), 'EX', ttlSeconds).catch(() => {});
  }

  emit(e: LaunchEvent): void {
    if (!this.connected) {
      this.dropped++;
      return;
    }
    this.redis.publish(LAUNCH_CHANNEL, JSON.stringify(serializeLaunch(e))).then(
      () => this.published++,
      () => this.dropped++,
    );
  }

  /** Ownership change for the dashboard (token, status, owner). */
  publishOwnership(u: OwnershipUpdate): void {
    if (!this.connected) return;
    const o = u.ownership;
    const msg = { chainId: u.chainId, token: u.token.toLowerCase(), status: o.status, owner: o.owner, method: o.method, checkedAt: o.checkedAt };
    this.redis.publish(OWNERSHIP_CHANNEL, JSON.stringify(msg)).catch(() => {});
  }

  /** Launch check snapshot for the dashboard. */
  /** Position snapshot for the dashboard (bigints as strings). */
  publishPosition(p: Record<string, unknown>): void {
    if (!this.connected) return;
    this.redis.publish(POSITIONS_CHANNEL, JSON.stringify(p, (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).catch(() => {});
  }

  publishAlert(a: Omit<Alert, 'at'>): void {
    if (!this.connected) return;
    this.redis.publish(ALERTS_CHANNEL, JSON.stringify({ ...a, at: Date.now() })).catch(() => {});
  }

  /** Plain get / set for engine state (Scout holder books, mode). Throws when Redis is down. */
  async get(key: string): Promise<string | null> {
    if (!this.connected) throw new Error('redis down');
    return this.redis.get(key);
  }

  async set(key: string, value: string): Promise<void> {
    if (!this.connected) throw new Error('redis down');
    await this.redis.set(key, value);
  }

  /** Pop up to n members of a set (Scout re-check requests from the dashboard). */
  async popSet(key: string, n: number): Promise<string[]> {
    if (!this.connected) return [];
    return this.redis.spop(key, n);
  }

  /** Scout list changes for the dashboard. */
  publishScout(m: Record<string, unknown>): void {
    if (!this.connected) return;
    this.redis.publish(SCOUT_CHANNEL, JSON.stringify(m)).catch(() => {});
  }

  /** Kill switch: any non-empty value other than "0" means stop new entries. */
  async killSwitch(): Promise<boolean | null> {
    if (!this.connected) return null;
    try {
      const v = await this.redis.get(KILL_KEY);
      return v !== null && v !== '' && v !== '0';
    } catch {
      return null;
    }
  }

  private sub?: Redis;

  /**
   * Operator commands (lh:commands) on a second connection (a subscribed connection can't GET/SET).
   * Malformed messages are answered when they carry an id, otherwise dropped.
   */
  /** `handle` returns an error text or null (queued), or a promise of the final answer (async commands). */
  onCommands(handle: (c: EngineCommand) => string | null | Promise<{ ok: boolean; message: string }>, onState: (msg: string) => void): void {
    this.sub = this.redis.duplicate({ enableOfflineQueue: true });
    this.sub.on('error', () => {});
    this.sub.on('ready', () => {
      this.sub!.subscribe(COMMANDS_CHANNEL).then(
        () => onState(`listening for commands on ${COMMANDS_CHANNEL}`),
        (e: Error) => onState(`command subscribe failed: ${e.message}`),
      );
    });
    this.sub.on('message', (_ch, raw) => {
      let id: string | undefined;
      try {
        const j = JSON.parse(raw) as { id?: unknown };
        id = typeof j.id === 'string' ? j.id.slice(0, 64) : undefined;
        const c = EngineCommand.safeParse(j);
        if (!c.success) return void (id && this.answer(id, false, 'invalid command'));
        const r = handle(c.data);
        if (r instanceof Promise) {
          const cid = c.data.id;
          r.then((x) => this.answer(cid, x.ok, x.message), (e: Error) => this.answer(cid, false, `engine error: ${e.message}`));
          return;
        }
        this.answer(c.data.id, !r, r ?? 'queued: fills on the next block');
      } catch (e) {
        if (id) this.answer(id, false, `engine error: ${(e as Error).message}`);
      }
    });
  }

  private answer(id: string, ok: boolean, message: string): void {
    const r: CommandResult = { id, ok, message, at: Date.now() };
    this.redis.set(commandResultKey(id), JSON.stringify(r), 'EX', COMMAND_RESULT_TTL_SEC).catch(() => {});
  }

  /** LIVE arm switch (JSON LiveArm or nothing). Throws when Redis is down: the gate keeps its last state. */
  async liveArm(book: LiveBook = 'sniper'): Promise<string | null> {
    if (!this.connected) throw new Error('redis down');
    return this.redis.get(liveKey(book));
  }

  publishCheck(c: LaunchCheck): void {
    if (!this.connected) return;
    this.redis.publish(CHECKS_CHANNEL, JSON.stringify(c)).catch(() => {});
  }

  async close(): Promise<void> {
    this.sub?.disconnect();
    this.redis.disconnect();
  }
}
