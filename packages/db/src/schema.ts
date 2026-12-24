/** Drizzle mirror of migrations/*.sql. The SQL files are the source of truth; keep both in step. */
import {
  bigint, boolean, char, customType, datetime, decimal, double, index, int, mysqlEnum, mysqlTable, primaryKey, text, tinyint, uniqueIndex, varchar,
} from 'drizzle-orm/mysql-core';
import { sql } from 'drizzle-orm';

const dt = (name: string) => datetime(name, { mode: 'date', fsp: 3 });
const wei = (name: string) => decimal(name, { precision: 65, scale: 0 });

/**
 * MariaDB's JSON is an alias of LONGTEXT, so the driver returns a string and Drizzle's
 * built-in json() leaves it unparsed. This column parses on read and stringifies on write.
 */
const json = <T = unknown>(name: string) =>
  customType<{ data: T; driverData: string }>({
    dataType: () => 'json',
    toDriver: (v) => JSON.stringify(v),
    fromDriver: (v) => (typeof v === 'string' ? (JSON.parse(v) as T) : (v as T)),
  })(name);

export const launches = mysqlTable(
  'launches',
  {
    id: varchar('id', { length: 160 }).primaryKey(),
    chainId: int('chain_id', { unsigned: true }).notNull(),
    source: varchar('source', { length: 20 }).notNull(),
    token: char('token', { length: 42 }).notNull(),
    quote: char('quote', { length: 42 }).notNull(),
    pool: varchar('pool', { length: 66 }).notNull(),
    hooks: char('hooks', { length: 42 }),
    deployer: char('deployer', { length: 42 }),
    funder: char('funder', { length: 42 }),
    lpAdder: char('lp_adder', { length: 42 }),
    launcher: char('launcher', { length: 42 }),
    liquidityQuote: wei('liquidity_quote'),
    block: bigint('block', { mode: 'bigint', unsigned: true }),
    txHash: char('tx_hash', { length: 66 }),
    detectedAt: dt('detected_at').notNull(),
    raw: json('raw'),
  },
  (t) => [
    index('ix_launches_token').on(t.chainId, t.token),
    index('ix_launches_detected').on(t.detectedAt),
    index('ix_launches_deployer').on(t.deployer),
    index('ix_launches_funder').on(t.funder),
    index('ix_launches_launcher').on(t.launcher),
  ],
);

export const tokenOwnership = mysqlTable(
  'token_ownership',
  {
    chainId: int('chain_id', { unsigned: true }).notNull(),
    token: char('token', { length: 42 }).notNull(),
    status: mysqlEnum('status', ['renounced', 'owned', 'none', 'unknown']).notNull(),
    owner: char('owner', { length: 42 }),
    method: varchar('method', { length: 16 }),
    checkedAt: dt('checked_at').notNull(),
    renouncedAt: dt('renounced_at'),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.token] }), index('ix_ownership_status').on(t.status)],
);

/** Bytecode fingerprints of tokens whose pool was drained with the LP still in place (learned). */
export const scamCode = mysqlTable('scam_code', {
  codeHash: char('code_hash', { length: 66 }).primaryKey(),
  firstToken: char('first_token', { length: 42 }).notNull(),
  rugs: int('rugs').notNull(),
  firstSeen: dt('first_seen').notNull(),
  lastSeen: dt('last_seen').notNull(),
});

