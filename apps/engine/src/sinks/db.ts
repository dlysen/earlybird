import { createDb, createPool, schema } from '@lh/db';
import type { EbEventRow } from '../users/events';
import type { SuffixStat } from '../risk/learnSuffix';
import type { Address, DbConfig, LaunchEvent } from '@lh/shared';
import { and, gte, isNull, sql } from '@lh/db';
import type { OwnershipUpdate } from '../risk/ownership';
import type { LaunchCheck, LaunchLite } from '../risk/launchChecks';
import { serializeLaunch } from './serialize';
import type { Position, SellAttempt, Trade } from '../positions/manager';
import type { BuilderWindow } from '../execution/submit';
import type { VerdictRecord } from '../strategy/trader';
import type { PositionProfile } from '../strategy/rules';
import type { RedFlag, RedFlagKind } from '../risk/redflags';
import type { Origin } from '../risk/origin';
import type { Probe } from '../positions/probes';
import type { RiskFeatures } from '../risk/features';
import type { SellOrder } from '@lh/shared';
import type { ManualFace } from '../scout/gates';
import type { ScoutRow } from '../scout/scout';

/**
 * Batches LaunchEvents into `launches` off the hot path. emit() only pushes to an array;
 * a timer flushes with INSERT IGNORE. DB down = rows dropped and counted, never a thrown error.
 */
export class DbSink {
  private readonly pool;
  private readonly db;
  private queue: LaunchEvent[] = [];
  private timer: NodeJS.Timeout | undefined;
  written = 0;
  dropped = 0;
  lastError: string | undefined;

  constructor(cfg: DbConfig, private readonly maxQueue = 5_000) {
    this.pool = createPool(cfg);
    this.db = createDb(this.pool);
  }

  start(intervalMs = 1_000): void {
    this.timer = setInterval(() => void this.flush(), intervalMs);
    this.timer.unref();
  }

  emit(e: LaunchEvent): void {
    if (this.queue.length >= this.maxQueue) {
      this.dropped++;
      return;
    }
    this.queue.push(e);
  }

  async flush(): Promise<void> {
    if (this.queue.length === 0) return;
    const batch = this.queue;
    this.queue = [];
    try {
      await this.db
        .insert(schema.launches)
        .ignore()
        .values(
          batch.map((e) => ({
            id: e.id,
            chainId: e.chainId,
            source: e.source,
            token: e.token.toLowerCase(),
            quote: e.quote.toLowerCase(),
            pool: e.pool.toLowerCase(),
            hooks: e.hooks?.toLowerCase() ?? null,
            deployer: e.deployer?.toLowerCase() ?? null,
            liquidityQuote: e.liquidityQuote?.toString() ?? null,
            block: e.block ?? null,
            txHash: e.txHash ?? null,
            detectedAt: new Date(),
            raw: serializeLaunch(e),
          })),
        );
      this.written += batch.length;
      this.lastError = undefined;
    } catch (err) {
      this.dropped += batch.length;
      this.lastError = (err as Error).message.split('\n')[0];
    }
  }

  /** Upsert one ownership result (fire-and-forget; failures counted). renounced_at keeps the first time. */
  saveOwnership(u: OwnershipUpdate): void {
    const o = u.ownership;
    const at = new Date(o.checkedAt);
    this.db
      .insert(schema.tokenOwnership)
      .values({
        chainId: u.chainId,
        token: u.token.toLowerCase(),
        status: o.status,
        owner: o.owner,
        method: o.method,
        checkedAt: at,
        renouncedAt: o.status === 'renounced' ? at : null,
      })
      .onDuplicateKeyUpdate({
        set: {
          status: o.status,
          owner: o.owner,
          method: o.method,
          checkedAt: at,
          renouncedAt: sql`COALESCE(${schema.tokenOwnership.renouncedAt}, VALUES(${schema.tokenOwnership.renouncedAt}))`,
        },
      })
      .then(
        () => this.ownershipWritten++,
        (err: Error) => {
          this.ownershipDropped++;
          this.lastError = err.message.split('\n')[0];
        },
      );
  }

  ownershipWritten = 0;
  ownershipDropped = 0;
  checksWritten = 0;
  checksDropped = 0;

  /** Upsert one launch check (fire-and-forget). */
  saveCheck(c: LaunchCheck): void {
    const forever = c.lpUnlockAt === Number.MAX_SAFE_INTEGER;
    const row = {
      checkedAt: new Date(c.checkedAt),
      tokenName: c.name,
      tokenSymbol: c.symbol,
      tokenDecimals: c.decimals,
      nChecks: c.n,
      mintStatus: c.mint,
      mintBy: c.mintBy,
      upgradeable: c.upgradeable,
      lpStatus: c.lp,
      lpBurnedBps: c.lpBurnedBps,
      lpLockedBps: c.lpLockedBps,
      lpDevBps: c.lpDevBps,
      lpLocker: c.lpLocker,
      supplyForged: c.supplyForged,
      codeHash: c.codeHash,
      knownScam: c.knownScam,
      lpUnlockAt: c.lpUnlockAt === null ? null : forever ? new Date('9999-12-31T00:00:00Z') : new Date(c.lpUnlockAt),
      priceLaunch: c.priceLaunch,
      priceNow: c.priceNow,
      priceMax: c.priceMax,
      mcapNow: c.mcapNow,
      liqNow: c.liqNow,
      liqMax: c.liqMax,
    };
    this.db
      .insert(schema.launchChecks)
      .values({ launchId: c.launchId, chainId: c.chainId, token: c.token.toLowerCase(), ...row })
      .onDuplicateKeyUpdate({ set: row })
      .then(
        () => this.checksWritten++,
        (err: Error) => {
          this.checksDropped++;
          this.lastError = err.message.split('\n')[0];
        },
      );
  }

