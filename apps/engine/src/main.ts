import { addressBook, createChainClients, headDelta, HeadMonitor } from '@lh/chain';
import { pickSuffixes } from './risk/learnSuffix';
import { NonceBook, verifyMemberBuy, type MemberBuyRequest } from './users/memberBuy';
import { DEMO_KEY, effectiveSizes, loadConfig, loadDbConfig, parseDemo, parseTradeSizes, TRADE_SIZES_KEY, type EffectiveSizes, type HeadSample, type LaunchEvent, type TradeSizes } from '@lh/shared';
import { BnbPriceFeed, createDiscovery, subscribeLogs } from './discovery/index';
import { Guards } from './guards';
import { DbSink } from './sinks/db';
import { FeedFile } from './sinks/feed';
import { RedisSink } from './sinks/redis';
import { OwnershipWatcher } from './risk/ownership';
import { LaunchCheckWatcher } from './risk/launchChecks';
import { PositionManager, realizedPnlWei, type Position } from './positions/manager';
import { parseLadder } from './positions/exits';
import { NEVER, PaperTrader, SHADOW_LANES, type FlowVerdict, type LaneExits, type ShadowLane } from './strategy/trader';
import { LiveGate } from './execution/liveGate';
import { isShadow } from './strategy/rules';
import { createPublicClient, http, keccak256, parseEther, toHex, type Address, type PublicClient } from 'viem';
import { RiskFeatureCheck, riskReasons } from './risk/features';
import type { LaunchLite } from './risk/launchChecks';
import { traceOrigin, type Origin } from './risk/origin';
import { SellProbes } from './positions/probes';
import { baitWallets, flowReasons, PoolFlow } from './risk/poolFlow';
import { TrapRecovery } from './positions/recovery';
import { simulateRoundTrip } from './execution/paperSim';
import { VerificationCheck } from './risk/verified';
import { flagReason, normName, RedFlags } from './risk/redflags';
import { LaunchChecker } from './risk/launchChecks';
import { isScout } from './strategy/rules';
import { DexScreener } from './scout/dexscreener';
import { GeckoTerminal } from './scout/geckoterminal';
import { GoPlus } from './scout/goplus';
import { HolderIndex } from './scout/holdersIncremental';
import { Scout, type ScoutRow } from './scout/scout';
import { ScoutBuyer } from './scout/buy';
import type { ManagerEvents } from './positions/manager';

const ts = () => new Date().toISOString().slice(11, 23);
const log = (msg: string) => console.log(`${ts()} ${msg}`);
const fmt = (n: number) => (Number.isFinite(n) ? `${Math.round(n)}` : '-');
const errMsg = (e: Error) => e.message.split('\n')[0];

const cfg = loadConfig();
const clients = createChainClients(cfg);
const book = addressBook(cfg.CHAIN_ID);
const guards = new Guards(cfg.MAX_NODE_LAG_BLOCKS, (m) => {
  log(`[guard] ${m}`);
  if (m.startsWith('PAUSE') || m.startsWith('RESUME')) redis?.publishAlert({ kind: m.startsWith('PAUSE') ? 'pause' : 'resume', text: m });
}, {
  maxOpen: cfg.MAX_OPEN_POSITIONS,
  maxDailySpendWei: parseEther(String(cfg.MAX_DAILY_SPEND_BNB)),
  maxDailyLossWei: parseEther(String(cfg.MAX_DAILY_LOSS_BNB)),
  trappedStreak: cfg.TRAPPED_STREAK_PAUSE,
});
const ws = clients.ws;
if (!ws) throw new Error('Discovery needs NODE_WS_URL (log subscriptions)');

log(`LaunchHunter engine · mode=${cfg.MODE} · chain=${clients.chain.name} (${cfg.CHAIN_ID})`);
log(`subscriptions via ${clients.endpoints.ws} · reads via ${clients.endpoints.http.join(' -> ')}`);

// ---- sinks: async, never block the hot path ----
const feed = new FeedFile(cfg.FEED_DIR);
let db: DbSink | undefined;
try {
  db = new DbSink(loadDbConfig());
  db.start();
} catch (e) {
  log(`[db] disabled: ${errMsg(e as Error)}`);
}
const redis = cfg.REDIS_URL ? new RedisSink(cfg.REDIS_URL, (m) => log(`[redis] ${m}`)) : undefined;
if (!redis) log('[redis] disabled: REDIS_URL not set');

// ---- ownership (off the hot path: own RPC calls, results go to DB + Redis) ----
const ownership = new OwnershipWatcher(clients.http, cfg.CHAIN_ID, (u) => {
  if (u.changed) {
    const o = u.ownership;
    log(`[owner] ${u.token} ${o.status}${o.owner && o.status === 'owned' ? ` by ${o.owner}` : ''}${o.method ? ` (${o.method})` : ''}`);
  }
  db?.saveOwnership(u);
  if (u.changed) redis?.publishOwnership(u);
});
if (db) {
  db.tokensMissingOwnership(cfg.CHAIN_ID).then(
    (tokens) => {
      if (tokens.length) log(`[owner] backfilling ${tokens.length} tokens from the last 24 h`);
      for (const t of tokens) ownership.track(t);
    },
    (e: Error) => log(`[owner] backfill skipped: ${errMsg(e)}`),
  );
}

// ---- red flags (docs/red-flags-study.md): who is behind a launch, and patterns we never trade ----
const originClient = createPublicClient({ transport: http(cfg.ORIGIN_RPC_URL, { timeout: 8_000, retryCount: 1 }) });
const flags = new RedFlags();
const origins = new Map<string, Promise<Origin>>();
const flaggedLaunches = new Set<string>(); // hit counted / logged once per launch
const learned = new Set<string>(); // launches whose wallets were already learned
const loadFlags = async () => {
  if (!db) return;
  const before = flags.size;
  flags.set(await db.redFlags());
  if (flags.size !== before) log(`[flags] ${flags.size} red flags loaded`);
};
if (db) {
  void loadFlags().catch((e: Error) => log(`[flags] load failed: ${errMsg(e)}`));
  setInterval(() => void loadFlags().catch(() => {}), 15_000).unref();
}
const memberNonces = new NonceBook();
/**
 * A member's own buy: the signature must recover to `user`, for this chain and this executor, unexpired and
 * unused (users/memberBuy.ts). Then a LIVE Scout buy for that member only, sized by their on-chain risk share.
 */
const memberBuy = async (c: MemberBuyRequest & { by: string }): Promise<{ ok: boolean; message: string }> => {
  const executor = liveGate.executorAddress;
  if (!executor) return { ok: false, message: 'LIVE is not configured' };
  const v = await verifyMemberBuy(c, { chainId: cfg.CHAIN_ID, executor, nonces: memberNonces });
  if (!v.ok) return v;
  const { user, token } = v;
  if (!scoutBuyer) return { ok: false, message: 'Scout is off' };
  if (!liveGate.entry('scout')?.active()) return { ok: false, message: 'member buys are LIVE only, and Scout is on paper now' };
  const share = await liveGate.shareOf(user).catch((e: Error) => ({ ok: false as const, message: `could not read your share: ${errMsg(e)}` }));
  if (!share.ok) return share;
  const bnb = Number(share.bnbWei) / 1e18;
  const r = await scoutBuyer.buy(token, bnb, 'manual', `member ${user.slice(0, 10)}`, user);
  const usdt = (Number(share.usdtWei) / 1e18).toFixed(4);
  log(`[member] buy ${token} for ${user} (${usdt} USDT ≈ ${bnb.toFixed(6)} BNB): ${r.message}`);
  if (r.ok) redis?.publishAlert({ kind: 'manual', text: `MEMBER BUY ${scout?.get(token.toLowerCase())?.symbol ?? token} ${usdt} USDT for ${user}: ${r.message}`.slice(0, 300) });
  return { ok: r.ok, message: r.ok ? `bought ${usdt} USDT of your share: ${r.message}` : r.message };
};