export const launchChecks = mysqlTable(
  'launch_checks',
  {
    launchId: varchar('launch_id', { length: 160 }).primaryKey().references(() => launches.id, { onDelete: 'cascade' }),
    chainId: int('chain_id', { unsigned: true }).notNull(),
    token: char('token', { length: 42 }).notNull(),
    checkedAt: dt('checked_at').notNull(),
    tokenName: varchar('token_name', { length: 64 }),
    tokenSymbol: varchar('token_symbol', { length: 32 }),
    tokenDecimals: tinyint('token_decimals', { unsigned: true }),
    nChecks: int('n_checks').notNull(),
    mintStatus: mysqlEnum('mint_status', ['yes', 'function', 'no', 'unknown']).notNull(),
    mintBy: char('mint_by', { length: 42 }),
    upgradeable: boolean('upgradeable'),
    lpStatus: mysqlEnum('lp_status', ['burned', 'locked', 'partly-locked', 'dev-held', 'moved', 'removed', 'drained', 'unknown']).notNull(),
    supplyForged: boolean('supply_forged'),
    codeHash: char('code_hash', { length: 66 }),
    knownScam: boolean('known_scam'),
    lpBurnedBps: int('lp_burned_bps'),
    lpLockedBps: int('lp_locked_bps'),
    lpDevBps: int('lp_dev_bps'),
    lpLocker: varchar('lp_locker', { length: 32 }),
    lpUnlockAt: dt('lp_unlock_at'),
    priceLaunch: double('price_launch'),
    priceNow: double('price_now'),
    priceMax: double('price_max'),
    mcapNow: double('mcap_now'),
    liqNow: double('liq_now'),
    liqMax: double('liq_max'),
  },
  (t) => [index('ix_checks_token').on(t.chainId, t.token), index('ix_checks_lp').on(t.lpStatus)],
);

export const verdicts = mysqlTable('verdicts', {
  launchId: varchar('launch_id', { length: 160 }).primaryKey().references(() => launches.id, { onDelete: 'cascade' }),
  pass: boolean('pass').notNull(),
  score: int('score').notNull(),
  hardFails: json<string[]>('hard_fails').notNull(),
  flags: json<string[]>('flags').notNull(),
  buyTaxBps: int('buy_tax_bps'),
  sellTaxBps: int('sell_tax_bps'),
  transferTaxBps: int('transfer_tax_bps'),
  sellOk: boolean('sell_ok'),
  latencyMs: int('latency_ms').notNull(),
  createdAt: dt('created_at').notNull().default(sql`CURRENT_TIMESTAMP(3)`),
});

export const orders = mysqlTable('orders', {
  id: char('id', { length: 36 }).primaryKey(),
  launchId: varchar('launch_id', { length: 160 }).references(() => launches.id, { onDelete: 'set null' }),
  mode: mysqlEnum('mode', ['PAPER', 'LIVE']).notNull(),
  side: mysqlEnum('side', ['buy', 'sell']).notNull(),
  token: char('token', { length: 42 }).notNull(),
  sizeQuote: wei('size_quote').notNull(),
  minOut: wei('min_out').notNull(),
  tip: wei('tip'),
  builders: json<string[]>('builders').notNull(),
  submitMode: varchar('submit_mode', { length: 20 }).notNull(),
  txHash: char('tx_hash', { length: 66 }),
  status: varchar('status', { length: 20 }).notNull(),
  sentAt: dt('sent_at'),
  includedBlock: bigint('included_block', { mode: 'bigint', unsigned: true }),
  inclusionMs: int('inclusion_ms'),
  stageNs: json<Record<string, string>>('stage_ns'),
  error: text('error'),
});

export const positions = mysqlTable('positions', {
  id: char('id', { length: 36 }).primaryKey(),
  launchId: varchar('launch_id', { length: 160 }),
  mode: mysqlEnum('mode', ['PAPER', 'LIVE']).notNull().default('PAPER'),
  profile: varchar('profile', { length: 16 }),
  /** scout positions: who sells (auto = the engine's scout exits, manual = the owner); null = the profile's exits */
  exitMode: mysqlEnum('exit_mode', ['manual', 'auto']),
  /** scout positions: bought by the owner (manual) or by Scout auto mode */
  entryTrigger: mysqlEnum('entry_trigger', ['manual', 'auto']),
  token: char('token', { length: 42 }).notNull(),
  symbol: varchar('symbol', { length: 32 }),
  pool: varchar('pool', { length: 66 }).notNull(),
  entryOrder: char('entry_order', { length: 36 }).notNull().references(() => orders.id),
  qty: wei('qty').notNull(),
  qtyOpen: wei('qty_open'),
  costQuote: wei('cost_quote').notNull(),
  gasQuote: wei('gas_quote'),
  proceedsQuote: wei('proceeds_quote'),
  status: mysqlEnum('status', ['open', 'closing', 'closed', 'trapped']).notNull(),
  buyTaxBps: int('buy_tax_bps'),
  sellTaxBps: int('sell_tax_bps'),
  entryQuoteReserve: wei('entry_quote_reserve'),
  lastMultiple: double('last_multiple'),
  peakMultiple: double('peak_multiple'),
  rungsHit: int('rungs_hit'),
  exitReason: varchar('exit_reason', { length: 160 }),
  updatedAt: dt('updated_at'),
  tpPlan: json('tp_plan'),
  slPct: decimal('sl_pct', { precision: 7, scale: 4 }),
  openedAt: dt('opened_at').notNull(),
  closedAt: dt('closed_at'),
  realizedPnl: wei('realized_pnl'),
});

