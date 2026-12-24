// Typed client for apps/api (proxied at /api in dev and preview).

export type LaunchSource =
  | 'v2' | 'v3' | 'infinity-cl' | 'infinity-bin' | 'fourmeme-grad' | 'flap-grad' | 'trading-enabled' | 'mempool';

export type Launch = {
  id: string;
  chainId: number;
  source: LaunchSource;
  token: string;
  quote: string;
  pool: string;
  hooks: string | null;
  deployer: string | null;
  funder?: string | null;
  lpAdder?: string | null;
  launcher?: string | null;
  liquidityQuote: string | null;
  block: string | null;
  txHash: string | null;
  detectedAt: string;
  notes: string[];
  /** null until the engine's first owner() check lands (usually within a second). */
  ownership: Ownership | null;
  /** Mint / LP / price snapshot, refreshed over the first hour. null until the first check. */
  checks: Checks | null;
};

export type SafetyFilter = 'safe' | 'risky' | 'rugged' | 'pending';

export type Checks = {
  /** Token metadata as the contract reports it (untrusted text, already stripped of control characters). */
  name: string | null;
  symbol: string | null;
  decimals: number | null;
  checkedAt: string;
  n: number;
  mint: 'yes' | 'function' | 'no' | 'unknown';
  mintBy: string | null;
  upgradeable: boolean | null;
  lp: 'burned' | 'locked' | 'partly-locked' | 'dev-held' | 'moved' | 'removed' | 'drained' | 'unknown';
  /** The pool held more tokens than the total supply (forged balances). */
  supplyForged: boolean | null;
  /** Same bytecode as a token whose pool was drained earlier. */
  knownScam: boolean | null;
  lpBurnedBps: number | null;
  lpLockedBps: number | null;
  lpDevBps: number | null;
  lpLocker: string | null;
  lpUnlockAt: string | null;
  /** Quote units per whole token. */
  priceLaunch: number | null;
  priceNow: number | null;
  priceMax: number | null;
  mcapNow: number | null;
  liqNow: number | null;
  liqMax: number | null;
};

export type OwnershipStatus = 'renounced' | 'owned' | 'none' | 'unknown';
/** `ownerless` = renounced or no owner getter; `pending` = not checked yet. */
export type OwnershipFilter = OwnershipStatus | 'ownerless' | 'pending';

export type Ownership = {
  status: OwnershipStatus;
  owner: string | null;
  method: string | null;
  checkedAt: string;
  renouncedAt: string | null;
};

export type EngineHealth = {
  mode: 'PAPER' | 'LIVE';
  chainId: number;
  head: string | null;
  headAgeMs: number | null;
  lagP50: number | null;
  lagP95: number | null;
  missed: number;
  entries: 'allowed' | 'paused';
  pausedFor: string[];
  launches: Partial<Record<LaunchSource, number>>;
  logs: number;
  bnbUsd: number;
  startedAt: number;
  at: number;
  live?: LiveStatus;
};

export type BuilderSummary = { sent: number; acceptPct: number; firstPct: number; p50: number | null; p95: number | null; lastError: string | null };
export type LiveStatus = {
  configured: boolean;
  ready: boolean;
  armed: boolean;
  armedBy: string | null;
  armedAt: number | null;
  /** each book's arm (engines from 2026-12-08 on) */
  books?: Partial<Record<LiveBook, BookArm>>;
  reason: string | null;
  hot: string | null;
  executor: string | null;
  sizeBnb: number | null;
  hotBalanceBnb: number | null;
  /** cold wallet (profits / executor withdraw target); absent on engines older than 2026-12-06 */
  cold?: string | null;
  coldBalanceBnb?: number | null;
  reserveBnb?: number | null;
  builders: Record<string, BuilderSummary>;
  /** what the executor contract holds (engines from 2026-12-17 on) */
  assets?: ContractAssets | null;
};

export type ContractAssets = {
  bnb: number;
  usdt: number;
  claimableUsdt: number;
  openLots: number;
  lotCount: number;
  paused: boolean;
  feePerTradeBnb: number;
  maxFeePerTradeBnb: number;
  owner: string;
  readAt: number;
};