/** Hourly: flag address suffixes we keep losing on (risk/learnSuffix.ts: our results, not rug rates). */
const learnSuffixes = async () => {
  if (!db || !cfg.RED_FLAG_LEARN_SUFFIX) return;
  const [stats, known] = await Promise.all([db.suffixStats(cfg.RED_FLAG_SUFFIX_DAYS), db.flaggedSuffixes()]);
  const picks = pickSuffixes(stats, known, { minTokens: cfg.RED_FLAG_SUFFIX_MIN_TOKENS, minTrappedPct: cfg.RED_FLAG_SUFFIX_MIN_TRAPPED_PCT }, cfg.RED_FLAG_SUFFIX_DAYS);
  let added = 0;
  for (const p of picks) if (await db.addFlag({ kind: 'suffix', value: p.suffix, reason: p.reason.slice(0, 250), source: 'auto' }).catch(() => false)) (added++, log(`[flags] learned suffix …${p.suffix}: ${p.reason}`));
  if (added) void loadFlags().catch(() => {});
};
if (db) {
  setTimeout(() => void learnSuffixes().catch((e: Error) => log(`[flags] suffix learning failed: ${errMsg(e)}`)), 120_000).unref();
  setInterval(() => void learnSuffixes().catch((e: Error) => log(`[flags] suffix learning failed: ${errMsg(e)}`)), 3_600_000).unref();
}
const originOf = (l: { id: string; token: Address; txHash?: `0x${string}` | undefined }): Promise<Origin> => {
  let o = origins.get(l.id);
  if (!o) {
    o = traceOrigin(originClient, l);
    origins.set(l.id, o);
    void o.then(async (r) => {
      if (!db) return;
      // the launch row is written async; retry once if it is not there yet
      if (!(await db.saveOrigin(l.id, r).catch(() => true))) setTimeout(() => void db?.saveOrigin(l.id, r).catch(() => {}), 10_000);
    });
    if (origins.size > 5_000) origins.delete(origins.keys().next().value!);
  }
  return o;
};
const withTimeout = <T>(p: Promise<T>, ms: number): Promise<T | null> =>
  Promise.race([p, new Promise<null>((r) => setTimeout(() => r(null), ms))]);
/** Trader hook: red-flag reasons for this launch (waits up to ORIGIN_WAIT_MS for the origin trace). */
const redFlagsOf = async (
  l: { id: string; token: Address; txHash?: `0x${string}` | undefined },
  c: { codeHash: string | null; symbol?: string | null; name?: string | null },
): Promise<string[]> => {
  const check = (o: Origin | null) => {
    if (!flags.size) return [];
    const hits = flags.match({ token: l.token, codeHash: c.codeHash, symbol: c.symbol, name: c.name, ...(o ?? {}) });
    if (hits.length && !flaggedLaunches.has(l.id)) {
      flaggedLaunches.add(l.id);
      const what = cfg.RED_FLAGS_ENFORCE ? 'RED FLAG' : 'red flag (not enforced, would block)';
      log(`[flags] ${l.token} ${what}: ${hits.map((h) => `${h.flag.kind}${h.flag.kind === 'wallet' ? `(${h.on})` : ''} ${h.flag.value.slice(0, 14)}`).join(', ')}`);
      void db?.flagHits([...new Set(hits.map((h) => h.flag.id))]).catch(() => {});
    }
    return hits;
  };
  // not enforced: count what the flags would block once the trace lands, never delay or block the entry
  if (!cfg.RED_FLAGS_ENFORCE) {
    void originOf(l).then(check, () => check(null));
    void unverifiedOf(l).then((u) => u && logUnverified(l.id, l.token, false));
    return [];
  }
  const [o, unverified] = await Promise.all([withTimeout(originOf(l), cfg.ORIGIN_WAIT_MS), unverifiedOf(l)]);
  const out = [...new Set(check(o).map(flagReason))];
  if (unverified) out.push((logUnverified(l.id, l.token, true), 'red-flag:unverified'));
  return out;
};
/** BscScan source verification (risk/verified.ts): unverified = a red flag; unknown never blocks. */
const verification = new VerificationCheck(process.env.BSCSCAN_API_KEY?.trim() || undefined, cfg.CHAIN_ID);
const unverifiedOf = async (l: { token: Address }): Promise<boolean> =>
  cfg.RED_FLAG_UNVERIFIED && verification.enabled && (await withTimeout(verification.check(l.token), cfg.ORIGIN_WAIT_MS)) === 'unverified';
const unverifiedLogged = new Set<string>();
const logUnverified = (id: string, token: string, enforced: boolean) => {
  if (unverifiedLogged.has(id)) return;
  unverifiedLogged.add(id);
  if (unverifiedLogged.size > 5_000) unverifiedLogged.delete(unverifiedLogged.values().next().value!);
  log(`[flags] ${token} ${enforced ? 'RED FLAG' : 'red flag (not enforced, would block)'}: unverified contract`);
};
/** A launch rugged or trapped us: flag the wallets behind it (catches the funder → fresh-wallet chain). */
const learnWallets = (l: { id: string; token: Address; txHash?: `0x${string}` | undefined }, why: string) => {
  if (!db || learned.has(l.id)) return;
  learned.add(l.id);
  void originOf(l).then(async (o) => {
    const add: [string, string][] = [];
    if (o.creator) add.push([o.creator, 'creator']);
    if (o.lpAdder && o.lpAdder !== o.creator) add.push([o.lpAdder, 'LP adder']);
    if (o.funder) {
      const n = await originClient.getTransactionCount({ address: o.funder }).catch(() => Number.MAX_SAFE_INTEGER);
      if (n <= cfg.RED_FLAG_MAX_FUNDER_NONCE) add.push([o.funder, 'funder']);
    }
    let added = 0;
    for (const [w, role] of add) if (await db!.addFlag({ kind: 'wallet', value: w, reason: `auto: ${role} of ${l.token} (${why})`, source: 'auto' }).catch(() => false)) added++;
    if (added) {
      log(`[flags] learned ${added} wallet(s) behind ${l.token} (${why})`);
      void loadFlags().catch(() => {});
    }
  });
};
const learnTrapped = (p: Position) => {
  learnWallets({ id: p.launchId!, token: p.token as Address }, 'TRAPPED a position');
  // off by default: copycat names that trapped us still averaged well above the lane (docs/red-flags-study.md)
  if (cfg.RED_FLAG_LEARN_NAMES && db && p.symbol && normName(p.symbol)) {
    void db
      .addFlag({ kind: 'name', value: normName(p.symbol), reason: `auto: ${p.symbol} ${p.token} TRAPPED a position`, source: 'auto' })
      .then((added) => added && (log(`[flags] learned name "${p.symbol}" (TRAPPED a position)`), void loadFlags().catch(() => {})))
      .catch(() => {});
  }
  learnTrappedCode(p);
};
/**
 * A trap proves the token code itself blocks sells (unlike an LP pull, which plain ERC-20 code allows), e.g.
 * NEDU 2026-12-06: owner switched sells off 105 s in, revert "you need to repurchase", same bytecode on a
 * second launch minutes later from a new wallet. Learned only when a fresh wallet's sell still fails at the
 * token (not our executor or the RPC), and not when that code also produced winners elsewhere (shared template).
 */
const learnedCodes = new Set<string>();
const learnTrappedCode = (p: Position) => {
  if (!db || !cfg.RED_FLAG_LEARN_CODE) return;
  void (async () => {
    const h = await launchChecks.codeHash(p.token as Address).catch(() => null);
    if (!h || learnedCodes.has(h)) return;
    learnedCodes.add(h);
    const sim = await simulateRoundTrip(clients.http, { router: book.pancakeV2.router, wbnb: book.WBNB as Address, token: p.token as Address, sizeWei: parseEther('0.001') }).catch(() => null);
    if (!sim || sim.ok || (sim.stage !== 'sell' && sim.stage !== 'approve')) return; // still sells, or can't tell
    const winners = await db!.codeWinners(h, p.launchId ?? '').catch(() => Number.MAX_SAFE_INTEGER);
    if (winners >= 2) return log(`[flags] ${p.token} trapped us, but its code also made ${winners} winners: shared template, not flagged`);
    const reason = `auto: code of ${p.symbol ?? ''} ${p.token} blocks sells (TRAPPED: ${sim.error.slice(0, 80)})`;
    if (await db!.addFlag({ kind: 'code', value: h, reason, source: 'auto' }).catch(() => false)) {
      log(`[flags] learned code ${h.slice(0, 12)}… from ${p.token} (sells blocked)`);
      void loadFlags().catch(() => {});
    }
  })();
};