export const trades = mysqlTable('trades', {
  id: char('id', { length: 36 }).primaryKey(),
  positionId: char('position_id', { length: 36 }).notNull().references(() => positions.id, { onDelete: 'cascade' }),
  side: mysqlEnum('side', ['buy', 'sell']).notNull(),
  qty: wei('qty').notNull(),
  quoteAmt: wei('quote_amt').notNull(),
  gasQuote: wei('gas_quote'),
  price: decimal('price', { precision: 38, scale: 18 }).notNull(),
  multiple: double('multiple'),
  txHash: char('tx_hash', { length: 66 }),
  block: bigint('block', { mode: 'bigint', unsigned: true }),
  reason: varchar('reason', { length: 40 }).notNull(),
  detail: varchar('detail', { length: 160 }),
  createdAt: dt('created_at').notNull().default(sql`CURRENT_TIMESTAMP(3)`),
});

export const deployers = mysqlTable('deployers', {
  address: char('address', { length: 42 }).primaryKey(),
  firstSeen: dt('first_seen').notNull(),
  launches: int('launches', { unsigned: true }).notNull().default(0),
  rugs: int('rugs', { unsigned: true }).notNull().default(0),
  flagged: boolean('flagged').notNull().default(false),
  notes: text('notes'),
});

export const blacklist = mysqlTable(
  'blacklist',
  {
    address: char('address', { length: 42 }).notNull(),
    kind: mysqlEnum('kind', ['token', 'deployer', 'funder']).notNull(),
    reason: varchar('reason', { length: 255 }).notNull(),
    createdAt: dt('created_at').notNull().default(sql`CURRENT_TIMESTAMP(3)`),
  },
  (t) => [primaryKey({ columns: [t.address, t.kind] })],
);

export const config = mysqlTable('config', {
  key: varchar('key', { length: 80 }).primaryKey(),
  value: json('value').notNull(),
  updatedBy: varchar('updated_by', { length: 80 }).notNull(),
  updatedAt: dt('updated_at').notNull().default(sql`CURRENT_TIMESTAMP(3)`),
});

export const configAudit = mysqlTable('config_audit', {
  id: bigint('id', { mode: 'bigint', unsigned: true }).autoincrement().primaryKey(),
  key: varchar('key', { length: 80 }).notNull(),
  oldValue: json('old_value'),
  newValue: json('new_value').notNull(),
  changedBy: varchar('changed_by', { length: 80 }).notNull(),
  changedAt: dt('changed_at').notNull().default(sql`CURRENT_TIMESTAMP(3)`),
});

export const builderStats = mysqlTable(
  'builder_stats',
  {
    builder: varchar('builder', { length: 40 }).notNull(),
    windowStart: dt('window_start').notNull(),
    sent: int('sent', { unsigned: true }).notNull().default(0),
    included: int('included', { unsigned: true }).notNull().default(0),
    p50Ms: int('p50_ms'),
    p95Ms: int('p95_ms'),
  },
  (t) => [primaryKey({ columns: [t.builder, t.windowStart] })],
);