  // ---- Phase 5: paper trading -----------------------------------------------------------------

  tradesWritten = 0;
  tradesDropped = 0;

  private fail = (err: Error) => {
    this.tradesDropped++;
    this.lastError = err.message.split('\n')[0];
  };

  /** Entry/skip decision per launch (upsert: the latest evaluation wins). */
  saveVerdict(v: VerdictRecord): void {
    const sim = v.sim;
    const row = {
      pass: v.pass,
      score: v.pass ? 100 : 0,
      hardFails: v.reasons,
      flags: v.profile ? [v.profile] : [],
      buyTaxBps: sim?.ok ? sim.buyTaxBps : null,
      sellTaxBps: sim?.ok ? sim.sellTaxBps : null,
      transferTaxBps: null,
      sellOk: sim ? sim.ok : null,
      latencyMs: v.latencyMs,
      createdAt: new Date(),
    };
    this.db
      .insert(schema.verdicts)
      .values({ launchId: v.launchId, ...row })
      .onDuplicateKeyUpdate({ set: row })
      .catch(this.fail);
  }

  /** Position upsert; on first save also writes its paper entry order (FK). */
  private savedPositions = new Set<string>();
  /** A LIVE sell attempt as an order row (side sell): its tx, where it landed, and why it failed. */
  saveSellAttempt(a: SellAttempt): void {
    const f = a.fill;
    const status = f.ok ? 'filled' : f.stage === 'revert' ? 'reverted' : f.stage === 'dropped' ? 'dropped' : f.stage === 'sign' ? 'refused' : 'send-failed';
    void this.db
      .insert(schema.orders)
      .values({
        id: a.id,
        launchId: a.position.launchId,
        mode: 'LIVE',
        side: 'sell',
        token: a.position.token,
        sizeQuote: a.expectedWei.toString(),
        minOut: a.minOut.toString(),
        builders: f.firstBuilder ? [f.firstBuilder] : [],
        submitMode: 'direct-private',
        txHash: f.hash ?? null,
        status,
        sentAt: new Date(a.at),
        includedBlock: f.block ?? null,
        inclusionMs: f.inclusionMs ?? null,
        stageNs: { position: a.position.id, attempt: String(a.attempt), reason: a.reason, emergency: String(a.emergency), qty: a.qty.toString(), ...(f.ok && f.amountOut !== undefined && { amountOut: f.amountOut.toString() }) },
        error: f.ok ? null : `${f.stage}: ${f.error}`.slice(0, 1000),
      })
      .catch(this.fail);
  }

  /** Hourly builder windows (upsert: the current hour is rewritten until it closes). */
  saveBuilderWindows(rows: BuilderWindow[]): void {
    for (const r of rows) {
      const v = { sent: r.sent, included: r.included, p50Ms: r.p50, p95Ms: r.p95 };
      void this.db.insert(schema.builderStats).values({ builder: r.builder, windowStart: r.windowStart, ...v }).onDuplicateKeyUpdate({ set: v }).catch(this.fail);
    }
  }