// ---- launch checks: mint, LP lock, upgradeable, price (off the hot path) ----
// Learned scam templates: a forged-supply drain proves the token code itself is malicious (an LP pull
// does not: plain ERC-20 code is used by honest and rug launches alike), so only those are learned.
const scamCodes = new Set<string>();
const learnScam = (codeHash: string, token: string) => {
  if (scamCodes.has(codeHash)) return void db?.saveScamCode(codeHash, token).catch(() => {});
  scamCodes.add(codeHash);
  log(`[scam] learned contract template ${codeHash.slice(0, 12)}… from ${token}`);
  db?.saveScamCode(codeHash, token).catch((e: Error) => log(`[scam] save failed: ${errMsg(e)}`));
};
const launchChecks = new LaunchCheckWatcher(
  clients.http,
  scamCodes,
  (t) => ownership.ownerOf(t),
  ({ check: c, launch: l }) => {
    if (c.lp === 'drained' && c.supplyForged && c.codeHash) learnScam(c.codeHash, l.token);
    if (c.lp === 'removed' || c.lp === 'drained') learnWallets(l, c.lp === 'removed' ? 'LP pulled' : 'pool drained');
    trader.consider(l, l.detectedAt ?? Date.now(), c); // PAPER, or LIVE when the gate is active
    if (c.knownScam && c.n === 1) log(`[scam] ${l.token} matches a known scam template`);
    if (c.n === 1 || c.lp === 'removed' || c.lp === 'drained') {
      const unlock = c.lpUnlockAt === null ? '' : c.lpUnlockAt === Number.MAX_SAFE_INTEGER ? ' until forever' : ` until ${new Date(c.lpUnlockAt).toISOString().slice(0, 10)}`;
      log(`[check] ${l.token} mint=${c.mint}${c.upgradeable ? ' PROXY' : ''} lp=${c.lp}${unlock}${c.lp === 'removed' ? ' (LIQUIDITY PULLED)' : c.lp === 'drained' ? (c.supplyForged ? ' (POOL DRAINED: forged supply dumped)' : ' (POOL DRAINED)') : ''} #${c.n}`);
    }
    db?.saveCheck(c);
    redis?.publishCheck(c);
  },
);
// what earlier runs decided (no double entries, no verdicts overwritten as "too-old" after a restart)
const priorReady = db
  ? db.priorDecisions().catch((e: Error) => {
      log(`[paper] prior decisions not loaded: ${errMsg(e)}`);
      return null;
    })
  : Promise.resolve(null);
if (db) {
  // scam templates first, so resumed launches are compared against them
  (async () => {
    try {
      for (const h of await db.scamCodes()) scamCodes.add(h);
      const old = await db.drainedWithoutCode(cfg.CHAIN_ID);
      for (const r of old) {
        const h = await launchChecks.codeHash(r.token).catch(() => null);
        await db.setCodeHash(r.id, h);
        if (h) learnScam(h, r.token);
      }
      if (scamCodes.size) log(`[scam] ${scamCodes.size} known scam templates`);
    } catch (e) {
      log(`[scam] load failed: ${errMsg(e as Error)}`);
    }
    // resumed launches are re-checked only after the trader knows what earlier runs decided (seeded below)
    await priorReady;
    return db.launchesMissingChecks(cfg.CHAIN_ID);
  })().then(
    (rows) => {
      if (rows.length) log(`[check] resuming ${rows.length} launches from the last 24 h (unchecked, or not yet rugged)`);
      for (const r of rows) launchChecks.track(r.launch, r.detectedAt);
    },
    (e: Error) => log(`[check] backfill skipped: ${errMsg(e)}`),
  );
  // name / symbol / decimals for rows checked before metadata was read (a few at a time, off the hot path)
  void (async () => {
    try {
      const rows = await db.launchesMissingMeta(cfg.CHAIN_ID);
      if (!rows.length) return;
      let done = 0;
      for (let i = 0; i < rows.length; i += 8) {
        await Promise.all(
          rows.slice(i, i + 8).map(async (r) => {
            const m = await launchChecks.tokenMeta(r.token);
            await db!.saveMeta(r.id, m);
            if (m.symbol) done++;
          }),
        );
      }
      log(`[check] token metadata backfilled for ${done}/${rows.length} launches (reload the feed to see symbols)`);
    } catch (e) {
      log(`[check] metadata backfill stopped: ${errMsg(e as Error)}`);
    }
  })();
}

// ---- Phase 5 paper trading + Phase 7 LIVE gate ----
const bnb = (w: bigint) => (Number(w) / 1e18).toFixed(6);
// LIVE: real book trades through the signer only when MODE=LIVE + boot checks + armed (shared/live.ts)
let gasPriceWei = 100_000_000n;
const liveGate = new LiveGate({
  mode: cfg.MODE,
  chainId: cfg.CHAIN_ID,
  wbnb: book.WBNB,
  maxBnbPerTrade: cfg.MAX_BNB_PER_TRADE,
  client: clients.http,
  logsClient: clients.ws ?? clients.http,
  userStore: db
    ? (executor) => {
        const key = `eb.users.${cfg.CHAIN_ID}.${executor.toLowerCase()}`;
        return {
          load: async () => (await db!.configValue(key)) as { users: string[]; scannedTo: string } | null,
          save: (v) => db!.setConfigValue(key, v),
        };
      }
    : undefined,
  eventStore: db
    ? (executor) => {
        const key = `eb.events.${cfg.CHAIN_ID}.${executor.toLowerCase()}`;
        return {
          loadPosition: async () => {
            const v = (await db!.configValue(key)) as { scannedTo?: string } | null;
            return v?.scannedTo ? BigInt(v.scannedTo) : null;
          },
          savePosition: (b) => db!.setConfigValue(key, { scannedTo: b.toString() }),
          write: (rows) => db!.writeEbEvents(rows),
        };
      }
    : undefined,
  gasPrice: () => gasPriceWei,
  readArm: (book) => (redis ? redis.liveArm(book) : Promise.resolve(null)),
  log,
  alert: (text) => redis?.publishAlert({ kind: 'engine', text }),
});
liveGate.start();
const tag = (p: Position) => (p.mode === 'LIVE' ? 'LIVE' : 'PAPER');
const posJson = (p: Position) => ({
  ...p,
  pnlWei: realizedPnlWei(p),
});
// sell probes: shared sell sims per held token, timeline to sell_probes (docs/exit-sweep.md)
const probes = new SellProbes(cfg.SELL_PROBE_MS, db ? (p) => db.saveProbe(p) : undefined);
const managerCfg = {
  probes,
  resimMs: cfg.SELL_PROBE_MS,
  router: book.pancakeV2.router,
  wbnb: book.WBNB,
  ladder: parseLadder(cfg.TP_LADDER),
  stopLossPct: cfg.STOP_LOSS_PCT,
  trailPct: cfg.TRAIL_PCT,
  maxHoldMs: cfg.MAX_HOLD_MIN * 60_000,
  blockDropPct: cfg.EMERGENCY_BLOCK_DROP_PCT,
  fromEntryPct: cfg.EMERGENCY_FROM_ENTRY_PCT,
  maxSellTaxBps: cfg.MAX_SELL_TAX_BPS,
};
// the real book's events (DB, alerts, caps); Scout positions use the same ones
const bookEvents: ManagerEvents = {
    onSellAttempt: (a) => db?.saveSellAttempt(a),
    onTrade: (p, t) => {
      db?.saveTrade(t);
      const name = p.symbol ?? p.token;
      if (t.side === 'buy') {
        redis?.publishAlert({ kind: 'buy', positionId: p.id, text: `${tag(p)} BUY ${name} [${p.profile}] ${bnb(t.quoteWei)} BNB · ${t.detail}` });
        return;
      }
      const m = t.multiple !== null ? ` (${t.multiple.toFixed(2)}x)` : '';
      const tx = t.txHash ? ` · ${t.txHash}` : '';
      log(`[trade] ${tag(p)} SELL ${name} ${t.reason} → ${bnb(t.quoteWei)} BNB${m}${tx}`);
      redis?.publishAlert({ kind: t.reason === 'emergency' ? 'emergency' : 'sell', positionId: p.id, text: `${tag(p)} SELL ${name} ${t.reason}${m} → ${bnb(t.quoteWei)} BNB · ${t.detail}${tx}` });
    },
    onUpdate: (p) => {
      db?.savePosition(p);
      redis?.publishPosition(posJson(p));
    },
    onClose: (p) => {
      // a recovered position's loss at the trap was already counted: add only what the retry changed
      const base = recoveredBase.get(p.id);
      recoveredBase.delete(p.id);
      guards.onClose(realizedPnlWei(p) - (base ?? 0n), p.status === 'trapped' && base === undefined);
      if (p.status === 'trapped' && p.launchId && !p.launchId.startsWith('scout:')) learnTrapped(p);
      if (p.mode === 'LIVE' && p.entry && p.exitReason?.startsWith('emergency'))
        void learnBait({ token: p.token, pair: p.pair, symbol: p.symbol, buyBlock: p.entry.block }).catch((e: Error) => log(`[bait] learn failed: ${errMsg(e)}`));
      const pnl = realizedPnlWei(p);
      redis?.publishAlert({
        kind: p.status === 'trapped' ? 'trapped' : 'close',
        positionId: p.id,
        text: `${tag(p)} ${p.status === 'trapped' ? 'TRAPPED' : 'CLOSED'} ${p.symbol ?? p.token} [${p.profile}] pnl ${pnl >= 0n ? '+' : ''}${bnb(pnl)} BNB · ${p.exitReason ?? ''}`,
      });
    },
    log,
};
const manager = new PositionManager(clients.http, managerCfg, bookEvents, liveGate.seller());
// shadow lanes: launches the real rules skip, real exits unless the lane overrides them;
// DB only (no Redis, no alerts, no caps)
const laneCfg = (x?: LaneExits) => ({
  ...managerCfg,
  ...(x?.ladder && { ladder: x.ladder }),
  ...(x?.stopLossPct !== undefined && { stopLossPct: x.stopLossPct }),
  ...(x?.trailPct !== undefined && { trailPct: x.trailPct }),
  ...(x?.maxHoldMin !== undefined && { maxHoldMs: x.maxHoldMin * 60_000 }),
});
const shadowLanes: ShadowLane[] = SHADOW_LANES.map((l) => ({
  name: l.name,
  ignore: new Set(l.ignore),
  maxOpen: cfg.SHADOW_MAX_OPEN,
  flagged: l.flagged,
  obeyFlags: l.obeyFlags,
  obeyRisk: l.obeyRisk,
  ...(l.sizeBnb && { sizeWei: parseEther(String(l.sizeBnb)) }),
  manager: new PositionManager(clients.http, laneCfg(l.exits), {
    onTrade: (_p, t) => db?.saveTrade(t),
    onUpdate: (p) => db?.savePosition(p),
    onClose: (p) => {
      if (p.status === 'trapped' && p.launchId) learnTrapped(p);
    },
    log: () => {},
  }),
}));
// ---- Phase 4 risk features (risk/features.ts): recorded per launch; RISK_RULES marks refuse entries ----
const riskCheck = new RiskFeatureCheck(
  { logs: originClient as unknown as PublicClient, sim: clients.http as unknown as PublicClient },
  { router: book.pancakeV2.router, wbnb: book.WBNB as Address, smallWei: parseEther(String(cfg.PAPER_SIZE_BNB)), bigWei: parseEther(String(cfg.RISK_BIG_BNB)) },
);
const riskRules = new Set(cfg.RISK_RULES.split(',').map((s) => s.trim()).filter(Boolean));
const riskSaved = new Set<string>();
const riskOf = async (l: LaunchLite, _c: unknown): Promise<string[]> => {
  const p = riskCheck.of(l, originOf(l));
  if (!riskSaved.has(l.id)) {
    riskSaved.add(l.id);
    if (riskSaved.size > 20_000) riskSaved.delete(riskSaved.values().next().value!);
    void p.then((f) => db?.saveRiskFeatures(f)).catch((e: Error) => log(`[risk] save failed: ${errMsg(e)}`));
  }
  if (!riskRules.size) return [];
  const f = await withTimeout(p, cfg.RISK_WAIT_MS);
  const out = f ? riskReasons(f.marks, riskRules) : [];
  if (out.length) log(`[risk] ${l.token} refused: ${out.join(', ')} (score ${f!.score})`);
  return out;
};
// ---- sniper-bait gate (risk/poolFlow.ts, 2026-12-08): who bought the pool before us ----
const poolFlow = new PoolFlow(originClient);
const isBait = (w: string) => flags.has('wallet', w);
const flowOf = async (l: LaunchLite): Promise<FlowVerdict | null> => {
  if (l.source !== 'v2' || l.pool.length !== 42) return { reasons: [], independent: cfg.ENTRY_MIN_BUYERS }; // not our route anyway
  if (l.block === undefined && l.txHash) l.block = (await originClient.getTransactionReceipt({ hash: l.txHash })).blockNumber;
  if (l.block === undefined) return null;
  const f = await poolFlow.read(l.pool as Address, l.block, {
    wbnb: book.WBNB as Address,
    executor: liveGate.executorAddress,
    isFlagged: isBait,
    minBuyBnb: cfg.ENTRY_MIN_BUYER_BNB,
    enough: cfg.ENTRY_MIN_BUYERS,
    maxLookups: 30,
    exclude: [l.deployer],
  });
  return { reasons: flowReasons(f, { isFlagged: isBait, minBuyers: cfg.ENTRY_MIN_BUYERS }), independent: f.independent.length };
};
/**
 * A LIVE buy the LP pull ended: when the pull came within BAIT_LEARN_WITHIN_BLOCKS of our buy and nobody
 * else bought, every wallet that swapped the pool is the bait network: flag them (next time `bait-seeded`).
 */
