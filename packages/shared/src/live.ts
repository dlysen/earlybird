/**
 * LIVE trading switches (Phase 7). Trading is live only when ALL hold:
 *   1. MODE=LIVE in the engine's env (restart needed to change it);
 *   2. the engine's boot checks passed (signer reachable and holding HOT_WALLET_ADDRESS, executor
 *      owned by it with the expected cold wallet, on CHAIN_ID);
 *   3. an operator ARMED it with the dashboard's 2-step confirm (`lh:live` in Redis);
 *   4. the guards allow entries (kill switch, caps, loss limit, node lag).
 * Disarming (or the kill switch) stops new live entries at once; exits of open live positions keep
 * running through the signer. Telegram can never arm.
 *
 * Two books, each armed on its own (2026-12-08): `sniper` (the live feed's real book) and `scout` (Scout
 * buys, manual and auto). MODE=PAPER keeps both on paper; MODE=LIVE lets each be switched LIVE or PAPER.
 */
import { z } from 'zod';

export const LIVE_BOOKS = ['sniper', 'scout'] as const;
export type LiveBook = (typeof LIVE_BOOKS)[number];
export const LiveBookSchema = z.enum(LIVE_BOOKS);
export const LIVE_BOOK_LABEL: Record<LiveBook, string> = { sniper: 'Live feed', scout: 'Scout' };

/** The sniper's arm keeps the original key, so an arm made before the split stays a sniper arm. */
export const LIVE_KEY = 'lh:live';
export const LIVE_CHALLENGE_KEY = 'lh:live:challenge';
export const liveKey = (b: LiveBook): string => (b === 'sniper' ? LIVE_KEY : `lh:live:${b}`);
export const liveChallengeKey = (b: LiveBook): string => (b === 'sniper' ? LIVE_CHALLENGE_KEY : `lh:live:${b}:challenge`);
export const LIVE_CHALLENGE_TTL_SEC = 120;
/** Typed by the operator in step 2, together with the one-time code. */
export const LIVE_PHRASE = 'GO LIVE';

export type LiveArm = { armed: true; by: string; at: number };

export function parseArm(v: string | null): LiveArm | null {
  if (!v) return null;
  try {
    const j = JSON.parse(v) as Partial<LiveArm>;
    return j.armed === true && typeof j.by === 'string' && typeof j.at === 'number' ? (j as LiveArm) : null;
  } catch {
    return null;
  }
}

const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/, 'must be a 0x address');
const optAddr = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined))
  .pipe(addr.optional());
const optUrl = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined))
  .pipe(z.string().url().optional());
const pos = (d: number) => z.coerce.number().positive().default(d);
const bps = (d: number) => z.coerce.number().int().min(0).max(10_000).default(d);

export const liveConfigSchema = z.object({
  EXECUTOR_ADDRESS: addr,
  HOT_WALLET_ADDRESS: addr,
  COLD_WALLET_ADDRESS: addr,
  SIGNER_SOCKET: z.string().default('/run/lh/signer.sock'),
  BUILDER_48CLUB_URL: optUrl,
  BUILDER_BLOCKRAZOR_URL: optUrl,
  BUILDER_BLOXROUTE_URL: optUrl,
  /** bloXroute Authorization header value (never logged). Required: bsc_private_tx is Cloud-API only. */
  BLOXROUTE_AUTH: z.string().optional(),
  /** bsc_private_tx `mev_builders`, comma list (bloxroute, all, 48club, blockrazor, jetbldr, nodereal). Empty = bloXroute's default. */
  BLOXROUTE_MEV_BUILDERS: z.string().default(''),
  /** BlockRazor builder Authorization token. Set = eth_sendPrivateTransaction on the builder URL; empty = the public RPC's eth_sendRawTransaction. */
  BLOCKRAZOR_AUTH: z.string().optional(),
  /** Extra endpoints "name=url,name=url": for testnet / a fork, the node RPC. Never the public mempool on mainnet. */
  LIVE_EXTRA_BUILDERS: z.string().default(''),
  /** BNB per live buy. Starts at dust; must also fit MAX_BNB_PER_TRADE and the signer's cap. */
  LIVE_SIZE_BNB: pos(0.001),
  /** minOut = simulated tokens × (1 − this). */
  LIVE_SLIPPAGE_BPS: bps(1500),
  /** Planned sells: minOut = expected BNB × (1 − this). Emergency sells take any price. */
  LIVE_SELL_SLIPPAGE_BPS: bps(2500),
  LIVE_TEST_SELL_BPS: bps(100),
  /** BNB the hot wallet always keeps for exit gas: no live buy may take the balance below this. */
  LIVE_MIN_RESERVE_BNB: z.coerce.number().min(0).default(0.002),
  LIVE_DEADLINE_BLOCKS: z.coerce.number().int().min(1).max(50).default(3),
  LIVE_TIP_BNB: z.coerce.number().min(0).default(0),
  LIVE_TIP_TO: optAddr,
  LIVE_GAS_BUY: z.coerce.number().int().positive().default(450_000),
  LIVE_GAS_SELL: z.coerce.number().int().positive().default(300_000),
  LIVE_MAX_WAIT_BLOCKS: z.coerce.number().int().min(2).max(100).default(10),
  // ---- EarlyBird multi-user executor (docs/multi-user.md) ----
  /** Block the executor was deployed at: users are indexed from its AccountSet events from here. */
  EB_DEPLOY_BLOCK: z.coerce.number().int().min(0).default(0),
  /** Users per buyFor tx (the contract allows 100; ~100k gas each, and later users wait for nobody). */
  EB_LOT_MAX_USERS: z.coerce.number().int().min(1).max(100).default(20),
  /** USDT pulled per lot at most: a fresh pool can't take a whale buy without the price running away. */
  EB_LOT_MAX_USDT: pos(2000),
  /** Lots per launch. 1 = one buy per launch; users who don't fit wait for the next launch (rotated). */
  EB_MAX_LOTS_PER_LAUNCH: z.coerce.number().int().min(1).max(5).default(1),
  /** Gas added to a buyFor per user in the lot (pull + 2 storage slots + refund transfer). */
  EB_GAS_PER_USER: z.coerce.number().int().positive().default(110_000),
  /** Seconds between user-book refreshes (AccountSet index + nextTradeSize for every user). */
  EB_USERS_REFRESH_SEC: z.coerce.number().int().min(1).default(5),
});
export type LiveConfig = z.infer<typeof liveConfigSchema>;