  savePosition(p: Position): void {
    const row = {
      launchId: p.launchId,
      mode: p.mode,
      profile: p.profile,
      exitMode: p.exitMode ?? null,
      entryTrigger: p.entryTrigger ?? null,
      token: p.token,
      symbol: p.symbol,
      pool: p.pair,
      entryOrder: p.entryOrderId,
      qty: p.qty0.toString(),
      qtyOpen: p.qtyOpen.toString(),
      costQuote: p.costWei.toString(),
      gasQuote: p.gasWei.toString(),
      proceedsQuote: p.proceedsWei.toString(),
      status: p.status,
      buyTaxBps: p.buyTaxBps,
      sellTaxBps: p.sellTaxBps,
      entryQuoteReserve: p.entryQuote.toString(),
      lastMultiple: Number.isFinite(p.lastMultiple) ? p.lastMultiple : null,
      peakMultiple: Number.isFinite(p.peakMultiple) ? p.peakMultiple : null,
      rungsHit: p.rungsHit,
      exitReason: p.exitReason,
      tpPlan: p.sellOrders?.length || p.decimals !== undefined || p.lotIds?.length || p.member ? { decimals: p.decimals ?? null, orders: p.sellOrders ?? [], priceUsd: p.priceUsd ?? null, ...(p.lotIds?.length && { lotIds: p.lotIds }), ...(p.member && { member: p.member }) } : null,
      openedAt: new Date(p.openedAt),
      closedAt: p.closedAt ? new Date(p.closedAt) : null,
      realizedPnl: p.status === 'open' ? null : (p.proceedsWei - p.costWei - p.gasWei).toString(),
      updatedAt: new Date(),
    };
    const write = async () => {
      if (!this.savedPositions.has(p.id)) {
        await this.db
          .insert(schema.orders)
          .values({
            id: p.entryOrderId,
            launchId: p.launchId && !p.launchId.startsWith('scout:') ? p.launchId : null,
            mode: p.mode,
            side: 'buy',
            token: p.token,
            sizeQuote: p.costWei.toString(),
            minOut: (p.entry?.minOut ?? 0n).toString(),
            builders: p.entry?.builder ? [p.entry.builder] : [],
            submitMode: p.mode === 'LIVE' ? 'direct-private' : 'paper',
            txHash: p.entry?.txHash ?? null,
            includedBlock: p.entry?.block ?? null,
            inclusionMs: p.entry?.inclusionMs ?? null,
            status: 'filled',
            sentAt: new Date(p.openedAt),
          })
          .onDuplicateKeyUpdate({ set: { status: 'filled' } });
        this.savedPositions.add(p.id);
      }
      await this.db.insert(schema.positions).values({ id: p.id, ...row }).onDuplicateKeyUpdate({ set: row });
      // trades that arrived before their position row existed (the entry buy): write them now
      const early = this.earlyTrades.get(p.id);
      if (early) {
        this.earlyTrades.delete(p.id);
        for (const t of early) await this.insertTrade(t);
      }
    };
    // serialize per position so the order row lands before the position row
    const prev = this.posQueue.get(p.id) ?? Promise.resolve();
    const next = prev.then(write).catch(this.fail);
    this.posQueue.set(p.id, next);
    void next.finally(() => {
      if (this.posQueue.get(p.id) === next) this.posQueue.delete(p.id);
    });
  }
  private posQueue = new Map<string, Promise<void>>();

  /**
   * The entry buy is emitted before the first position update, so its row would hit the
   * positions FK and be lost; it waits here until savePosition has written the position.
   */
  private earlyTrades = new Map<string, Trade[]>();
  saveTrade(t: Trade): void {
    if (!this.savedPositions.has(t.positionId) && !this.posQueue.has(t.positionId)) {
      (this.earlyTrades.get(t.positionId) ?? this.earlyTrades.set(t.positionId, []).get(t.positionId)!).push(t);
      return;
    }
    const prev = this.posQueue.get(t.positionId) ?? Promise.resolve();
    const next = prev.then(() => this.insertTrade(t)).catch(this.fail);
    this.posQueue.set(t.positionId, next);
  }

  private async insertTrade(t: Trade): Promise<void> {
    await this.db.insert(schema.trades).values({
      id: t.id,
      positionId: t.positionId,
      side: t.side,
      qty: t.qty.toString(),
      quoteAmt: t.quoteWei.toString(),
      gasQuote: t.gasWei.toString(),
      price: t.pricePerToken.toFixed(18),
      multiple: t.multiple,
      txHash: t.txHash,
      block: t.block,
      reason: t.reason.slice(0, 40),
      detail: t.detail?.slice(0, 160) ?? null,
      createdAt: new Date(t.at),
    });
    this.tradesWritten++;
  }

  /**
   * LIVE positions the LP pull closed in the last `hours` (with our buy's block), for the bait-wallet
   * backfill at start (risk/poolFlow.ts).
   */
  async liveEmergencies(hours: number): Promise<{ token: Address; pair: Address; symbol: string | null; buyBlock: bigint }[]> {
    const p = schema.positions;
    const t = schema.trades;
    const rows = await this.db
      .select({ token: p.token, pair: p.pool, symbol: p.symbol, block: t.block })
      .from(p)
      .innerJoin(t, sql`${t.positionId} = ${p.id} and ${t.side} = 'buy'`)
      .where(sql`${p.mode} = 'LIVE' and ${p.exitReason} like 'emergency%' and ${p.closedAt} >= utc_timestamp() - interval ${hours} hour`);
    return rows.filter((r) => r.block !== null && r.pair.length === 42).map((r) => ({ token: r.token as Address, pair: r.pair as Address, symbol: r.symbol, buyBlock: r.block! }));
  }

  /** A `config` row's value (null when unset). */
  async configValue(key: string): Promise<unknown> {
    const rows = await this.db.select().from(schema.config).where(sql`${schema.config.key} = ${key}`).limit(1);
    return rows[0]?.value ?? null;
  }