/** Patterns and wallets we never trade (migrations/008-red-flags.sql). */
export const RED_FLAG_KINDS = ['suffix', 'code', 'launcher', 'wallet', 'token', 'name'] as const;
export const redFlags = mysqlTable(
  'red_flags',
  {
    id: int('id', { unsigned: true }).autoincrement().primaryKey(),
    kind: mysqlEnum('kind', RED_FLAG_KINDS).notNull(),
    value: varchar('value', { length: 66 }).notNull(),
    reason: varchar('reason', { length: 255 }).notNull(),
    source: mysqlEnum('source', ['manual', 'auto', 'study']).notNull().default('manual'),
    enabled: boolean('enabled').notNull().default(true),
    hits: int('hits', { unsigned: true }).notNull().default(0),
    lastHit: dt('last_hit'),
    createdBy: varchar('created_by', { length: 80 }).notNull().default('system'),
    createdAt: dt('created_at').notNull().default(sql`CURRENT_TIMESTAMP(3)`),
  },
  (t) => [uniqueIndex('uq_red_flags').on(t.kind, t.value), index('ix_red_flags_source').on(t.source)],
);

export const sellProbes = mysqlTable(
  'sell_probes',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
    launchId: varchar('launch_id', { length: 160 }).notNull(),
    token: char('token', { length: 42 }).notNull(),
    block: bigint('block', { mode: 'bigint', unsigned: true }),
    heldMs: int('held_ms', { unsigned: true }).notNull(),
    kind: mysqlEnum('kind', ['sell-sim', 'emergency']).notNull(),
    ok: boolean('ok').notNull(),
    stage: varchar('stage', { length: 16 }),
    detail: varchar('detail', { length: 160 }),
    sellTaxBps: int('sell_tax_bps'),
    multiple: double('multiple'),
    peak: double('peak'),
    createdAt: dt('created_at').notNull(),
  },
  (t) => [index('ix_probes_launch').on(t.launchId, t.createdAt), index('ix_probes_at').on(t.createdAt)],
);

export const riskFeatures = mysqlTable(
  'risk_features',
  {
    launchId: varchar('launch_id', { length: 160 }).primaryKey(),
    token: char('token', { length: 42 }).notNull(),
    source: mysqlEnum('source', ['live', 'backfill']).notNull(),
    atBlock: bigint('at_block', { mode: 'bigint', unsigned: true }),
    score: tinyint('score', { unsigned: true }).notNull(),
    marks: json<string[]>('marks').notNull(),
    holders: int('holders', { unsigned: true }),
    top1Bps: int('top1_bps', { unsigned: true }),
    top10Bps: int('top10_bps', { unsigned: true }),
    insiderBps: int('insider_bps', { unsigned: true }),
    earlyBps: int('early_bps', { unsigned: true }),
    sameBlockBuyers: int('same_block_buyers', { unsigned: true }),
    first3Buyers: int('first3_buyers', { unsigned: true }),
    codeSize: int('code_size', { unsigned: true }),
    transferTaxBps: int('transfer_tax_bps', { unsigned: true }),
    bigSellOk: boolean('big_sell_ok'),
    bigSellTaxBps: int('big_sell_tax_bps', { unsigned: true }),
    latencyMs: int('latency_ms', { unsigned: true }).notNull(),
    features: json('features').notNull(),
    createdAt: dt('created_at').notNull(),
  },
  (t) => [index('ix_risk_at').on(t.createdAt), index('ix_risk_score').on(t.score)],
);