export type SweepBody = { asset: 'bnb'; amount: string } | { asset: 'token'; token: string; amount: string };

export type Health = { api: boolean; db: boolean; redis: boolean; engine: EngineHealth | null; at: number };

export type Stats = { lastHour: Partial<Record<LaunchSource, number>>; last24h: Partial<Record<LaunchSource, number>> };

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

async function get<T>(path: string): Promise<T> {
  const r = await fetch(`/api${path}`, { headers: { accept: 'application/json' } });
  if (!r.ok) {
    let msg = `${r.status}`;
    try {
      msg = ((await r.json()) as { error?: string }).error ?? msg;
    } catch {
      /* not json */
    }
    throw new ApiError(r.status, msg);
  }
  return (await r.json()) as T;
}

/** Dashboard control token (API_TOKEN), kept in this browser only. */
const TOKEN_KEY = 'lh:apiToken';
export const controlToken = {
  get: (): string => localStorage.getItem(TOKEN_KEY) ?? '',
  set: (t: string) => (t ? localStorage.setItem(TOKEN_KEY, t) : localStorage.removeItem(TOKEN_KEY)),
};

async function post<T>(path: string, body?: unknown, method = 'POST'): Promise<T> {
  const t = controlToken.get();
  const r = await fetch(`/api${path}`, {
    method,
    headers: { accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...(t ? { authorization: `Bearer ${t}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const j = (await r.json().catch(() => ({}))) as T & { error?: string; message?: string };
  if (!r.ok) throw new ApiError(r.status, j.error ?? j.message ?? String(r.status));
  return j;
}

export type FlagKind = 'suffix' | 'code' | 'launcher' | 'wallet' | 'token' | 'name';
export type RedFlag = {
  id: number;
  kind: FlagKind;
  value: string;
  reason: string;
  source: 'manual' | 'auto' | 'study';
  enabled: boolean;
  hits: number;
  lastHit: string | null;
  createdAt: string;
  /** what it catches among the recorded launches of the window */
  launches: number;
  bad: number;
  trapped: number;
  entered: number;
  avgRoi: number | null;
};
export type FlagMatch = {
  id: string; token: string; symbol: string | null; detected: string; lp: string | null; code: string | null;
  creator: string | null; funder: string | null; adder: string | null; launcher: string | null; trapped: boolean; bad: boolean; roi: number | null;
};

export type BookArm = { armed: boolean; by: string | null; at: number | null };
/** sniper = the live feed's real book; scout = Scout buys. Each is armed LIVE on its own. */
export type LiveBook = 'sniper' | 'scout';
export const LIVE_BOOK_LABEL: Record<LiveBook, string> = { sniper: 'Live feed', scout: 'Scout' };
/** `live` = the sniper book (older APIs answer only that); `books` = each book's arm */
/** Demo mode: the shadow lanes that can stand in for the real book (@lh/shared demo.ts), default first. */
export type DemoLane = 'shadow-lp-fast' | 'shadow-lp' | 'shadow-open' | 'shadow-be-trail' | 'shadow-2x-trail';
export const DEMO_LANE_LABEL: Record<DemoLane, string> = {
  'shadow-lp-fast': 'Sell all at 3x, 10 min max',
  'shadow-lp': 'Bot exit settings (.env)',
  'shadow-open': 'Bot exit settings, looser entry rules',
  'shadow-be-trail': 'Half at break-even, trail 10%',
  'shadow-2x-trail': 'Half at 2x, trail 10%',
};
export type Control = { kill: boolean | null; controlEnabled: boolean; live?: BookArm; books?: Partial<Record<LiveBook, BookArm>>; demo?: { lane: DemoLane; by: string; at: number } | null };
export type BuilderTotal = { builder: string; sent: number; included: number; includedPct: number | null; p50Ms: number | null; p95Ms: number | null; worstHourP95Ms: number | null };
export type BuildersReport = { hours: number; builders: BuilderTotal[]; hourly: { builder: string; windowStart: string; sent: number; included: number; p50Ms: number | null; p95Ms: number | null }[] };
export type LiveSell = {
  id: string; positionId: string | null; symbol: string | null; token: string; attempt: number | null; reason: string | null; emergency: boolean;
  status: 'filled' | 'reverted' | 'dropped' | 'refused' | 'send-failed' | string;
  expectedBnb: number | null; minOutBnb: number | null; gotBnb: number | null; txHash: string | null; block: string | null; inclusionMs: number | null; builder: string | null; error: string | null; at: string | null;
};
export type CommandResult = { id: string; ok: boolean; message: string; at: number };

export type Position = {
  /** website / X / Telegram when the token was scouted, and always a DexScreener chart link */
  links?: { websites: string[]; x: string[]; telegram: string[]; dexscreener: string };
  /** LIVE only: the entry buy tx and every sell tx, oldest first */
  entryTx?: string | null;
  exitTxs?: string[];
  id: string;
  launchId: string | null;
  mode: 'PAPER' | 'LIVE';
  profile: string | null;
  token: string;
  symbol: string | null;
  pool: string;
  status: 'open' | 'closing' | 'closed' | 'trapped';
  costBnb: number;
  gasBnb: number;
  proceedsBnb: number;
  /** Realized for closed; open = proceeds so far + mark of open tokens − cost − gas. */
  pnlBnb: number;
  pnlPct: number;
  openFraction: number;
  buyTaxBps: number | null;
  sellTaxBps: number | null;
  lastMultiple: number | null;
  peakMultiple: number | null;
  rungsHit: number;
  exitReason: string | null;
  /** Scout positions: manual = only emergency exits run; auto = TP ladder / trail / SL too */
  exitMode?: 'manual' | 'auto' | null;
  entryTrigger?: 'manual' | 'auto' | null;
  /** Scout positions: the owner's own sell orders */
  sellOrders?: SellOrder[];
  /** last pool price of one token in USD (live updates) */
  priceUsd?: number | null;
  openedAt: string;
  closedAt: string | null;
  updatedAt: string | null;
};

export type ScoutStatus = 'passing' | 'watching' | 'failed' | 'removed';
export type ScoutGate = { id: string; pass: boolean | null; value: string; reason?: string };
export type ScoutLinks = { websites: string[]; x: string[]; telegram: string[]; other: string[]; dexscreener: string | null };
export type ScoutRating = 'legit' | 'unclear' | 'avoid';
export type TrendCandle = { openAt: number; open: number; close: number; pct: number; bullish: boolean; forming: boolean; volUsd: number };
export type Candle4h = { mode: 'closed' | 'current'; openAt: number | null; open: number | null; close: number | null; pct: number | null; bullish: boolean; reason: string | null };
export type ScoutTrend = { mode: 'closed' | 'current' | 'off'; candles: TrendCandle[]; closed: Candle4h; current: Candle4h };
export type ScoutToken = {
  chainId: number; token: string; pair: string | null; source: 'ours' | 'dexscreener' | 'geckoterminal'; launchId: string | null;
  name: string | null; symbol: string | null; pairCreatedAt: string | null; status: ScoutStatus;
  failedGate: string | null; failReason: string | null; failStreak: number; rugged: boolean; score: number | null;
  gates: ScoutGate[] | null; links: ScoutLinks | null;
  liqUsd: number | null; vol24Usd: number | null; priceUsd: number | null; mcapUsd: number | null; holders: number | null;
  autoBought: boolean; firstSeen: string; checkedAt: string | null; passedAt: string | null;
  research?: ScoutRating | null; positionId?: string | null;
  /** "Face found": a link the owner found by hand */
  faceManual?: ScoutFace | null;
};
export type SellOrder = { id: string; status: 'active' | 'done' | 'cancelled'; sellPct: number; createdAt: number; by: string; firedAt?: number } & (
  | { kind: 'time'; atMs: number }
  | { kind: 'gain'; gainPct: number }
  | { kind: 'price'; priceUsd: number; dir: 'above' | 'below' }
);
export type SellOrderIn =
  | { kind: 'time'; afterMin: number; sellPct: number }
  | { kind: 'gain'; gainPct: number; sellPct: number }
  | { kind: 'price'; priceUsd: number; dir: 'above' | 'below'; sellPct: number };
export type ScoutFace = { url: string; kind: 'web' | 'x' | 'telegram'; note: string | null; by: string; at: number };
export type ScoutCheck = { id: number; status: ScoutStatus; failedGate: string | null; liqUsd: number | null; vol24Usd: number | null; priceUsd: number | null; holders: number | null; top10Bps: number | null; createdAt: string };
export type ScoutResearch = { id: number; model: string; rating: ScoutRating; summary: string; report: string; sources: string[]; costUsd: number | null; requestedBy: string | null; createdAt: string };
export type ScoutMeta = { mode: 'manual' | 'auto'; maxBnb: number; autoBuyBnb: number; maxOpen: number; researchPerDay: number; researchUsedToday: number; needResearch: boolean; model: string; researchEnabled: boolean };
export type ScoutChallenge = { code: string; phrase: string; expiresInSec: number; summary: string };

export type PositionTrade = {
  id: string;
  side: 'buy' | 'sell';
  quoteBnb: number;
  gasBnb: number;
  multiple: number | null;
  block: string | null;
  reason: string;
  detail: string | null;
  /** LIVE trades only */
  txHash?: string | null;
  at: string;
};

/** real = the paper book; shadow = what-if lanes on skipped launches (profile shadow-*). */
export type Lane = 'real' | 'shadow' | 'all';

type Group = { n: number; wins: number; pnlBnb: number; costBnb: number };
export type Pnl = {
  hours: number;
  closed: number;
  wins: number;
  realizedBnb: number;
  gasBnb: number;
  spentBnb: number;
  open: number;
  unrealizedBnb: number;
  avgHoldMin: number | null;
  best: Position | null;
  worst: Position | null;
  byProfile: Record<string, Group>;
  byExit: Record<string, Group>;
};

export type Skips = { hours: number; evaluated: number; entered: number; reasons: { reason: string; n: number; reached2x: number; rugged: number }[] };

export type SizeKey = 'liveBnb' | 'paperBnb' | 'scoutMaxBnb' | 'scoutAutoBnb' | 'scoutMaxOpen' | 'scoutMinHolders';
/** Settings → Trade size: the sizes in force, the .env defaults, what is saved from here, and the .env caps. */
export type TradeSizes = {
  effective: Record<SizeKey, number>;
  defaults: Record<SizeKey, number>;
  saved: Partial<Record<SizeKey, number>>;
  env: Record<SizeKey, string>;
  caps: { maxPerTradeBnb: number; maxDailySpendBnb: number; maxDailyLossBnb: number };
  minBnb: number;
  /** largest Scout max open accepted */
  maxScoutOpen: number;
  /** largest Scout min holders accepted (absent on APIs before 2026-12-08) */
  maxScoutMinHolders?: number;
  updatedBy: string | null;
  updatedAt: number | null;
  /** PUT / DELETE only */
  engine?: string;
  applied?: boolean;
};

export type HistoryLot = { executor: string; lotId: string; token: string | null; usdtIn: string; usdtOut: string; deferred: string; abandoned: boolean; joinedTx: string; joinedBlock: string; positionId?: string | null };
export type UserHistory = { chainId: number; user: string; indexedTo: string; lots: HistoryLot[] };

export type MarketRegime = 'uptrend' | 'downtrend' | 'range';
export type PopularRow = {
  symbol: string; name: string; address: string; decimals: number; native: boolean;
  price: number | null; change24h: number | null; volume24h: number | null; high24h: number | null; low24h: number | null;
  regime: MarketRegime | null;
};
export type Candle = { t: number; o: number; h: number; l: number; c: number; v: number };
export type RegimeInfo = { regime: MarketRegime; price: number; ema50: number; ema200: number; ema50Slope: number } | null;
export type CandleInterval = '15m' | '1h' | '4h' | '1d' | '1w';
export type Sentiment = {
  fearGreed: { now: { value: number; label: string; at: number } | null; history: { value: number; label: string; at: number }[] } | null;
  btcRegime: RegimeInfo;
  at: number;
};

export const api = {
  /** a member's signed request: the bot buys their risk share of this token (apps/api/src/members.ts) */
  memberBuy: async (b: { user: string; token: string; nonce: string; deadline: number; signature: string }): Promise<{ ok: boolean; message: string }> => {
    const r = await fetch('/api/users/buy', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
    const j = (await r.json().catch(() => null)) as { ok?: boolean; message?: string } | null;
    return { ok: r.ok && !!j?.ok, message: j?.message ?? `HTTP ${r.status}` };
  },
  /** a wallet's EarlyBird trades from the engine's event index (open: the contract's events are public) */
  /** Popular tokens: 24 h prices and the daily regime (apps/api/src/market.ts) */
  popular: () => get<{ tokens: PopularRow[]; at: number }>('/market/popular'),
  candles: (symbol: string, interval: CandleInterval, limit = 300) =>
    get<{ symbol: string; interval: CandleInterval; candles: Candle[]; regime: RegimeInfo }>(`/market/candles/${encodeURIComponent(symbol)}?interval=${interval}&limit=${limit}`),
  sentiment: () => get<Sentiment>('/market/sentiment'),
  userHistory: (address: string, chainId: number) => get<UserHistory>(`/users/${address}/history?chainId=${chainId}`),
  health: () => get<Health>('/health'),
  stats: () => get<Stats>('/launches/stats'),
  launches: (
    q: {
      source?: LaunchSource | undefined;
      ownership?: OwnershipFilter | undefined;
      safety?: SafetyFilter | undefined;
      before?: string | undefined;
      limit?: number;
    } = {},
  ) => {
    const p = new URLSearchParams();
    if (q.source) p.set('source', q.source);
    if (q.ownership) p.set('ownership', q.ownership);
    if (q.safety) p.set('safety', q.safety);
    if (q.before) p.set('before', q.before);
    p.set('limit', String(q.limit ?? 100));
    return get<{ launches: Launch[] }>(`/launches?${p}`);
  },
  positions: (status?: 'open' | 'closed' | 'trapped', limit = 100, lane: Lane = 'real', demo?: DemoLane | null) =>
    get<{ positions: Position[] }>(`/positions?limit=${limit}&lane=${lane}${status ? `&status=${status}` : ''}${demo ? `&demo=${demo}` : ''}`),
  position: (id: string) => get<{ position: Position; trades: PositionTrade[] }>(`/positions/${encodeURIComponent(id)}`),
  pnl: (hours: number, lane: Lane = 'real', demo?: DemoLane | null) => get<Pnl>(`/pnl?hours=${hours}&lane=${lane}${demo ? `&demo=${demo}` : ''}`),
  demo: (on: boolean, lane: DemoLane) => post<{ demo: Control['demo']; disarmed: LiveBook[] }>('/control/demo', { on, lane }),
  builders: (hours = 168) => get<BuildersReport>(`/builders?hours=${hours}`),
  liveSells: (limit = 50) => get<{ sells: LiveSell[] }>(`/builders/sells?limit=${limit}`),
  skips: (hours: number) => get<Skips>(`/skips?hours=${hours}`),
  control: () => get<Control>('/control'),
  flags: (days = 7) => get<{ days: number; totals: { launches: number; caught: number }; flags: RedFlag[] }>(`/flags?days=${days}`),
  flagMatches: (id: number) => get<{ flag: RedFlag; launches: number; bad: number; trapped: number; matches: FlagMatch[] }>(`/flags/${id}/matches`),
  addFlag: (b: { kind: FlagKind; value: string; reason: string } | { fromToken: string; reason: string }) =>
    post<{ added: { kind: FlagKind; value: string }[]; existing: number; note?: string }>('/flags', b),
  setFlag: (id: number, enabled: boolean) => post<{ ok: true }>(`/flags/${id}`, { enabled }, 'PATCH'),
  deleteFlag: (id: number) => post<{ ok: true }>(`/flags/${id}`, undefined, 'DELETE'),
  checkToken: () => post<{ ok: true }>('/control/check'),
  kill: () => post<{ kill: boolean }>('/control/kill'),
  /** hot wallet -> cold wallet (amount: wei / token units, or 'all') */
  sweep: (b: SweepBody) => post<CommandResult>('/control/sweep', b),
  resume: () => post<{ kill: boolean }>('/control/resume'),
  sell: (id: string, pct: number) => post<CommandResult>(`/positions/${encodeURIComponent(id)}/sell`, { pct }),
  emergency: (id: string) => post<CommandResult>(`/positions/${encodeURIComponent(id)}/emergency`),
  recover: (id: string) => post<CommandResult>(`/positions/${encodeURIComponent(id)}/recover`),
  liveRequest: (book: LiveBook) => post<{ code: string; phrase: string; expiresInSec: number }>('/control/live/request', { book }),
  liveConfirm: (book: LiveBook, code: string, phrase: string) => post<{ armed: true; by: string; at: number }>('/control/live/confirm', { book, code, phrase }),
  liveDisarm: (book: LiveBook) => post<{ armed: false }>('/control/live/disarm', { book }),
  scout: (status?: ScoutStatus) => get<{ counts: Partial<Record<ScoutStatus, number>>; tokens: ScoutToken[] }>(`/scout${status ? `?status=${status}` : ''}`),
  scoutMeta: () => get<ScoutMeta>('/scout/meta'),
  scoutToken: (token: string) =>
    get<{ token: ScoutToken; checks: ScoutCheck[]; research: ScoutResearch[]; positions: { id: string; status: string; mode: string; exitMode: string | null; entryTrigger: string | null; openedAt: string; lastMultiple: number | null }[] }>(
      `/scout/${encodeURIComponent(token)}`,
    ),
  scoutResearch: (token: string, force = false) =>
    post<{ rating: ScoutRating; summary: string; costUsd: number | null; cached: boolean }>(`/scout/${encodeURIComponent(token)}/research`, { force }),
  scoutTrend: (token: string) => get<ScoutTrend>(`/scout/${encodeURIComponent(token)}/trend`),
  scoutRecheck: (token: string) => post<{ ok: true; message: string }>(`/scout/${encodeURIComponent(token)}/recheck`),
  scoutFace: (token: string, url: string, note?: string) => post<{ ok: true; message: string }>(`/scout/${encodeURIComponent(token)}/face`, { url, note: note || undefined }),
  scoutFaceClear: (token: string) => post<{ ok: true; message: string }>(`/scout/${encodeURIComponent(token)}/face`, undefined, 'DELETE'),
  sellOrderAdd: (positionId: string, o: SellOrderIn) => post<{ ok: boolean; message: string }>(`/positions/${encodeURIComponent(positionId)}/sell-orders`, o),
  sellOrderCancel: (positionId: string, orderId: string) =>
    post<{ ok: boolean; message: string }>(`/positions/${encodeURIComponent(positionId)}/sell-orders/${encodeURIComponent(orderId)}`, undefined, 'DELETE'),
  tradeSizes: () => get<TradeSizes>('/settings/trade-sizes'),
  tradeSizesSave: (v: Partial<Record<SizeKey, number | null>>) => post<TradeSizes>('/settings/trade-sizes', v, 'PUT'),
  tradeSizesReset: () => post<TradeSizes>('/settings/trade-sizes', undefined, 'DELETE'),
  scoutBuy: (token: string, bnb: number) => post<ScoutChallenge>(`/scout/${encodeURIComponent(token)}/buy`, { bnb }),
  scoutMode: (mode: 'manual' | 'auto') => post<Partial<ScoutChallenge> & { mode?: 'manual' | 'auto' }>('/scout/mode', { mode }),
  scoutConfirm: (code: string, phrase: string) => post<{ ok: boolean; message?: string; mode?: string }>('/scout/confirm', { code, phrase }),
  exitMode: (id: string, mode: 'manual' | 'auto') => post<CommandResult>(`/positions/${encodeURIComponent(id)}/exit-mode`, { mode }),
  launch: (id: string) => get<{ launch: Launch; raw: Record<string, unknown> }>(`/launches/${encodeURIComponent(id)}`),
};