  /** Per 4-hex token suffix: our closed/trapped positions over `days` (all lanes), for the suffix learner. */
  async suffixStats(days: number): Promise<SuffixStat[]> {
    const [rows] = (await this.db.execute(sql`
      select lower(right(token, 4)) sfx, count(distinct token) tokens, count(*) positions,
             cast(coalesce(sum(realized_pnl), 0) as char) pnl,
             count(distinct case when status = 'trapped' then token end) trapped
      from positions
      where status in ('closed', 'trapped') and opened_at > utc_timestamp() - interval ${days} day
      group by sfx`)) as unknown as [{ sfx: string; tokens: number | string; positions: number | string; pnl: string; trapped: number | string }[]];
    return rows.map((r) => ({ suffix: r.sfx, tokens: Number(r.tokens), positions: Number(r.positions), pnlWei: BigInt(String(r.pnl).split('.')[0] || '0'), trappedTokens: Number(r.trapped) }));
  }

  /** Every suffix that has a flag row, enabled or not. */
  async flaggedSuffixes(): Promise<Set<string>> {
    const rows = await this.db.select({ v: schema.redFlags.value }).from(schema.redFlags).where(sql`${schema.redFlags.kind} = 'suffix'`);
    return new Set(rows.map((r) => r.v.toLowerCase()));
  }

  /** EarlyBird executor events (eb_events); a re-scanned log is ignored by its primary key. */
  async writeEbEvents(rows: EbEventRow[]): Promise<void> {
    for (let i = 0; i < rows.length; i += 500) await this.db.insert(schema.ebEvents).ignore().values(rows.slice(i, i + 500));
  }

  /** Upsert a `config` row (engine-owned keys such as the user index). */
  async setConfigValue(key: string, value: unknown, by = 'engine'): Promise<void> {
    await this.db.insert(schema.config).values({ key, value, updatedBy: by }).onDuplicateKeyUpdate({ set: { value, updatedBy: by, updatedAt: new Date() } });
  }

  /** Open positions (paper and live) to resume after a restart. */
  async openPositions(): Promise<Position[]> {
    const rows = await this.db.select().from(schema.positions).where(sql`${schema.positions.status} = 'open'`);
    return rows.map((r) => this.toPosition(r, 'open'));
  }

  /**
   * The real book's spend and realized PnL today (UTC) from before `before` (process start), for the
   * guards' daily caps. LIVE mode counts LIVE positions; PAPER counts the paper real book (not shadows).
   */
  async todayBook(mode: 'PAPER' | 'LIVE', before: Date): Promise<{ day: string; spentWei: bigint; realizedWei: bigint }> {
    const real = sql`mode = ${mode} and (profile is null or profile not like 'shadow-%')`;
    const [rows] = (await this.db.execute(sql`
      select utc_date() day,
        (select coalesce(sum(cost_quote), 0) from positions where ${real} and opened_at >= utc_date() and opened_at < ${before}) spent,
        (select coalesce(sum(coalesce(proceeds_quote, 0) - cost_quote - coalesce(gas_quote, 0)), 0) from positions
          where ${real} and status <> 'open' and closed_at >= utc_date() and closed_at < ${before}) realized`)) as unknown as [{ day: Date | string; spent: string; realized: string }[]];
    const r = rows[0]!;
    const day = r.day instanceof Date ? r.day.toISOString().slice(0, 10) : String(r.day).slice(0, 10);
    const big = (v: string) => BigInt(String(v).split('.')[0]!);
    return { day, spentWei: big(r.spent), realizedWei: big(r.realized) };
  }

  /** TRAPPED positions closed in the last `hours` (recovery candidates), or one by id. */
  /** Other launches with this bytecode where a position closed in profit (an honest, shared template). */
  async codeWinners(codeHash: string, exceptLaunch: string): Promise<number> {
    const [rows] = (await this.db.execute(sql`
      select count(distinct k.launch_id) n from launch_checks k join positions p on p.launch_id = k.launch_id
       where k.code_hash = ${codeHash} and k.launch_id <> ${exceptLaunch}
         and p.status = 'closed' and p.proceeds_quote > p.cost_quote + coalesce(p.gas_quote, 0)`)) as unknown as [{ n: number | string }[]];
    return Number(rows[0]?.n ?? 0);
  }

  /** TRAPPED positions closed in the last `hours` (LIVE ones: the last `liveHours`, for timed holder locks). */
  async trappedPositions(hours: number, id?: string, liveHours = hours): Promise<Position[]> {
    const t = schema.positions;
    const rows = await this.db
      .select()
      .from(t)
      .where(
        id
          ? sql`${t.status} = 'trapped' and ${t.id} = ${id}`
          : sql`${t.status} = 'trapped' and (${t.closedAt} >= utc_timestamp() - interval ${hours} hour or (${t.mode} = 'LIVE' and ${t.closedAt} >= utc_timestamp() - interval ${Math.max(hours, liveHours)} hour))`,
      );
    return rows.map((r) => ({ ...this.toPosition(r, 'trapped'), closedAt: r.closedAt?.getTime() ?? Date.now(), exitReason: r.exitReason }));
  }