/** Scout tokens (migrations/012-scout.sql, docs/scout.md). */
export const SCOUT_STATUS = ['watching', 'passing', 'failed', 'removed'] as const;
export const scoutTokens = mysqlTable(
  'scout_tokens',
  {
    chainId: int('chain_id', { unsigned: true }).notNull(),
    token: char('token', { length: 42 }).notNull(),
    pair: char('pair', { length: 42 }),
    source: mysqlEnum('source', ['ours', 'dexscreener', 'geckoterminal']).notNull(),
    launchId: varchar('launch_id', { length: 160 }),
    name: varchar('name', { length: 64 }),
    symbol: varchar('symbol', { length: 32 }),
    pairCreatedAt: dt('pair_created_at'),
    status: mysqlEnum('status', SCOUT_STATUS).notNull().default('watching'),
    failedGate: varchar('failed_gate', { length: 32 }),
    failReason: varchar('fail_reason', { length: 160 }),
    failStreak: int('fail_streak', { unsigned: true }).notNull().default(0),
    rugged: boolean('rugged').notNull().default(false),
    score: tinyint('score', { unsigned: true }),
    gates: json('gates'),
    links: json('links'),
    /** owner found the face by hand (migration 014): {url, kind, note, by, at} */
    faceManual: json('face_manual'),
    liqUsd: double('liq_usd'),
    vol24Usd: double('vol24_usd'),
    priceUsd: double('price_usd'),
    mcapUsd: double('mcap_usd'),
    holders: int('holders', { unsigned: true }),
    autoBought: boolean('auto_bought').notNull().default(false),
    firstSeen: dt('first_seen').notNull(),
    checkedAt: dt('checked_at'),
    passedAt: dt('passed_at'),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.token] }), index('ix_scout_status').on(t.status, t.checkedAt)],
);

export const scoutChecks = mysqlTable(
  'scout_checks',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
    chainId: int('chain_id', { unsigned: true }).notNull(),
    token: char('token', { length: 42 }).notNull(),
    status: mysqlEnum('status', SCOUT_STATUS).notNull(),
    failedGate: varchar('failed_gate', { length: 32 }),
    liqUsd: double('liq_usd'),
    vol24Usd: double('vol24_usd'),
    priceUsd: double('price_usd'),
    holders: int('holders', { unsigned: true }),
    top10Bps: int('top10_bps', { unsigned: true }),
    createdAt: dt('created_at').notNull(),
  },
  (t) => [index('ix_scout_checks_token').on(t.chainId, t.token, t.createdAt)],
);

export const scoutResearch = mysqlTable(
  'scout_research',
  {
    id: bigint('id', { mode: 'number', unsigned: true }).autoincrement().primaryKey(),
    chainId: int('chain_id', { unsigned: true }).notNull(),
    token: char('token', { length: 42 }).notNull(),
    model: varchar('model', { length: 48 }).notNull(),
    rating: mysqlEnum('rating', ['legit', 'unclear', 'avoid']).notNull(),
    summary: varchar('summary', { length: 600 }).notNull(),
    report: text('report').notNull(),
    sources: json<string[]>('sources').notNull(),
    costUsd: double('cost_usd'),
    requestedBy: varchar('requested_by', { length: 80 }).notNull(),
    createdAt: dt('created_at').notNull(),
  },
  (t) => [index('ix_scout_research_token').on(t.chainId, t.token, t.createdAt)],
);

/** EarlyBird executor events (migrations/015-eb-events.sql). */
export const ebEvents = mysqlTable(
  'eb_events',
  {
    chainId: int('chain_id', { unsigned: true }).notNull(),
    block: bigint('block', { mode: 'bigint', unsigned: true }).notNull(),
    logIndex: int('log_index', { unsigned: true }).notNull(),
    executor: char('executor', { length: 42 }).notNull(),
    txHash: char('tx_hash', { length: 66 }).notNull(),
    event: varchar('event', { length: 40 }).notNull(),
    user: char('user', { length: 42 }),
    lotId: bigint('lot_id', { mode: 'bigint', unsigned: true }),
    token: char('token', { length: 42 }),
    args: json<Record<string, string | boolean | number>>('args').notNull(),
    indexedAt: dt('indexed_at').notNull().default(sql`CURRENT_TIMESTAMP(3)`),
  },
  (t) => [primaryKey({ columns: [t.chainId, t.block, t.logIndex] }), index('eb_events_user').on(t.executor, t.user, t.block), index('eb_events_lot').on(t.executor, t.lotId)],
);