const baitLearned = new Set<string>();
const learnBait = async (p: { token: Address; pair: Address; symbol: string | null; buyBlock: bigint }) => {
  const within = cfg.BAIT_LEARN_WITHIN_BLOCKS;
  if (!db || !within || baitLearned.has(p.pair.toLowerCase())) return;
  baitLearned.add(p.pair.toLowerCase());
  const head = await originClient.getBlockNumber();
  const to = p.buyBlock + BigInt(within) + 5n;
  const f = await poolFlow.read(p.pair, p.buyBlock > 100n ? p.buyBlock - 100n : 0n, {
    toBlock: to < head ? to : head,
    wbnb: book.WBNB as Address,
    executor: liveGate.executorAddress,
    isFlagged: () => false,
    minBuyBnb: cfg.ENTRY_MIN_BUYER_BNB,
    enough: Number.MAX_SAFE_INTEGER,
    maxLookups: 60,
  });
  const ws = baitWallets(f, p.buyBlock, within, cfg.ENTRY_MIN_BUYER_BNB);
  if (!ws?.length) return;
  const why = `auto: bait network: LP pulled ${f.burnBlock! - p.buyBlock} blocks after our LIVE buy of ${p.symbol ?? ''} ${p.token}, no other buyer`;
  let added = 0;
  for (const w of ws) if (await db.addFlag({ kind: 'wallet', value: w, reason: why.slice(0, 250), source: 'auto' }).catch(() => false)) added++;
  if (added) {
    log(`[bait] learned ${added} bait wallet(s) from ${p.symbol ?? p.token} (LP pulled +${f.burnBlock! - p.buyBlock} blocks after our buy)`);
    void loadFlags().catch(() => {});
  }
};
log(
  cfg.ENTRY_MIN_BUYERS > 0
    ? `[bait] entry needs ${cfg.ENTRY_MIN_BUYERS} independent buyers (≥ ${cfg.ENTRY_MIN_BUYER_BNB} BNB) · honest paper pull +${cfg.BAIT_PULL_BLOCKS} blocks · learn within ${cfg.BAIT_LEARN_WITHIN_BLOCKS} blocks`
    : '[bait] buyer gate OFF (ENTRY_MIN_BUYERS=0)',
);
// backfill: learn the bait network from LIVE buys the LP pull already ended (last 3 days), one at a time
if (db && cfg.BAIT_LEARN_WITHIN_BLOCKS > 0) {
  void db
    .liveEmergencies(72)
    .then(async (list) => {
      for (const p of list) await learnBait(p).catch((e: Error) => log(`[bait] backfill ${p.symbol ?? p.token}: ${errMsg(e)}`));
      if (list.length) log(`[bait] checked ${list.length} earlier LIVE LP-pull exits for bait wallets`);
    })
    .catch((e: Error) => log(`[bait] backfill skipped: ${errMsg(e)}`));
}
const trader = new PaperTrader(
  clients.http,
  {
    wbnb: book.WBNB,
    router: book.pancakeV2.router,
    sizeWei: parseEther(String(cfg.PAPER_SIZE_BNB)),
    maxAgeMs: cfg.ENTRY_MAX_AGE_SEC * 1000,
    maxRunup: cfg.ENTRY_MAX_RUNUP,
    maxBuyTaxBps: cfg.ENTRY_MAX_BUY_TAX_BPS,
    maxSellTaxBps: cfg.ENTRY_MAX_SELL_TAX_BPS,
    maxRoundTripBps: cfg.MAX_ROUND_TRIP_BPS,
    redFlags: (l, c) => redFlagsOf(l, c),
    flagsRealOnly: cfg.RED_FLAGS_ENFORCE && !cfg.RED_FLAGS_SHADOW,
    ...(cfg.RISK_FEATURES && { risk: (l, c) => riskOf(l, c) }),
    realIgnore: new Set(cfg.REAL_IGNORE_REASONS.split(',').map((s) => s.trim()).filter((s) => s && !NEVER.has(s))),
    ...(cfg.ENTRY_MIN_BUYERS > 0 && { flow: (l: LaunchLite) => flowOf(l) }),
    ...(cfg.BAIT_PULL_BLOCKS > 0 && { pullAfterBlocks: cfg.BAIT_PULL_BLOCKS }),
  },
  manager,
  guards,
  // unknown after a restart: start a check now, the next launch check picks it up
  (t) => ownership.statusOf(t) ?? (ownership.track(t), null),
  (v) => db?.saveVerdict(v),
  log,
  cfg.SHADOW_LANES ? shadowLanes : [],
  liveGate.entry(),
);
log(
  `[paper] size ${cfg.PAPER_SIZE_BNB} BNB · TP ${cfg.TP_LADDER} + trail ${cfg.TRAIL_PCT}% · SL -${cfg.STOP_LOSS_PCT}% · ` +
    `max hold ${cfg.MAX_HOLD_MIN} min · max open ${cfg.MAX_OPEN_POSITIONS} · red flags: ${cfg.RED_FLAGS_ENFORCE ? (cfg.RED_FLAGS_SHADOW ? 'enforced' : 'enforced on the real book, shadows ignore them') : 'not enforced'}${cfg.MODE === 'LIVE' ? ` · MODE=LIVE: real book goes live once ready + armed (${liveGate.configured ? 'configured' : 'NOT configured'})` : ''}`,
);
// registered before the resume step awaits priorReady, so the trader is seeded first
void priorReady.then((prior) => {
  if (!prior) return;
  trader.seedPrior(prior);
  log(`[paper] prior decisions: ${prior.verdicts.length} verdicts, ${prior.positions.length} positions (last 24 h)`);
});
if (db) {
  db.openPositions().then(
    (ps) => {
      for (const p of ps) {
        const lane = shadowLanes.find((l) => l.name === p.profile);
        if (lane) lane.manager.restore(p);
        else if (isScout(p.profile)) scoutManager.restore(p);
        else if (!isShadow(p.profile)) manager.restore(p);
      }
      if (ps.length) log(`[paper] resumed ${ps.length} open positions`);
    },
    (e: Error) => log(`[paper] could not load open positions: ${errMsg(e)}`),
  );
}
// daily caps survive restarts: seed today's spend and realized PnL from before this process started
if (db) {
  const bootAt = new Date();
  db.todayBook(cfg.MODE, bootAt).then(
    (t) => guards.seed(t),
    (e: Error) => log(`[guard] could not seed today's spend / PnL: ${errMsg(e)}`),
  );
}