  private toPosition(r: typeof schema.positions.$inferSelect, status: 'open' | 'trapped'): Position {
    const wbnb = '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c';
    this.savedPositions.add(r.id);
    return {
        id: r.id,
        entryOrderId: r.entryOrder,
        launchId: r.launchId ?? '',
        token: r.token as Address,
        pair: r.pool as Address,
        symbol: r.symbol,
        profile: (r.profile ?? 'relaxed') as PositionProfile,
        tokenIs0: r.token.toLowerCase() < wbnb,
        qty0: BigInt(r.qty),
        qtyOpen: BigInt(r.qtyOpen ?? r.qty),
        costWei: BigInt(r.costQuote),
        gasWei: BigInt(r.gasQuote ?? '0'),
        proceedsWei: BigInt(r.proceedsQuote ?? '0'),
        buyTaxBps: r.buyTaxBps ?? 0,
        sellTaxBps: r.sellTaxBps ?? 0,
        entryQuote: BigInt(r.entryQuoteReserve ?? '0'),
        prevQuote: null,
        lastMultiple: r.lastMultiple ?? 1,
        peakMultiple: r.peakMultiple ?? 1,
        rungsHit: r.rungsHit ?? 0,
        openedAt: r.openedAt.getTime(),
        closedAt: null,
        status,
        mode: r.mode,
        entry: null,
        exitReason: null,
        ...(r.exitMode && { exitMode: r.exitMode }),
        ...(r.entryTrigger && { entryTrigger: r.entryTrigger }),
        ...planOf(r.tpPlan),
    };
  }

  // ---- Scout tokens (scout/scout.ts) ----

  async loadScout(chainId: number): Promise<ScoutRow[]> {
    const t = schema.scoutTokens;
    const rows = await this.db.select().from(t).where(sql`${t.chainId} = ${chainId}`);
    const [peaks] = (await this.db.execute(sql`
      select token, max(liq_usd) liq, max(price_usd) price from scout_checks where chain_id = ${chainId} group by token`)) as unknown as [{ token: string; liq: number | null; price: number | null }[]];
    const pk = new Map(peaks.map((x) => [x.token, x]));
    const [launches] = (await this.db.execute(sql`
      select s.token, l.tx_hash, l.block, l.deployer, l.funder, l.lp_adder, l.launcher
        from scout_tokens s join launches l on l.id = s.launch_id where s.chain_id = ${chainId}`)) as unknown as [
      { token: string; tx_hash: string | null; block: string | number | null; deployer: string | null; funder: string | null; lp_adder: string | null; launcher: string | null }[],
    ];
    const ln = new Map(launches.map((x) => [x.token, x]));
    return rows.map((r) => {
      const l = ln.get(r.token);
      return {
        chainId: r.chainId,
        token: r.token,
        pair: r.pair,
        source: r.source,
        launchId: r.launchId,
        name: r.name,
        symbol: r.symbol,
        pairCreatedAt: r.pairCreatedAt?.getTime() ?? null,
        status: r.status,
        failedGate: r.failedGate,
        failReason: r.failReason,
        failStreak: r.failStreak,
        rugged: r.rugged,
        score: r.score,
        gates: (r.gates as ScoutRow['gates']) ?? null,
        links: (r.links as ScoutRow['links']) ?? null,
        liqUsd: r.liqUsd,
        vol24Usd: r.vol24Usd,
        priceUsd: r.priceUsd,
        mcapUsd: r.mcapUsd,
        holders: r.holders,
        autoBought: r.autoBought,
        firstSeen: r.firstSeen.getTime(),
        checkedAt: r.checkedAt?.getTime() ?? null,
        passedAt: r.passedAt?.getTime() ?? null,
        liqPeakUsd: pk.get(r.token)?.liq ?? null,
        priceMaxUsd: pk.get(r.token)?.price ?? null,
        launch: l
          ? { txHash: (l.tx_hash as `0x${string}` | null) ?? null, block: l.block === null ? null : BigInt(l.block), deployer: l.deployer, funder: l.funder, lpAdder: l.lp_adder, launcher: l.launcher }
          : null,
      } satisfies ScoutRow;
    });
  }

  async saveScout(r: ScoutRow): Promise<void> {
    const row = {
      pair: r.pair,
      source: r.source,
      launchId: r.launchId,
      name: r.name?.slice(0, 64) ?? null,
      symbol: r.symbol?.slice(0, 32) ?? null,
      pairCreatedAt: r.pairCreatedAt ? new Date(r.pairCreatedAt) : null,
      status: r.status,
      failedGate: r.failedGate,
      failReason: r.failReason,
      failStreak: r.failStreak,
      rugged: r.rugged,
      score: r.score,
      gates: r.gates,
      links: r.links,
      liqUsd: r.liqUsd,
      vol24Usd: r.vol24Usd,
      priceUsd: r.priceUsd,
      mcapUsd: r.mcapUsd,
      holders: r.holders,
      autoBought: r.autoBought,
      checkedAt: r.checkedAt ? new Date(r.checkedAt) : null,
      passedAt: r.passedAt ? new Date(r.passedAt) : null,
    };
    await this.db
      .insert(schema.scoutTokens)
      .values({ chainId: r.chainId, token: r.token, firstSeen: new Date(r.firstSeen), ...row })
      .onDuplicateKeyUpdate({ set: row });
  }

