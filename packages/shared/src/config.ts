import { z } from 'zod';

const bool = (def: boolean) =>
  z
    .enum(['true', 'false', '1', '0', ''])
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : v === 'true' || v === '1'));

const optionalUrl = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() !== '' && !/^(wss?|https?):\/\/(\.\.\.)?$/.test(v) ? v.trim() : undefined))
  .pipe(z.string().url().optional());

const num = (def: number) => z.coerce.number().positive().default(def);

/** Engine/runtime config parsed from env. Secrets (keystore, passphrases) are never part of this. */
export const configSchema = z.object({
  MODE: z.enum(['PAPER', 'LIVE']).default('PAPER'),
  CHAIN_ID: z.coerce.number().int().positive().default(56),
  NODE_WS_URL: optionalUrl,
  NODE_HTTP_URL: optionalUrl,
  FALLBACK_RPC_URL: optionalUrl,
  REDIS_URL: optionalUrl,
  /** Head-lag threshold (blocks) that pauses entries, spec §7.8. */
  /** Per-request RPC timeout. Own node: ~1000. Public RPC from the NAS needs more (slow DNS). */
  RPC_TIMEOUT_MS: z.coerce.number().int().positive().default(8000),
  MAX_NODE_LAG_BLOCKS: z.coerce.number().int().nonnegative().default(2),
  MAX_BNB_PER_TRADE: num(0.1),
  MAX_OPEN_POSITIONS: num(5),
  MAX_DAILY_SPEND_BNB: num(1),
  MAX_DAILY_LOSS_BNB: num(0.5),
  // ---- Phase 5 paper trading (strategy + exits) ----
  /** BNB per paper buy. Tiny on purpose while the strategy is unproven. */
  PAPER_SIZE_BNB: num(0.0004),
  /** Only enter launches younger than this. */
  ENTRY_MAX_AGE_SEC: num(600),
  /** Skip if the price already ran past this multiple of the launch price. */
  ENTRY_MAX_RUNUP: num(3),
  /**
   * Sniper-bait gate (apps/engine/src/risk/poolFlow.ts, 2026-12-08): independent buyers the pool needs before
   * we enter (0 = off). Bait pools pull the LP ~35 blocks after the first outside buy.
   */
  ENTRY_MIN_BUYERS: z.coerce.number().int().min(0).max(50).default(3),
  /** a buy smaller than this (BNB) doesn't count as a buyer (the bait network's dust "activity" swaps) */
  ENTRY_MIN_BUYER_BNB: z.coerce.number().nonnegative().default(0.005),
  /** honest paper: an entry as the first outside buyer is booked as an LP pull this many blocks later (0 = off) */
  BAIT_PULL_BLOCKS: z.coerce.number().int().min(0).default(35),
  /** learn bait wallets: a LIVE buy pulled within this many blocks with no other buyer flags the pool's swappers (0 = off) */
  BAIT_LEARN_WITHIN_BLOCKS: z.coerce.number().int().min(0).default(60),
  MAX_BUY_TAX_BPS: num(1000),
  MAX_SELL_TAX_BPS: num(1000),
  MAX_ROUND_TRIP_BPS: num(2500),
  /** Entry filter (real book + shadow lanes): refuse any token whose sim shows a buy / sell tax above this.
   *  0 = tax-free tokens only. The MAX_*_TAX_BPS above stay the executor's on-chain and exit limits. */
  ENTRY_MAX_BUY_TAX_BPS: z.coerce.number().int().nonnegative().default(0),
  ENTRY_MAX_SELL_TAX_BPS: z.coerce.number().int().nonnegative().default(0),
  /** TP ladder: "multiple:fraction-of-original" pairs; the rest trails. */
  TP_LADDER: z.string().default('2:0.5,4:0.25'),
  STOP_LOSS_PCT: num(35),
  TRAIL_PCT: num(30),
  MAX_HOLD_MIN: num(60),
  /** Emergency exit: quote reserve down this % in one block, or this % below entry. */
  EMERGENCY_BLOCK_DROP_PCT: num(30),
  EMERGENCY_FROM_ENTRY_PCT: num(50),
  TRAPPED_STREAK_PAUSE: num(3),
  /** Re-simulate each held token's sell this often (shared across lanes) and record it in sell_probes. */
  SELL_PROBE_MS: num(5000),
  /** Retry TRAPPED positions whose token sells again (positions/recovery.ts): check interval, window, minimum pool. */
  TRAP_RECOVERY: bool(true),
  TRAP_RECOVERY_EVERY_MS: num(120_000),
  TRAP_RECOVERY_WINDOW_HOURS: num(24),
  /** Scout positions: failed sell sims in a row before TRAPPED (one glitch is not a trap) */
  SCOUT_TRAP_AFTER_FAILS: num(3),
  /** LIVE trapped positions are kept longer (timed holder locks, e.g. setLock ~42 h): days */
  TRAP_RECOVERY_LIVE_WINDOW_DAYS: num(14),
  TRAP_RECOVERY_MIN_POOL_BNB: z.coerce.number().nonnegative().default(0.5),
  /** Shadow lanes: paper what-ifs on launches the real rules skip (DB only, no alerts). */
  SHADOW_LANES: bool(true),
  /** RPC for the origin trace (creator / funder / launcher): needs eth_getLogs ranges + ~10k blocks of state. */
  ORIGIN_RPC_URL: z.string().url().default('https://bsc-rpc.publicnode.com'),
  /** How long an entry waits for the origin trace before going ahead without it. */
  ORIGIN_WAIT_MS: num(3000),
  /** Wallets with more txs than this are never auto-flagged as funders (exchanges, routers). */
  RED_FLAG_MAX_FUNDER_NONCE: num(5000),
  /** Auto-flag the symbol of a token that TRAPPED a position (catches a copycat series). Off: those series still paid on average. */
  RED_FLAG_LEARN_NAMES: bool(false),
  /** a TRAPPED token whose code still refuses a fresh wallet's sell: flag that bytecode (same template, new wallet) */
  RED_FLAG_LEARN_CODE: bool(true),
  /** learn address-suffix flags from our own losses (net loss + many trapped tokens), checked hourly */
  RED_FLAG_LEARN_SUFFIX: bool(true),
  RED_FLAG_SUFFIX_DAYS: num(7),
  /** distinct tokens a suffix needs before it can be judged */
  RED_FLAG_SUFFIX_MIN_TOKENS: num(20),
  /** share of its tokens that trapped a position, in % */
  RED_FLAG_SUFFIX_MIN_TRAPPED_PCT: num(25),
  /** contract source not verified on BscScan = red flag (needs BSCSCAN_API_KEY; API errors never block) */
  RED_FLAG_UNVERIFIED: bool(true),
  /** Red flags block entries. false = flags are still matched, logged, counted and learned, but nothing is
   *  blocked and entries do not wait for the origin trace (docs/exit-sweep.md, 2026-12-06 test). */
  RED_FLAGS_ENFORCE: bool(true),
  /** false = flags refuse only the real book (paper + LIVE); shadow lanes keep trading flagged launches */
  RED_FLAGS_SHADOW: bool(true),
  /** Phase 4 risk features (risk/features.ts): holders at entry, bytecode powers, transfer tax / large-size sim, score; recorded per launch. */
  RISK_FEATURES: bool(true),
  /** Score marks that refuse the real book and the shadow-lp-risk lane (comma list, e.g. "bundled>=3,big-sell-fail"); empty = measure only. */
  RISK_RULES: z.string().default(''),
  /** How long an entry waits for the risk features when RISK_RULES is set (missing features never block). */
  RISK_WAIT_MS: num(3000),
  /** Size of the large-size buy/sell sim (max-tx / size-dependent tax traps). */
  RISK_BIG_BNB: z.coerce.number().positive().default(0.05),
  // ---- Scout tokens (docs/scout.md): 48 h+ tokens that keep passing the Scout standard ----
  SCOUT: bool(true),
  /** Candidate age window since the LP add, hours. */
  /** GeckoTerminal as a BSC token source (busiest PancakeSwap V2 / WBNB pools), pages of 20 per refresh */
  SCOUT_GECKO: bool(true),
  /** GoPlus top holders: the Scout top-10 share when GeckoTerminal has no breakdown (2026-12-08) */
  SCOUT_GOPLUS: bool(true),
  /** Buy timing (2026-12-08): auto buys wait for a bullish 4 h candle. closed = last finished candle, current = forming one, off */
  SCOUT_CANDLE_4H: z.enum(['closed', 'current', 'off']).default('closed'),
  SCOUT_GECKO_PAGES: z.coerce.number().int().min(1).max(10).default(10),
  SCOUT_MIN_AGE_H: num(48),
  SCOUT_MAX_AGE_D: num(30),
  /** Pool: liquidity floor (USD) and the share of its peak it must keep. */
  /** 10k (was 20k, 2026-12-08); candidates are picked up from half of it */
  SCOUT_MIN_LIQ_USD: num(10_000),
  SCOUT_MIN_LIQ_OF_PEAK: z.coerce.number().min(0).max(1).default(0.5),
  /** LP: burned + locked share (V2) and how long a lock must still run, days. */
  SCOUT_MIN_LP_SAFE_BPS: num(8000),
  SCOUT_MIN_LOCK_DAYS: num(30),
  /** Taxes, each (bps). */
  SCOUT_MAX_TAX_BPS: num(500),
  /** Holders: count, top-10 share (bps, pool / burn / locker excluded), creator / LP adder / funder share. */
  /** 150 (was 300, 2026-12-08): a floor against few-wallet tokens; concentration (top-10 / insiders) is the real test */
  SCOUT_MIN_HOLDERS: num(150),
  SCOUT_MAX_TOP10_BPS: num(3500),
  SCOUT_MAX_INSIDER_BPS: num(500),
  /** Trading: 24 h volume (USD), trades, buy share of trades, max drawdown from the all-time high. */
  SCOUT_MIN_VOL24_USD: num(10_000),
  SCOUT_MIN_TXNS24: num(100),
  SCOUT_MIN_BUY_SHARE: z.coerce.number().min(0).max(1).default(0.4),
  SCOUT_MAX_DRAWDOWN: z.coerce.number().min(0).max(1).default(0.85),
  /** Re-check periods, minutes (candidates / passing tokens). */
  SCOUT_CHECK_MIN: num(30),
  SCOUT_PASSING_CHECK_MIN: num(15),
  /** Failed checks in a row before a token is removed. */
  SCOUT_REMOVE_AFTER: num(3),
  /** Manual buy size cap (BNB); MAX_BNB_PER_TRADE still applies. */
  SCOUT_MAX_BNB: num(0.01),
  /** Auto mode: buy size, open scout positions cap, and whether a "legit" research rating is needed first. */
  SCOUT_AUTOBUY_BNB: num(0.005),
  SCOUT_MAX_OPEN: num(3),
  SCOUT_AUTOBUY_NEED_RESEARCH: bool(false),
  /** Auto-mode exits: TP ladder, trailing after the first rung, stop-loss, sell when the token fails the standard N checks in a row (0 = never). */
  SCOUT_TP_LADDER: z.string().default('2:0.5,4:0.25'),
  SCOUT_TRAIL_PCT: num(30),
  SCOUT_SL_PCT: num(40),
  SCOUT_EXIT_ON_FAIL: z.coerce.number().int().nonnegative().default(2),
  /** Emergency for every scout position: pool BNB this far below entry (long holds: wider than the sniper's). */
  SCOUT_EMERGENCY_FROM_ENTRY_PCT: num(70),
  /** Claude research reports per day (cost cap). */
  SCOUT_RESEARCH_PER_DAY: z.coerce.number().int().nonnegative().default(20),
  SCOUT_RESEARCH_MODEL: z.string().default('claude-sonnet-5-5'),
  /** Comma list of entry reasons the real book ignores (paper and LIVE). Empty = Safe/Relaxed rules only. */
  REAL_IGNORE_REASONS: z.string().default(''),
  SHADOW_MAX_OPEN: num(30),
  HOT_WALLET_FLOAT_BNB: num(2),
  LOG_EVERY_HEAD: bool(false),
  /** Add V2 Swap to the log subscription so publicnode delivers it (see main.ts). */
  LOG_CARRIER_TOPIC: bool(true),
  /** Spec 7.1 min liquidity gate, BNB-equivalent. */
  MIN_LIQUIDITY_BNB: z.coerce.number().nonnegative().default(3),
  /** Scan every block's txs for enableTrading()-style calls (one full-block fetch per head). */
  DISCOVERY_TRADING_ENABLED: bool(true),
  /** NDJSON launch feed directory (git-ignored). */
  FEED_DIR: z.string().default('data/feed'),
  /** Resubscribe logs when none arrive for this long while heads do. */
  LOG_SILENCE_SECONDS: z.coerce.number().int().positive().default(60),
  /** Exit (Docker restarts us) when no new head arrives for this long: a dead WS that never reconnects. 0 = off. */
  HEAD_STALL_SECONDS: z.coerce.number().int().nonnegative().default(90),
  /** Seconds between head summaries (p50/p95, node delta). */
  HEAD_SUMMARY_SECONDS: z.coerce.number().int().positive().default(30),
  /** Stop after N seconds (0 = run forever). For smoke tests. */
  RUN_SECONDS: z.coerce.number().int().nonnegative().default(0),
});