// ---- trapped-position recovery: tokens that froze transfers and then sell again ----
const recoveredBase = new Map<string, bigint>(); // position id → pnl already booked at the trap
const managerOf = (p: Position) =>
  shadowLanes.find((l) => l.name === p.profile)?.manager ?? (isScout(p.profile) ? scoutManager : isShadow(p.profile) ? null : manager);
const recovery = db
  ? new TrapRecovery({
      client: clients.http,
      router: book.pancakeV2.router,
      wbnb: book.WBNB,
      executor: () => (liveGate.status().executor as Address | null) ?? null,
      load: (id) => db.trappedPositions(cfg.TRAP_RECOVERY_WINDOW_HOURS, id, cfg.TRAP_RECOVERY_LIVE_WINDOW_DAYS * 24),
      revive: (p, qty, why) => managerOf(p)?.revive(p, qty, why) ?? 'no book for that profile',
      gasPriceWei: () => gasPriceWei,
      log,
      onRecovering: (p, c) => {
        if (!isShadow(p.profile)) recoveredBase.set(p.id, realizedPnlWei(p));
        const msg = `${tag(p)} RECOVERY ${p.symbol ?? p.token} [${p.profile}]: sells again, ~${bnb(c.valueWei)} BNB (pool ${(Number(c.poolWei) / 1e18).toFixed(1)} BNB) → ${p.profile === 'scout' ? 'reopened (yours to sell)' : 'selling'}`;
        log(`[recover] ${msg}`);
        if (!isShadow(p.profile)) redis?.publishAlert({ kind: 'manual', positionId: p.id, text: msg });
      },
      minPoolBnb: cfg.TRAP_RECOVERY_MIN_POOL_BNB,
      minValueX: 3,
      retryMs: 10 * 60_000,
      liveWindowHours: cfg.TRAP_RECOVERY_LIVE_WINDOW_DAYS * 24,
    })
  : null;
if (recovery && cfg.TRAP_RECOVERY) {
  const sweep = () => void recovery.sweep(cfg.TRAP_RECOVERY_WINDOW_HOURS).catch((e: Error) => log(`[recover] sweep failed: ${errMsg(e)}`));
  setTimeout(sweep, 30_000).unref();
  setInterval(sweep, cfg.TRAP_RECOVERY_EVERY_MS).unref();
  log(`[recover] retrying TRAPPED positions of the last ${cfg.TRAP_RECOVERY_WINDOW_HOURS} h (LIVE: ${cfg.TRAP_RECOVERY_LIVE_WINDOW_DAYS} d, after any timed lock) every ${Math.round(cfg.TRAP_RECOVERY_EVERY_MS / 1000)} s`);
}

// ---- Scout tokens (docs/scout.md): 48 h+ tokens that keep passing the Scout standard ----
// Own position manager: manual exits = emergencies only (the owner sells); auto = the SCOUT_* exits.
const scoutManager = new PositionManager(
  clients.http,
  {
    ...managerCfg,
    ladder: parseLadder(cfg.SCOUT_TP_LADDER),
    stopLossPct: cfg.SCOUT_SL_PCT,
    trailPct: cfg.SCOUT_TRAIL_PCT,
    maxHoldMs: Number.POSITIVE_INFINITY,
    fromEntryPct: cfg.SCOUT_EMERGENCY_FROM_ENTRY_PCT,
    bnbUsd: () => stack?.quotes.bnbUsd ?? 0,
    trapAfterFails: cfg.SCOUT_TRAP_AFTER_FAILS,
    reviveReopens: true,
  },
  bookEvents,
  liveGate.seller(),
);
const SCOUT_MODE_KEY = 'lh:scout:mode';
let scoutMode: 'manual' | 'auto' = 'manual';
const scoutTimer = setInterval(() => {
  void redis
    ?.get(SCOUT_MODE_KEY)
    .then((v) => {
      const m = v === 'auto' ? 'auto' : 'manual';
      if (m !== scoutMode) log(`[scout] mode → ${m}`);
      scoutMode = m;
    })
    .catch(() => {}); // Redis down: keep the last mode
  // dashboard "re-check now" requests (POST /scout/:token/recheck)
  void redis
    ?.popSet('lh:scout:recheck', 20)
    .then((ts) => ts.forEach((t) => scout?.recheckSoon(t)))
    .catch(() => {});
}, 5_000);
scoutTimer.unref();
// GeckoTerminal: Scout candidates and holder counts (one client, so the rate-limit spacing is shared)
const gecko = cfg.SCOUT_GECKO ? new GeckoTerminal(book.WBNB, { pages: cfg.SCOUT_GECKO_PAGES }) : undefined;
// GoPlus: top holders when GeckoTerminal has no top-10 breakdown (scout/goplus.ts)
const goplus = cfg.SCOUT_GOPLUS ? new GoPlus() : undefined;
// 4 h candles for the buy timing (SCOUT_CANDLE_4H); a separate GT client when GT discovery is off
const candleSource = cfg.SCOUT_CANDLE_4H === 'off' ? undefined : (gecko ?? new GeckoTerminal(book.WBNB, { pages: 1 }));
const scout =
  cfg.SCOUT && db
    ? new Scout({
        chainId: cfg.CHAIN_ID,
        wbnb: book.WBNB as Address,
        router: book.pancakeV2.router,
        v2Factory: book.pancakeV2.factory,
        client: clients.http as unknown as PublicClient,
        dex: new DexScreener(),
        gecko,
        store: db,
        checker: new LaunchChecker(clients.http as unknown as PublicClient, scamCodes),
        execSim: (a) => {
          const e = liveGate.entry('scout');
          return e ? e.simulateBuy(a) : Promise.resolve(null); // no LIVE: the router sim decides alone
        },
        ...(gecko && { holderInfo: (t: string) => gecko.holders(t) }),
        ...(goplus && { goplus: (t: string) => goplus.holders(t) }),
        ...(candleSource && { candles: (pool: string, t: string, fresh: boolean) => candleSource.candles4h(pool, t, fresh), candleMode: cfg.SCOUT_CANDLE_4H }),
        holders: new HolderIndex(originClient as unknown as PublicClient, redis ?? { get: async () => null, set: async () => {} }),
        redFlags: (x) => {
          if (!flags.size) return [];
          const l = x.launch;
          const hits = flags.match({ token: x.token, codeHash: x.codeHash, symbol: x.symbol, name: x.name, creator: l?.deployer, lpAdder: l?.lpAdder, funder: l?.funder, launcher: l?.launcher });
          return [...new Set(hits.map((h) => `${h.flag.kind}${h.flag.kind === 'wallet' ? `(${h.on})` : ''}: ${h.flag.reason}`.slice(0, 80)))];
        },
        verified: (t) => verification.check(t),
        bnbUsd: () => stack?.quotes.bnbUsd ?? 0,
        thresholds: {
          minAgeH: cfg.SCOUT_MIN_AGE_H,
          maxAgeD: cfg.SCOUT_MAX_AGE_D,
          minLiqUsd: cfg.SCOUT_MIN_LIQ_USD,
          minLiqOfPeak: cfg.SCOUT_MIN_LIQ_OF_PEAK,
          minLpSafeBps: cfg.SCOUT_MIN_LP_SAFE_BPS,
          minLockDays: cfg.SCOUT_MIN_LOCK_DAYS,
          maxTaxBps: cfg.SCOUT_MAX_TAX_BPS,
          minHolders: cfg.SCOUT_MIN_HOLDERS,
          maxTop10Bps: cfg.SCOUT_MAX_TOP10_BPS,
          maxInsiderBps: cfg.SCOUT_MAX_INSIDER_BPS,
          minVol24Usd: cfg.SCOUT_MIN_VOL24_USD,
          minTxns24: cfg.SCOUT_MIN_TXNS24,
          minBuyShare: cfg.SCOUT_MIN_BUY_SHARE,
          maxDrawdown: cfg.SCOUT_MAX_DRAWDOWN,
          removeAfter: cfg.SCOUT_REMOVE_AFTER,
        },
        checkMs: cfg.SCOUT_CHECK_MIN * 60_000,
        passingCheckMs: cfg.SCOUT_PASSING_CHECK_MIN * 60_000,
        smallWei: parseEther('0.01'),
        bigWei: parseEther(String(cfg.RISK_BIG_BNB)),
        onPassing: (r) => void scoutAutoBuy(r),
        onFailing: (r) => scoutFailing(r),
        publish: (r) => redis?.publishScout({ token: r.token, status: r.status, score: r.score, failedGate: r.failedGate, checkedAt: r.checkedAt }),
        log,
      })
    : null;