  async manualFace(chainId: number, token: string): Promise<ManualFace | null> {
    const t = schema.scoutTokens;
    const [r] = await this.db.select({ f: t.faceManual }).from(t).where(sql`${t.chainId} = ${chainId} and ${t.token} = ${token}`).limit(1);
    const f = r?.f as ManualFace | null | undefined;
    return f && typeof f.url === 'string' ? f : null;
  }

  async saveScoutCheck(r: ScoutRow, top10Bps: number | null): Promise<void> {
    await this.db.insert(schema.scoutChecks).values({
      chainId: r.chainId,
      token: r.token,
      status: r.status,
      failedGate: r.failedGate,
      liqUsd: r.liqUsd,
      vol24Usd: r.vol24Usd,
      priceUsd: r.priceUsd,
      holders: r.holders,
      top10Bps,
      createdAt: new Date(r.checkedAt ?? Date.now()),
    });
  }

  /** Our V2 / WBNB launches up to maxAgeD old whose pool was not rugged at the last check (≥ 3 BNB then). */
  async ourCandidates(chainId: number, maxAgeD: number) {
    const [rows] = (await this.db.execute(sql`
      select l.id, l.token, l.pool, l.detected_at, l.tx_hash, l.block, l.deployer, l.funder, l.lp_adder, l.launcher,
             c.token_symbol, c.token_name, c.price_max
        from launches l join launch_checks c on c.launch_id = l.id
       where l.chain_id = ${chainId} and l.source = 'v2' and l.quote = ${'0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c'}
         and l.detected_at >= utc_timestamp() - interval ${maxAgeD} day
         and c.lp_status not in ('removed','drained') and coalesce(c.liq_now, 0) >= 3`)) as unknown as [
      {
        id: string; token: string; pool: string; detected_at: Date; tx_hash: string | null; block: string | number | null; deployer: string | null; funder: string | null;
        lp_adder: string | null; launcher: string | null; token_symbol: string | null; token_name: string | null; price_max: number | null;
      }[],
    ];
    return rows.map((r) => ({
      token: r.token.toLowerCase(),
      pair: r.pool.toLowerCase(),
      launchId: r.id,
      detectedAt: new Date(r.detected_at).getTime(),
      symbol: r.token_symbol,
      name: r.token_name,
      priceMaxBnb: r.price_max,
      launch: { txHash: (r.tx_hash as `0x${string}` | null) ?? null, block: r.block === null ? null : BigInt(r.block), deployer: r.deployer, funder: r.funder, lpAdder: r.lp_adder, launcher: r.launcher },
    }));
  }

  async latestRating(chainId: number, token: string): Promise<'legit' | 'unclear' | 'avoid' | null> {
    const [rows] = (await this.db.execute(sql`
      select rating from scout_research where chain_id = ${chainId} and token = ${token} order by created_at desc limit 1`)) as unknown as [{ rating: 'legit' | 'unclear' | 'avoid' }[]];
    return rows[0]?.rating ?? null;
  }

  /** Enabled red flags (risk/redflags.ts). */
  async redFlags(): Promise<RedFlag[]> {
    const t = schema.redFlags;
    const rows = await this.db.select({ id: t.id, kind: t.kind, value: t.value, reason: t.reason }).from(t).where(sql`${t.enabled} = 1`);
    return rows as RedFlag[];
  }

  /** Risk features for one launch (Phase 4): first write wins (live), a backfill never overwrites live. */
  saveRiskFeatures(f: RiskFeatures, source: 'live' | 'backfill' = 'live'): Promise<void> {
    return this.db
      .insert(schema.riskFeatures)
      .values(riskRow(f, source))
      .onDuplicateKeyUpdate({ set: { launchId: sql`launch_id` } })
      .then(() => undefined);
  }

  /** One sell-probe row (fire-and-forget, off the hot path). */
  saveProbe(p: Probe): void {
    void this.db
      .insert(schema.sellProbes)
      .values({
        launchId: p.launchId,
        token: p.token.toLowerCase(),
        block: p.block,
        heldMs: Math.max(0, Math.round(p.heldMs)),
        kind: p.kind,
        ok: p.ok,
        stage: p.stage?.slice(0, 16) ?? null,
        detail: p.detail,
        sellTaxBps: p.sellTaxBps,
        multiple: Number.isFinite(p.multiple) ? p.multiple : null,
        peak: Number.isFinite(p.peak) ? p.peak : null,
        createdAt: new Date(p.at),
      })
      .catch(this.fail);
  }

  /** Add a flag unless it exists (an existing one, even disabled by the owner, is left alone). */
  async addFlag(f: { kind: RedFlagKind; value: string; reason: string; source: 'auto' | 'study' | 'manual' }): Promise<boolean> {
    const [r] = await this.db
      .insert(schema.redFlags)
      .ignore()
      .values({ kind: f.kind, value: f.value.toLowerCase(), reason: f.reason.slice(0, 255), source: f.source, createdBy: 'engine', createdAt: new Date() }); // UTC: the column default is server-local time
    return (r as unknown as { affectedRows?: number }).affectedRows === 1;
  }