export type Config = z.infer<typeof configSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    // Report field names only: values may be secrets.
    const fields = parsed.error.issues.map((i) => `${i.path.join('.')} (${i.code})`).join('; ');
    throw new Error(`Invalid config: ${fields}`);
  }
  const cfg = parsed.data;
  if (!cfg.NODE_WS_URL && !cfg.NODE_HTTP_URL && !cfg.FALLBACK_RPC_URL) {
    throw new Error('Invalid config: set at least one of NODE_WS_URL, NODE_HTTP_URL, FALLBACK_RPC_URL');
  }
  return cfg;
}

/** Shared MariaDB credentials (DEV_DB_* from `make db-create PROJECT=earlybird`). */
export const dbConfigSchema = z.object({
  DEV_DB_HOST: z.string().min(1),
  DEV_DB_PORT: z.coerce.number().int().positive().default(3306),
  DEV_DB_NAME: z.string().min(1),
  DEV_DB_USER: z.string().min(1),
  DEV_DB_PASSWORD: z.string().min(1),
});
export type DbConfig = z.infer<typeof dbConfigSchema>;

export function loadDbConfig(env: NodeJS.ProcessEnv = process.env): DbConfig {
  const parsed = dbConfigSchema.safeParse(env);
  if (!parsed.success) {
    const fields = parsed.error.issues.map((i) => i.path.join('.')).join(', ');
    throw new Error(`Missing/invalid DB config: ${fields} (run: cd ../../mariadb && make db-create PROJECT=earlybird)`);
  }
  return parsed.data;
}