const scoutBuyer = scout
  ? new ScoutBuyer(
      clients.http as unknown as PublicClient,
      {
        router: book.pancakeV2.router,
        wbnb: book.WBNB as Address,
        maxBnb: cfg.SCOUT_MAX_BNB,
        maxBnbPerTrade: cfg.MAX_BNB_PER_TRADE,
        maxOpen: cfg.SCOUT_MAX_OPEN,
        maxTaxBps: cfg.SCOUT_MAX_TAX_BPS,
        needResearch: cfg.SCOUT_AUTOBUY_NEED_RESEARCH,
        candleMode: cfg.SCOUT_CANDLE_4H,
      },
      scout,
      scoutManager,
      guards,
      () => liveGate.entry('scout'), // Scout has its own LIVE arm
      () => scoutMode,
      log,
    )
  : null;
/** Auto-buy size, never above the Scout cap (SCOUT_MAX_BNB and MAX_BNB_PER_TRADE); set by applySizes. */
let scoutAutoBnb = Math.min(cfg.SCOUT_AUTOBUY_BNB, cfg.SCOUT_MAX_BNB, cfg.MAX_BNB_PER_TRADE);

// ---- trade sizes: .env is the default, the dashboard's saved sizes override it (shared/settings.ts) ----
const sizeDefaults: EffectiveSizes = {
  liveBnb: liveGate.envSizeBnb ?? (Number(process.env.LIVE_SIZE_BNB) || 0.001),
  paperBnb: cfg.PAPER_SIZE_BNB,
  scoutMaxBnb: cfg.SCOUT_MAX_BNB,
  scoutAutoBnb: cfg.SCOUT_AUTOBUY_BNB,
  scoutMaxOpen: cfg.SCOUT_MAX_OPEN,
  scoutMinHolders: cfg.SCOUT_MIN_HOLDERS,
};
/** Apply sizes to the next buys. The caps (MAX_BNB_PER_TRADE, daily spend/loss) are not touched. */
const applySizes = (o: TradeSizes, by: string): EffectiveSizes => {
  const s = effectiveSizes(sizeDefaults, o, cfg.MAX_BNB_PER_TRADE);
  liveGate.setLiveSize(s.liveBnb);
  trader.setPaperSize(parseEther(String(s.paperBnb)));
  scoutBuyer?.setMaxBnb(s.scoutMaxBnb);
  scoutBuyer?.setMaxOpen(s.scoutMaxOpen);
  scout?.setMinHolders(s.scoutMinHolders);
  scoutAutoBnb = s.scoutAutoBnb;
  const src = (k: keyof TradeSizes) => (o[k] === undefined ? '' : '*');
  log(
    `[sizes] ${by}: live ${s.liveBnb}${src('liveBnb')} · paper ${s.paperBnb}${src('paperBnb')} · scout max ${s.scoutMaxBnb}${src('scoutMaxBnb')} · ` +
      `scout auto ${s.scoutAutoBnb}${src('scoutAutoBnb')} BNB · scout max open ${s.scoutMaxOpen}${src('scoutMaxOpen')} · scout min holders ${s.scoutMinHolders}${src('scoutMinHolders')} (* = dashboard, else .env; cap ${cfg.MAX_BNB_PER_TRADE} BNB/trade)`,
  );
  return s;
};
// before discovery starts, so the first buy already uses the saved sizes; no DB = .env sizes
applySizes(
  db
    ? await db.configValue(TRADE_SIZES_KEY).then(parseTradeSizes, (e: Error) => {
        log(`[sizes] saved sizes not loaded (${errMsg(e)}), using .env`);
        return {};
      })
    : {},
  'boot',
);
/** Auto mode: one buy per token, the first time a check finds it passing (and research when required). */
const scoutAutoBuy = async (r: ScoutRow) => {
  if (scoutMode !== 'auto' || !scoutBuyer || r.autoBought || scoutManager.holds(r.token as Address, true)) return;
  if (cfg.SCOUT_AUTOBUY_NEED_RESEARCH && r.research !== 'legit') {
    // ask the API to research it (it owns the Claude key and the daily cap); the buy waits for "legit"
    if (!r.research) void redis?.set(`lh:scout:research:want:${r.token}`, String(Date.now())).catch(() => {});
    return;
  }
  // buy timing: wait (no attempt used up) until the 4 h candle is bullish; re-checked every passing check
  if (cfg.SCOUT_CANDLE_4H !== 'off' && !r.candle4h?.bullish) return;
  if (scoutBuyer.precheck(r, scoutAutoBnb)) return;
  r.autoBought = true; // one attempt per token, ever (saved below)
  void db?.saveScout(r).catch(() => {});
  const res = await scoutBuyer.buy(r.token, scoutAutoBnb, 'auto', 'scout-auto');
  log(`[scout] autobuy ${r.symbol ?? r.token}: ${res.message}`);
  redis?.publishAlert({ kind: 'manual', text: `Scout AUTO BUY ${r.symbol ?? r.token} ${scoutAutoBnb} BNB: ${res.ok ? 'filled' : 'refused'}: ${res.message}`.slice(0, 300) });
};
/** A held token failed the standard: auto-exit positions sell after SCOUT_EXIT_ON_FAIL failures in a row. */
const scoutFailing = (r: ScoutRow) => {
  // every open position in the token (the bot's and members'): each has its own lot and exit mode
  const held = scoutManager.list().filter((x) => x.token === r.token);
  if (!held.length) return;
  if (r.rugged) return scoutManager.flag(r.token as Address, `Scout: rugged (${r.failReason ?? 'LP'})`);
  if (!cfg.SCOUT_EXIT_ON_FAIL || r.failStreak < cfg.SCOUT_EXIT_ON_FAIL) return;
  for (const p of held) {
    if (p.exitMode !== 'auto') continue;
    const err = scoutManager.manualSell(p.id, 100, false, `scout: failed ${r.failedGate} ${r.failStreak}x`);
    log(`[scout] ${r.symbol ?? r.token} failed the standard ${r.failStreak}x (${r.failedGate}: ${r.failReason}) → sell all (pos ${p.id.slice(0, 8)}): ${err ?? 'queued'}`);
  }
};
if (scout) void scout.start().catch((e: Error) => log(`[scout] start failed: ${errMsg(e)}`));
else log(`[scout] off (${cfg.SCOUT ? 'needs the database' : 'SCOUT=false'})`);

const refreshGas = () =>
  clients.http.getGasPrice().then(
    (g) => {
      gasPriceWei = g;
      manager.gasPriceWei = g;
      scoutManager.gasPriceWei = g;
      for (const l of shadowLanes) l.manager.gasPriceWei = g;
    },
    () => {},
  );
void refreshGas();
const gasTimer = setInterval(() => void refreshGas(), 60_000);
// builder inclusion / latency per hour (spec §8 builder_stats), so it survives restarts
const builderTimer = setInterval(() => db?.saveBuilderWindows(liveGate.builderWindows()), 60_000);
builderTimer.unref();
gasTimer.unref();
const killTimer = setInterval(() => {
  void redis?.killSwitch().then((on) => {
    if (on !== null) guards.setKill(on);
  });
}, 3_000);
killTimer.unref();