  async flagHits(ids: number[]): Promise<void> {
    if (!ids.length) return;
    await this.db
      .update(schema.redFlags)
      .set({ hits: sql`hits + 1`, lastHit: new Date() })
      .where(sql`${schema.redFlags.id} in (${sql.join(ids.map((i) => sql`${i}`), sql`, `)})`);
  }

  /** Who is behind a launch; true when the launch row was there to update. */
  async saveOrigin(launchId: string, o: Origin): Promise<boolean> {
    const [r] = await this.db
      .update(schema.launches)
      .set({ deployer: o.creator, funder: o.funder, lpAdder: o.lpAdder, launcher: o.launcher })
      .where(sql`${schema.launches.id} = ${launchId}`);
    return ((r as unknown as { affectedRows?: number }).affectedRows ?? 0) > 0;
  }

  /** Learned scam fingerprints. */
  async scamCodes(): Promise<string[]> {
    return (await this.db.select({ h: schema.scamCode.codeHash }).from(schema.scamCode)).map((r) => r.h);
  }

  /** Record (or bump) a scam fingerprint; resolves when written. */
  async saveScamCode(codeHash: string, token: string): Promise<void> {
    const now = new Date();
    await this.db
      .insert(schema.scamCode)
      .values({ codeHash, firstToken: token.toLowerCase(), rugs: 1, firstSeen: now, lastSeen: now })
      .onDuplicateKeyUpdate({ set: { rugs: sql`rugs + 1`, lastSeen: now } });
  }

  /** Forged-supply drains whose code was never fingerprinted (rows from before migration 006). */
  async drainedWithoutCode(chainId: number, limit = 2_000): Promise<{ id: string; token: Address }[]> {
    const rows = await this.db
      .select({ id: schema.launchChecks.launchId, token: schema.launchChecks.token })
      .from(schema.launchChecks)
      .where(and(sql`${schema.launchChecks.chainId} = ${chainId}`, sql`${schema.launchChecks.lpStatus} = 'drained'`, sql`${schema.launchChecks.supplyForged} = 1`, isNull(schema.launchChecks.codeHash)))
      .limit(limit);
    return rows.map((r) => ({ id: r.id, token: r.token as Address }));
  }

  async setCodeHash(launchId: string, codeHash: string | null): Promise<void> {
    await this.db.update(schema.launchChecks).set({ codeHash }).where(sql`${schema.launchChecks.launchId} = ${launchId}`);
  }

  /** Checked launches still missing token metadata (rows written before migration 004). */
  async launchesMissingMeta(chainId: number, hours = 24 * 7, limit = 2_000): Promise<{ id: string; token: Address }[]> {
    const rows = await this.db
      .select({ id: schema.launchChecks.launchId, token: schema.launchChecks.token })
      .from(schema.launchChecks)
      .innerJoin(schema.launches, sql`${schema.launchChecks.launchId} = ${schema.launches.id}`)
      .where(
        and(
          sql`${schema.launchChecks.chainId} = ${chainId}`,
          gte(schema.launches.detectedAt, new Date(Date.now() - hours * 3_600_000)),
          isNull(schema.launchChecks.tokenSymbol),
          isNull(schema.launchChecks.tokenDecimals),
        ),
      )
      .limit(limit);
    return rows.map((r) => ({ id: r.id, token: r.token as Address }));
  }

  /** Fill in metadata on an existing check row; resolves when written. */
  async saveMeta(launchId: string, m: { name: string | null; symbol: string | null; decimals: number | null }): Promise<void> {
    await this.db
      .update(schema.launchChecks)
      .set({ tokenName: m.name, tokenSymbol: m.symbol, tokenDecimals: m.decimals })
      .where(sql`${schema.launchChecks.launchId} = ${launchId}`);
  }

  /**
   * Startup backfill: launches from the last `hours` that were never checked, or whose pool was not
   * yet rugged (re-checked once now, then on the rest of their schedule, keeping earlier peaks).
   */
  /**
   * What earlier runs already decided, so a restart never re-decides it: launch ids with a verdict
   * (pass = entered), and which book/lane took a position on each.
   */
  async priorDecisions(hours = 24): Promise<{ verdicts: { launchId: string; pass: boolean }[]; positions: { launchId: string; profile: string }[] }> {
    const since = new Date(Date.now() - hours * 3_600_000);
    const verdicts = await this.db
      .select({ launchId: schema.verdicts.launchId, pass: schema.verdicts.pass })
      .from(schema.verdicts)
      .where(gte(schema.verdicts.createdAt, since));
    const positions = await this.db
      .select({ launchId: schema.positions.launchId, profile: schema.positions.profile })
      .from(schema.positions)
      .where(gte(schema.positions.openedAt, since));
    return {
      verdicts: verdicts.map((v) => ({ launchId: v.launchId, pass: !!v.pass })),
      positions: positions.filter((p) => p.launchId).map((p) => ({ launchId: p.launchId as string, profile: p.profile ?? '' })),
    };
  }

