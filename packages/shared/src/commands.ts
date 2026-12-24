/**
 * Operator commands to the engine (spec §7.9 POST /positions/:id/sell|emergency, §7.11 /sell).
 *
 * Flow: the API or the Telegram service PUBLISHes an `EngineCommand` on `lh:commands`; the engine
 * (the only subscriber) acts and writes a `CommandResult` to `lh:cmd:<id>` (expires after a minute),
 * which the sender polls. PUBLISH returns the number of subscribers, so 0 = engine not listening.
 *
 * Exits, plus one entry: `scout-buy`, the owner's manual buy of a token that passes the Scout
 * standard (docs/scout.md, decided 2026-12-07). The engine accepts it only from the dashboard
 * (`by` starts with "dashboard"), re-checks the token and applies every cap and the kill switch; the
 * Telegram service never sends it. `trade-sizes` (dashboard only) changes the buy sizes, never the caps.
 * No command can change caps or switch to LIVE.
 */
import { z } from 'zod';
import { TradeSizes } from './settings';

export const COMMANDS_CHANNEL = 'lh:commands';
export const commandResultKey = (id: string) => `lh:cmd:${id}`;
export const COMMAND_RESULT_TTL_SEC = 60;

const base = {
  id: z.string().min(8).max(64),
  /** who asked: 'dashboard', 'telegram:<chatId>' (for the audit trail and the alert). */
  by: z.string().min(1).max(80),
  at: z.number(),
};

/** Manual Scout buy (dashboard only). */
export const ScoutBuyCommand = z.object({
  ...base,
  cmd: z.literal('scout-buy'),
  token: z.string().regex(/^0x[0-9a-fA-F]{40}$/),
  /** BNB to spend; capped by SCOUT_MAX_BNB and MAX_BNB_PER_TRADE in the engine. */
  bnb: z.number().positive().max(1),
});

/** Switch a Scout position between manual and auto exits. */
export const ExitModeCommand = z.object({
  ...base,
  cmd: z.literal('exit-mode'),
  positionId: z.string().min(1).max(64),
  mode: z.enum(['manual', 'auto']),
});

/**
 * A Scout position's own sell order (docs/scout.md), checked every block by the engine:
 * - time: sell `sellPct` of what is open at `atMs`;
 * - gain: sell when the position is up `gainPct`% (negative = a stop: down that much);
 * - price: sell when the pool price per token is `above` / `below` `priceUsd`.
 */
const sellPct = z.number().int().min(1).max(100);
export const SellOrderSpec = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('time'), atMs: z.number().int().positive(), sellPct }),
  z.object({ kind: z.literal('gain'), gainPct: z.number().finite().min(-95).max(100_000).refine((v) => v !== 0, 'gain must not be 0'), sellPct }),
  z.object({ kind: z.literal('price'), priceUsd: z.number().finite().positive(), dir: z.enum(['above', 'below']), sellPct }),
]);
export type SellOrderSpec = z.infer<typeof SellOrderSpec>;
export type SellOrder = SellOrderSpec & { id: string; status: 'active' | 'done' | 'cancelled'; createdAt: number; by: string; firedAt?: number };
export const MAX_SELL_ORDERS = 10;

/** Add or cancel a sell order on an open Scout position. */
export const SellOrderCommand = z.object({
  ...base,
  cmd: z.literal('sell-order'),
  positionId: z.string().min(1).max(64),
  action: z.enum(['add', 'cancel']),
  order: SellOrderSpec.optional(),
  orderId: z.string().min(1).max(64).optional(),
});

export const SellCommand = z.object({
  ...base,
  /** sell = exit an open position; recover = retry selling a TRAPPED one (positions/recovery.ts) */
  cmd: z.enum(['sell', 'recover']).default('sell'),
  positionId: z.string().min(1).max(64),
  /** 1–100 % of what is still open. */
  pct: z.number().int().min(1).max(100),
  /** true = sell everything on the next block, skipping the re-simulation. */
  emergency: z.boolean().default(false),
});

/**
 * New trade sizes saved from the dashboard (shared/settings.ts). Sizes only: the caps (MAX_BNB_PER_TRADE,
 * daily spend and loss) stay in .env, and the engine re-checks every size against them.
 */
export const TradeSizesCommand = z.object({
  ...base,
  cmd: z.literal('trade-sizes'),
  sizes: TradeSizes,
});

/**
 * Admin sweep from the hot wallet to the COLD wallet (dashboard only). The destination is never part
 * of the command: the engine always sends to COLD_WALLET_ADDRESS and the signer refuses anything else.
 * `amount` is in wei / token units as a decimal string, or 'all' (BNB: all above gas and the exit reserve).
 */
export const SweepCommand = z.object({
  ...base,
  cmd: z.literal('sweep'),
  asset: z.enum(['bnb', 'token']),
  token: z.string().regex(/^0x[0-9a-fA-F]{40}$/).optional(),
  amount: z.union([z.literal('all'), z.string().regex(/^[1-9][0-9]{0,40}$/)]),
});

/**
 * A member's signed request: the bot buys `token` for `user` only, sized by their on-chain risk share,
 * LIVE through buyFor (never paper). The engine verifies the EIP-712 signature (@lh/chain memberBuy.ts).
 */
const hexAddr = z.string().regex(/^0x[0-9a-fA-F]{40}$/);
export const UserBuyCommand = z.object({
  ...base,
  cmd: z.literal('user-buy'),
  user: hexAddr,
  token: hexAddr,
  nonce: z.string().regex(/^[0-9]{1,30}$/),
  deadline: z.number().int().positive(),
  signature: z.string().regex(/^0x[0-9a-fA-F]{130}$/),
});

export const EngineCommand = z.union([ScoutBuyCommand, ExitModeCommand, SellOrderCommand, TradeSizesCommand, SweepCommand, UserBuyCommand, SellCommand]);
export type EngineCommand = z.infer<typeof EngineCommand>;
export type EngineCommandIn = z.input<typeof EngineCommand>;
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type CommandResult = { id: string; ok: boolean; message: string; at: number };

/** Publish a command and wait for the engine's answer. Works with any ioredis-like client. */
export async function sendCommand(
  redis: { publish(ch: string, msg: string): Promise<number>; get(k: string): Promise<string | null> },
  cmd: DistributiveOmit<EngineCommandIn, 'id' | 'at'>,
  opts: { timeoutMs?: number; pollMs?: number; id?: string } = {},
): Promise<CommandResult> {
  const id = opts.id ?? `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`;
  const full = { ...cmd, id, at: Date.now() } as EngineCommandIn;
  const receivers = await redis.publish(COMMANDS_CHANNEL, JSON.stringify(full));
  if (receivers === 0) return { id, ok: false, message: 'engine is not listening (down or restarting)', at: Date.now() };
  const until = Date.now() + (opts.timeoutMs ?? 5_000);
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, opts.pollMs ?? 150));
    const v = await redis.get(commandResultKey(id));
    if (v) return JSON.parse(v) as CommandResult;
  }
  return { id, ok: false, message: `no answer from the engine within ${Math.round((opts.timeoutMs ?? 5_000) / 1000)} s; check /positions`, at: Date.now() };
}