// ---- operator commands (dashboard / Telegram): exits on the real paper book only ----
redis?.onCommands((c) => {
  if (c.cmd === 'scout-buy') {
    // the owner's manual Scout buy: dashboard only (docs/scout.md); every cap and the kill switch apply
    if (!c.by.startsWith('dashboard')) return 'Scout buys come from the dashboard only';
    if (!scoutBuyer) return 'Scout is off';
    return scoutBuyer.buy(c.token, c.bnb, 'manual', c.by).then((r) => {
      log(`[cmd] scout buy ${c.token} ${c.bnb} BNB by ${c.by}: ${r.message}`);
      if (r.ok) redis.publishAlert({ kind: 'manual', text: `Scout MANUAL BUY ${scout?.get(c.token)?.symbol ?? c.token} ${c.bnb} BNB by ${c.by}: ${r.message}`.slice(0, 300) });
      return r;
    });
  }
  if (c.cmd === 'user-buy') return memberBuy(c);
  if (c.cmd === 'sweep') {
    // hot wallet -> cold wallet only (the signer enforces the recipient); dashboard only
    if (!c.by.startsWith('dashboard')) return 'sweeps come from the dashboard only';
    if (c.asset === 'token' && !c.token) return 'token address missing';
    const amount = c.amount === 'all' ? ('all' as const) : BigInt(c.amount);
    return liveGate.sweep(c.asset === 'bnb' ? { asset: 'bnb', amount } : { asset: 'token', token: c.token as `0x${string}`, amount }, c.by);
  }
  if (c.cmd === 'trade-sizes') {
    // sizes only, dashboard only; the API saved them already (re-checked here against the caps)
    if (!c.by.startsWith('dashboard')) return 'trade sizes come from the dashboard only';
    const s = applySizes(c.sizes, `set by ${c.by}`);
    return Promise.resolve({ ok: true, message: `next buys: live ${s.liveBnb} · paper ${s.paperBnb} · Scout max ${s.scoutMaxBnb} · Scout auto ${s.scoutAutoBnb} BNB · up to ${s.scoutMaxOpen} Scout positions open · Scout min holders ${s.scoutMinHolders}` });
  }
  if (c.cmd === 'exit-mode') {
    if (!scoutManager.find(c.positionId)) return 'exit mode applies to open Scout positions only';
    const err = scoutManager.setExitMode(c.positionId, c.mode);
    log(`[cmd] exit mode ${c.mode} ${c.positionId} by ${c.by}: ${err ?? 'ok'}`);
    return err ? err : Promise.resolve({ ok: true, message: `exits now ${c.mode}` });
  }
  if (c.cmd === 'sell-order') {
    if (!scoutManager.find(c.positionId)) return 'sell orders apply to open Scout positions only';
    const err =
      c.action === 'add'
        ? c.order
          ? scoutManager.addSellOrder(c.positionId, c.order, c.by)
          : 'no order given'
        : c.orderId
          ? scoutManager.cancelSellOrder(c.positionId, c.orderId)
          : 'no order id given';
    log(`[cmd] sell order ${c.action} ${c.positionId} by ${c.by}: ${err ?? 'ok'}`);
    return err ? err : Promise.resolve({ ok: true, message: c.action === 'add' ? 'sell order added' : 'sell order cancelled' });
  }
  if (c.cmd === 'recover') {
    if (!recovery) return 'recovery needs the database';
    return recovery.tryNow(c.positionId, c.by).then((m) => {
      log(`[cmd] retry sell ${c.positionId} by ${c.by}: ${m}`);
      return { ok: !m.startsWith('not yet') && !m.startsWith('no '), message: m };
    });
  }
  const lane = shadowLanes.find((l) => l.manager.find(c.positionId));
  if (lane) {
    // demo mode: its lane is the book on screen, so its (simulated) positions can be sold by hand
    return redis.get(DEMO_KEY).then((v) => {
      if (parseDemo(v)?.lane !== lane.name) return { ok: false, message: 'shadow positions are analysis only and follow their own exits' };
      const e = lane.manager.manualSell(c.positionId, c.pct, c.emergency, c.by);
      log(`[cmd] demo ${c.emergency ? 'emergency' : `sell ${c.pct}%`} ${c.positionId} by ${c.by}: ${e ?? 'queued'}`);
      return { ok: !e, message: e ?? 'queued: fills on the next block (demo)' };
    });
  }
  const book = scoutManager.find(c.positionId) ? scoutManager : manager;
  const p = book.find(c.positionId);
  const err = book.manualSell(c.positionId, c.pct, c.emergency, c.by);
  log(`[cmd] ${c.emergency ? 'emergency' : `sell ${c.pct}%`} ${c.positionId} by ${c.by}: ${err ?? 'queued'}`);
  if (!err && p) {
    redis.publishAlert({
      kind: 'manual',
      positionId: p.id,
      text: `MANUAL ${c.emergency ? 'EMERGENCY sell all' : `sell ${c.pct}%`} ${p.symbol ?? p.token} [${p.profile}] by ${c.by}`,
    });
  }
  return err;
}, (m) => log(`[redis] ${m}`));

// ---- discovery ----
const holder: { quotes?: { toBnb(q: `0x${string}`, a: bigint): number | undefined } } = {};

function onLaunch(e: LaunchEvent): void {
  const ms = Number(process.hrtime.bigint() - e.detectedAt) / 1e6;
  const liq = holder.quotes?.toBnb(e.quote, e.liquidityQuote ?? 0n);
  const notes = e.notes?.length ? ` [${e.notes.join(' ')}]` : '';
  log(
    `LAUNCH ${e.source.padEnd(15)} token=${e.token} pool=${e.pool.slice(0, 18)}... ` +
      `liq~${liq === undefined ? '?' : liq.toFixed(2)} BNB block=${e.block ?? '-'}${notes} (+${ms.toFixed(2)}ms)`,
  );
  feed.emit(e);
  db?.emit(e);
  redis?.emit(e);
  ownership.track(e.token);
  if (e.txHash) void originOf({ id: e.id, token: e.token, txHash: e.txHash }); // start the origin trace now
  launchChecks.track({ id: e.id, chainId: e.chainId, source: e.source, token: e.token, quote: e.quote, pool: e.pool, txHash: e.txHash, deployer: e.deployer, block: e.block, liquidityQuote: e.liquidityQuote });
}

const stack = createDiscovery(
  cfg,
  book,
  clients.http,
  onLaunch,
  (r, _e, err) => {
    if (r === 'decode-error') log(`[discovery] decode error: ${err ? errMsg(err) : '?'}`);
  },
  (e) => log(`[discovery] ${errMsg(e)}`),
);
holder.quotes = stack.quotes;
stack.scanner.useBlockClient(ws);

const price = new BnbPriceFeed(
  clients.http,
  stack.quotes,
  { factory: book.pancakeV2.factory, WBNB: book.WBNB, USDT: book.USDT },
  (e) => log(`[price] ${errMsg(e)}`),
);
const bnbUsd = await price.start();
log(
  `BNB ~ $${bnbUsd.toFixed(2)} · min liquidity ${cfg.MIN_LIQUIDITY_BNB} BNB · ` +
    `trading-enabled scan ${cfg.DISCOVERY_TRADING_ENABLED ? 'on' : 'off'}`,
);

// publicnode (2026-12-05): a topic-only subscription made of low-volume topics gets no logs at all,
// the same filter plus one busy topic works. V2 Swap (~25 logs/s) rides along as a carrier; its
// logs are dropped here and don't count as activity, so the silence watchdog still sees discovery.
const CARRIER_TOPIC = keccak256(toHex('Swap(address,uint256,uint256,uint256,uint256,address)'));
const carrierOn = cfg.LOG_CARRIER_TOPIC && !stack.discovery.topics.includes(CARRIER_TOPIC);
let carrierLogs = 0;
let lastLogAt = Date.now();
let unsubscribe: (() => Promise<void>) | undefined;
async function subscribe(): Promise<void> {
  if (unsubscribe) await unsubscribe();
  unsubscribe = await subscribeLogs(
    ws!,
    carrierOn ? [...stack.discovery.topics, CARRIER_TOPIC] : stack.discovery.topics,
    (l) => {
      if (carrierOn && l.topics[0] === CARRIER_TOPIC) {
        carrierLogs++;
        return;
      }
      lastLogAt = Date.now();
      stack.discovery.ingest(l);
    },
    (e) => log(`[logs] ${errMsg(e)}`),
  );
  lastLogAt = Date.now();
  log(`[logs] subscribed to ${stack.discovery.topics.length} topics${carrierOn ? ' + V2 Swap carrier' : ''}`);
}
await subscribe();