  async launchesMissingChecks(chainId: number, hours = 24, limit = 1_000): Promise<{ launch: LaunchLite; detectedAt: number }[]> {
    const rows = await this.db
      .select({ l: schema.launches, c: schema.launchChecks })
      .from(schema.launches)
      .leftJoin(schema.launchChecks, sql`${schema.launchChecks.launchId} = ${schema.launches.id}`)
      .where(
        and(
          sql`${schema.launches.chainId} = ${chainId}`,
          gte(schema.launches.detectedAt, new Date(Date.now() - hours * 3_600_000)),
          sql`(${schema.launchChecks.launchId} IS NULL OR ${schema.launchChecks.lpStatus} NOT IN ('removed','drained'))`,
        ),
      )
      .limit(limit);
    return rows.map(({ l, c }) => ({
      detectedAt: l.detectedAt.getTime(),
      launch: {
        id: l.id,
        chainId: l.chainId,
        source: l.source as LaunchLite['source'],
        token: l.token as Address,
        quote: l.quote as Address,
        pool: l.pool as LaunchLite['pool'],
        txHash: (l.txHash ?? undefined) as LaunchLite['txHash'],
        deployer: (l.deployer ?? undefined) as Address | undefined,
        block: l.block ?? undefined,
        liquidityQuote: l.liquidityQuote ? BigInt(l.liquidityQuote) : undefined,
        prior: c ? { n: c.nChecks, priceLaunch: c.priceLaunch, priceMax: c.priceMax, liqMax: c.liqMax } : undefined,
      },
    }));
  }

  /** Tokens launched in the last `hours` that have no ownership row yet (startup backfill). */
  async tokensMissingOwnership(chainId: number, hours = 24, limit = 2_000): Promise<Address[]> {
    const rows = await this.db
      .selectDistinct({ token: schema.launches.token })
      .from(schema.launches)
      .leftJoin(
        schema.tokenOwnership,
        and(sql`${schema.tokenOwnership.chainId} = ${schema.launches.chainId}`, sql`${schema.tokenOwnership.token} = ${schema.launches.token}`),
      )
      .where(
        and(
          sql`${schema.launches.chainId} = ${chainId}`,
          gte(schema.launches.detectedAt, new Date(Date.now() - hours * 3_600_000)),
          isNull(schema.tokenOwnership.token),
        ),
      )
      .limit(limit);
    return rows.map((r) => r.token as Address);
  }

  async close(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    await this.flush();
    await this.pool.end();
  }
}

/** risk_features row (shared with the backfill in apps/replay). */
export function riskRow(f: RiskFeatures, source: 'live' | 'backfill') {
  const h = f.holders;
  const x = f.limits;
  const n = (v: number | null | undefined) => (v === null || v === undefined || !Number.isFinite(v) ? null : Math.max(0, Math.round(v)));
  return {
    launchId: f.launchId,
    token: f.token.toLowerCase(),
    source,
    atBlock: f.atBlock === null ? null : BigInt(f.atBlock),
    score: f.score,
    marks: f.marks,
    holders: n(h?.holders),
    top1Bps: n(h?.top1Bps),
    top10Bps: n(h?.top10Bps),
    insiderBps: n(h?.insiderBps),
    earlyBps: n(h?.earlyBps),
    sameBlockBuyers: n(h?.sameBlockBuyers),
    first3Buyers: n(h?.first3Buyers),
    codeSize: n(f.scan?.codeSize),
    transferTaxBps: n(x?.transferTaxBps),
    bigSellOk: x?.bigSellOk ?? null,
    bigSellTaxBps: n(x?.bigSellTaxBps),
    latencyMs: n(f.latencyMs) ?? 0,
    // only plain JSON: the origin trace carries bigints (createBlock) that JSON.stringify refuses
    features: JSON.parse(
      JSON.stringify(
        {
          holders: h,
          scan: f.scan,
          limits: x,
          origin: f.origin && { creator: f.origin.creator, launcher: f.origin.launcher, lpAdder: f.origin.lpAdder, funder: f.origin.funder },
          errors: f.errors,
        },
        (_k, v) => (typeof v === 'bigint' ? v.toString() : v),
      ),
    ),
    createdAt: new Date(),
  };
}

/** positions.tp_plan → Scout sell orders and token decimals (saved by savePosition). */
function planOf(v: unknown): { sellOrders?: SellOrder[]; decimals?: number; lotIds?: string[]; member?: `0x${string}` } {
  if (!v || typeof v !== 'object') return {};
  const o = v as { decimals?: unknown; orders?: unknown; lotIds?: unknown; member?: unknown };
  return {
    ...(Array.isArray(o.lotIds) && o.lotIds.length > 0 && { lotIds: o.lotIds.map(String) }),
    ...(typeof o.member === 'string' && /^0x[0-9a-f]{40}$/.test(o.member) && { member: o.member as `0x${string}` }),
    ...(typeof o.decimals === 'number' && { decimals: o.decimals }),
    ...(Array.isArray(o.orders) && o.orders.length > 0 && { sellOrders: o.orders as SellOrder[] }),
  };
}