/**
 * How one endpoint takes a signed tx (official docs, see docs/addresses.md "Builder endpoints"):
 * - `eth_sendRawTransaction`: params [0x-raw] (48Club rpc.48.club, BlockRazor public RPC, a node);
 * - `eth_sendPrivateTransaction`: params [0x-raw] + Authorization (BlockRazor builder);
 * - `bsc_private_tx`: params {transaction: raw WITHOUT 0x, mev_builders?} + Authorization (bloXroute Cloud API).
 */
export type SubmitMethod = 'eth_sendRawTransaction' | 'eth_sendPrivateTransaction' | 'bsc_private_tx';
export type BuilderEndpoint = { name: string; url: string; method?: SubmitMethod; headers?: Record<string, string>; mevBuilders?: string[] };

/** Parse and list the builder endpoints. Throws with field names only (values can hold keys). */
export function loadLiveConfig(env: NodeJS.ProcessEnv = process.env): { cfg: LiveConfig; builders: BuilderEndpoint[] } {
  const p = liveConfigSchema.safeParse(env);
  if (!p.success) throw new Error(`Invalid LIVE config: ${p.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  const cfg = p.data;
  if (cfg.LIVE_TIP_BNB > 0 && !cfg.LIVE_TIP_TO) throw new Error('Invalid LIVE config: LIVE_TIP_TO is required when LIVE_TIP_BNB > 0');
  if (cfg.HOT_WALLET_ADDRESS.toLowerCase() === cfg.COLD_WALLET_ADDRESS.toLowerCase()) throw new Error('Invalid LIVE config: hot and cold wallet are the same');
  const builders: BuilderEndpoint[] = [];
  if (cfg.BUILDER_48CLUB_URL) builders.push({ name: '48club', url: cfg.BUILDER_48CLUB_URL, method: 'eth_sendRawTransaction' });
  if (cfg.BUILDER_BLOCKRAZOR_URL) {
    const auth = cfg.BLOCKRAZOR_AUTH?.trim();
    builders.push(
      auth
        ? { name: 'blockrazor', url: cfg.BUILDER_BLOCKRAZOR_URL, method: 'eth_sendPrivateTransaction', headers: { authorization: auth } }
        : { name: 'blockrazor', url: cfg.BUILDER_BLOCKRAZOR_URL, method: 'eth_sendRawTransaction' },
    );
  }
  if (cfg.BUILDER_BLOXROUTE_URL) {
    const auth = cfg.BLOXROUTE_AUTH?.trim();
    if (!auth) throw new Error('Invalid LIVE config: BLOXROUTE_AUTH is required with BUILDER_BLOXROUTE_URL (bsc_private_tx is Cloud-API only)');
    const mev = cfg.BLOXROUTE_MEV_BUILDERS.split(',').map((s) => s.trim()).filter(Boolean);
    if (mev.some((m) => !/^(bloxroute|all|48club|blockrazor|jetbldr|nodereal)$/.test(m))) throw new Error('Invalid LIVE config: BLOXROUTE_MEV_BUILDERS has an unknown builder');
    builders.push({ name: 'bloxroute', url: cfg.BUILDER_BLOXROUTE_URL, method: 'bsc_private_tx', headers: { authorization: auth }, ...(mev.length ? { mevBuilders: mev } : {}) });
  }
  for (const part of cfg.LIVE_EXTRA_BUILDERS.split(',').map((s) => s.trim()).filter(Boolean)) {
    const i = part.indexOf('=');
    const name = i > 0 ? part.slice(0, i) : '';
    const url = i > 0 ? part.slice(i + 1) : '';
    if (!/^[a-z0-9-]{1,20}$/i.test(name) || !z.string().url().safeParse(url).success) throw new Error('Invalid LIVE config: LIVE_EXTRA_BUILDERS must be name=url pairs');
    builders.push({ name, url, method: 'eth_sendRawTransaction' });
  }
  if (!builders.length) throw new Error('Invalid LIVE config: no builder endpoint (BUILDER_*_URL or LIVE_EXTRA_BUILDERS)');
  return { cfg, builders };
}