// ---- heads ----
const monitor = new HeadMonitor({
  client: ws,
  onHead: (h: HeadSample) => {
    if (cfg.LOG_EVERY_HEAD) log(`head #${h.number} lag ${h.lagMs}ms d${h.intervalMs ?? '-'}ms${h.gap ? ` GAP ${h.gap}` : ''}`);
    if (cfg.DISCOVERY_TRADING_ENABLED) void stack.scanner.scan(h.number);
    liveGate.head = BigInt(h.number);
    void manager.onHead(BigInt(h.number));
    void scoutManager.onHead(BigInt(h.number));
    if (cfg.SHADOW_LANES) for (const l of shadowLanes) void l.manager.onHead(BigInt(h.number));
  },
  onError: (e) => log(`[head] error: ${errMsg(e)}`),
});
monitor.start();

let resubscribing = false;
async function summarize(): Promise<void> {
  const s = monitor.summary();
  let deltaTxt = 'n/a';
  const latest = monitor.latest;
  if (latest && clients.endpoints.http.length) {
    try {
      const d = await headDelta(latest.number, clients.http);
      guards.observeNodeLag(d);
      deltaTxt = `${d}`;
    } catch (e) {
      deltaTxt = `err (${errMsg(e as Error)})`;
    }
  }

  // Watchdog: no new head for HEAD_STALL_SECONDS means the WS is dead and viem did not reconnect
  // (2026-12-16: heads and logs both stopped for 4 h; the log watchdog below needs fresh heads).
  // Exit and let Docker's restart policy rebuild every subscription. Arms live in Redis and
  // positions in the DB, so a restart keeps both.
  const headAgeS = (Date.now() - (latest?.receivedAtMs ?? startedAt)) / 1000;
  if (cfg.HEAD_STALL_SECONDS > 0 && headAgeS > cfg.HEAD_STALL_SECONDS && !stopping) {
    const why = `no new block for ${headAgeS.toFixed(0)}s (last #${latest?.number ?? 'none'}), restarting the engine`;
    log(`[head] ${why}`);
    try {
      await redis?.publishAlert({ kind: 'engine', text: `Engine: ${why}` });
    } catch {
      /* alert is best effort */
    }
    void shutdown('head-stall', 1);
    return;
  }

  // Watchdog: logs flow ~1/s on BSC; silence while heads arrive means a dead subscription.
  const silent = (Date.now() - lastLogAt) / 1000;
  const headsFresh = latest !== undefined && Date.now() - latest.receivedAtMs < 5_000;
  if (silent > cfg.LOG_SILENCE_SECONDS && headsFresh && !resubscribing) {
    resubscribing = true;
    log(`[logs] silent for ${silent.toFixed(0)}s while heads arrive, resubscribing`);
    try {
      await subscribe();
    } catch (e) {
      log(`[logs] resubscribe failed: ${errMsg(e as Error)}`);
    }
    resubscribing = false;
  }

  const d = stack.discovery;
  const src = stack.sources;
  const guard = guards.entriesAllowed ? 'allowed' : `PAUSED(${guards.pausedFor.join(',')})`;
  log(
    `[summary] heads=${s.heads} missed=${s.missed} lag p50/p95=${fmt(s.lagP50)}/${fmt(s.lagP95)}ms ` +
      `refDelta=${deltaTxt} entries=${guard}`,
  );
  log(
    `[discovery] logs=${d.logs} launches=${JSON.stringify(d.launches)} skips=${JSON.stringify(d.skips)} ` +
      `tracking v2=${src.v2.tracking} v3=${src.v3.tracking} cl=${src.cl.tracking} ` +
      `fourmeme created=${src.fourmeme.created} flap created=${src.flap.created} ` +
      `tradingScan blocks=${stack.scanner.scannedBlocks} failed=${stack.scanner.failedBlocks} retries=${stack.scanner.retries} ` +
      `watching=${stack.scanner.watching} hits=${stack.scanner.matches} ` +
      `BNB=${stack.quotes.bnbUsd.toFixed(2)}`,
  );
  const dbTxt = db ? `${db.written} written/${db.dropped} dropped${db.lastError ? ` (${db.lastError})` : ''}` : 'off';
  const redisTxt = redis ? `${redis.published} published/${redis.dropped} dropped` : 'off';
  log(`[sinks] feed=${feed.written} db=${dbTxt} redis=${redisTxt}`);
  log(
    `[owner] checks=${ownership.checks} rpcErrors=${ownership.errors} watching=${ownership.watching}` +
      (db ? ` saved=${db.ownershipWritten} dropped=${db.ownershipDropped}` : ''),
  );
  log(
    `[check] checks=${launchChecks.checks} errors=${launchChecks.errors} watching=${launchChecks.watching}` +
      (db ? ` saved=${db.checksWritten} dropped=${db.checksDropped}` : ''),
  );
  if (cfg.RISK_FEATURES) {
    const r = riskCheck.latency();
    log(`[risk] features=${riskCheck.computed} errors=${riskCheck.errors} p50=${r.p50 ?? '–'}ms p95=${r.p95 ?? '–'}ms rules=${riskRules.size ? [...riskRules].join(',') : 'none (measure only)'}`);
  }
  if (scout && scoutBuyer)
    log(
      `[scout] mode=${scoutMode} tracked=${scout.rows.size} passing=${scout.count('passing')} watching=${scout.count('watching')} failed=${scout.count('failed')} removed=${scout.count('removed')} ` +
        `checks=${scout.checks} errors=${scout.errors} open=${scoutManager.openCount} buys=${scoutBuyer.buys}`,
    );
  log(
    `[paper] open=${manager.openCount} entries=${trader.entries} evaluations=${trader.evaluations} marks=${manager.marks} ` +
      `shadow=${shadowLanes.map((l) => `${l.name}:${l.manager.openCount}`).join(',')}/${trader.shadowEntries} ` +
      `gas=${(Number(manager.gasPriceWei) / 1e9).toFixed(3)} gwei today spent=${(Number(guards.spentWei) / 1e18).toFixed(4)} ` +
      `realized=${(Number(guards.realizedWei) / 1e18).toFixed(6)} BNB` +
      (db ? ` saved=${db.tradesWritten} dropped=${db.tradesDropped}` : ''),
  );
}
const timer = setInterval(() => void summarize(), cfg.HEAD_SUMMARY_SECONDS * 1000);

// Heartbeat for the dashboard control bar (Redis key with a TTL: no key = engine down).
const startedAt = Date.now();
const heartbeat = setInterval(() => {
  const s = monitor.summary();
  const latest = monitor.latest;
  redis?.setHealth({
    mode: cfg.MODE,
    chainId: cfg.CHAIN_ID,
    head: latest?.number.toString() ?? null,
    headAgeMs: latest ? Date.now() - latest.receivedAtMs : null,
    lagP50: Number.isFinite(s.lagP50) ? Math.round(s.lagP50) : null,
    lagP95: Number.isFinite(s.lagP95) ? Math.round(s.lagP95) : null,
    missed: s.missed,
    entries: guards.entriesAllowed ? 'allowed' : 'paused',
    pausedFor: guards.pausedFor,
    launches: stack.discovery.launches,
    logs: stack.discovery.logs,
    carrierLogs,
    bnbUsd: stack.quotes.bnbUsd,
    live: liveGate.status(),
    scout: scout ? { mode: scoutMode, tracked: scout.rows.size, passing: scout.count('passing'), open: scoutManager.openCount } : null,
    paper: { open: manager.openCount, liveEntries: trader.liveEntries, shadowOpen: shadowLanes.reduce((n, l) => n + l.manager.openCount, 0), shadowEntries: trader.shadowEntries, spentTodayBnb: Number(guards.spentWei) / 1e18, realizedTodayBnb: Number(guards.realizedWei) / 1e18 },
    startedAt,
    at: Date.now(),
  });
}, 5_000);
heartbeat.unref();

let stopping = false;
async function shutdown(signal: string, code = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  log(`stopping (${signal})`);
  clearInterval(timer);
  clearInterval(heartbeat);
  liveGate.stop();
  monitor.stop();
  price.stop();
  ownership.stop();
  launchChecks.stop();
  scout?.stop();
  // Never hang on exit: a slow RPC or a stuck socket must not keep the process alive.
  setTimeout(() => {
    log('shutdown deadline hit, forcing exit');
    process.exit(code);
  }, 5_000).unref();
  await summarize();
  if (unsubscribe) await unsubscribe();
  await Promise.allSettled([db?.close(), redis?.close(), feed.close(), clients.close()]);
  process.exit(code);
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
if (cfg.RUN_SECONDS > 0) setTimeout(() => void shutdown(`RUN_SECONDS=${cfg.RUN_SECONDS}`), cfg.RUN_SECONDS * 1000);
