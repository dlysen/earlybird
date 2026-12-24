/**
 * LIVE gate (Phase 7): owns the signer client, nonces, submitter and LiveExecutor, runs the boot
 * checks and follows the operator's arm switch. See packages/shared/src/live.ts for the rules.
 *
 * Each book (`sniper` = the live feed's real book, `scout` = Scout buys) has its own arm switch.
 * `active(book)` is true only when MODE=LIVE, the boot checks passed and that book is armed. Exits of
 * LIVE positions use `seller` whenever the gate is configured, armed or not (disarming must never
 * strand a position).
 */
import { EB_EXECUTOR_ABI } from '@lh/chain';
import { LIVE_BOOK_LABEL, LIVE_BOOKS, loadLiveConfig, parseArm, type BuilderEndpoint, type LiveArm, type LiveBook, type LiveConfig } from '@lh/shared';
import { encodeFunctionData, erc20Abi, getAddress, isAddress, parseEther, type Address, type PublicClient } from 'viem';
import { TOKEN_SWEEP_MAX_GAS_ENGINE } from './sweepLimits';
import { LiveExecutor } from './live';
import { SKIP, UserBook, usdtToBnb, type UserBookOptions } from '../users/book';
import { EventIndexer, type EventIndexerOptions } from '../users/events';
import { NonceManager } from './nonce';
import { SignerClient } from './signerClient';
import { Submitter, type BuilderWindow } from './submit';
import type { LiveSeller } from '../positions/manager';
import type { LiveEntry } from '../strategy/trader';

export type BookArm = { armed: boolean; by: string | null; at: number | null };

export type LiveStatus = {
  configured: boolean;
  ready: boolean;
  /** the sniper book's arm (kept for older dashboards); `books` has each book */
  armed: boolean;
  armedBy: string | null;
  armedAt: number | null;
  books: Record<LiveBook, BookArm>;
  reason: string | null;
  hot: string | null;
  executor: string | null;
  sizeBnb: number | null;
  hotBalanceBnb: number | null;
  /** cold wallet (executor withdraw target, profits): address + balance, read with the hot balance */
  cold: string | null;
  coldBalanceBnb: number | null;
  reserveBnb: number | null;
  builders: Record<string, unknown>;
  /** multi-user book: indexed users, eligible now, their next-trade USDT, skip reasons */
  users: ReturnType<UserBook['summary']> | null;
  /** What the executor contract holds (read every 60 s with the balances). null until LIVE is configured. */
  assets: ContractAssets | null;
};

export type ContractAssets = {
  /** BNB on the contract: normally 0 (gas credit is forwarded to the hot wallet at once) */
  bnb: number;
  /** USDT on the contract: payouts users still have to claim, plus dust */
  usdt: number;
  claimableUsdt: number;
  /** lots whose exits still need the hot wallet's gas */
  openLots: number;
  lotCount: number;
  paused: boolean;
  feePerTradeBnb: number;
  maxFeePerTradeBnb: number;
  owner: string;
  readAt: number;
};

export type SweepRequest = { asset: 'bnb'; amount: 'all' | bigint } | { asset: 'token'; token: Address; amount: 'all' | bigint };
export const SWEEP_GAS_BNB = 21_000n;

const fmt = (wei: bigint) => (Number(wei) / 1e18).toFixed(6);

export class LiveGate {
  private lc?: LiveConfig;
  /** BNB per live buy: LIVE_SIZE_BNB, or the dashboard setting (setLiveSize) */
  private liveSizeBnb = 0;
  private endpoints: BuilderEndpoint[] = [];
  private signer?: SignerClient;
  private submitter?: Submitter;
  private exec?: LiveExecutor;
  private book?: UserBook;
  private events?: EventIndexer;
  private ready = false;
  private readonly arms: Record<LiveBook, LiveArm | null> = { sniper: null, scout: null };
  private reason: string | null = null;
  private balance: bigint | null = null;
  private coldBalance: bigint | null = null;
  private assets: ContractAssets | null = null;
  private sweeping = false;
  /** Value + max gas of live buys sent but not yet reflected in `balance`. */
  private pendingWei = 0n;
  /** Watch-only wallets (PAPER, or LIVE not configured): balances read, nothing signed. */
  private watch: { hot: Address | null; cold: Address | null } = { hot: null, cold: null };
  private lowAlertAt = 0;
  private timers: NodeJS.Timeout[] = [];
  head = 0n;

  constructor(
    private readonly o: {
      mode: 'PAPER' | 'LIVE';
      chainId: number;
      wbnb: Address;
      maxBnbPerTrade: number;
      client: PublicClient;
      /** client for eth_getLogs (the user index); defaults to client */
      logsClient?: PublicClient;
      /** durable user index per executor (MariaDB config row) */
      userStore?: (executor: Address) => UserBookOptions['store'];
      /** executor event index for users' trade history (MariaDB eb_events) */
      eventStore?: (executor: Address) => EventIndexerOptions['store'];
      gasPrice: () => bigint;
      readArm: (book: LiveBook) => Promise<string | null>;
      log: (m: string) => void;
      alert: (text: string) => void;
    },
  ) {
    const envAddr = (k: string): Address | null => {
      const v = (process.env[k] ?? '').trim();
      return isAddress(v) ? getAddress(v) : null;
    };
    this.watch = { hot: envAddr('HOT_WALLET_ADDRESS'), cold: envAddr('COLD_WALLET_ADDRESS') };
    if (o.mode !== 'LIVE') {
      this.reason = 'MODE is PAPER';
      return;
    }
    try {
      const { cfg, builders } = loadLiveConfig();
      this.lc = cfg;
      this.liveSizeBnb = cfg.LIVE_SIZE_BNB;
      this.endpoints = builders;
      if (cfg.LIVE_SIZE_BNB > o.maxBnbPerTrade) throw new Error(`LIVE_SIZE_BNB ${cfg.LIVE_SIZE_BNB} is above MAX_BNB_PER_TRADE ${o.maxBnbPerTrade}`);
      this.signer = new SignerClient(cfg.SIGNER_SOCKET);
      this.submitter = new Submitter(builders, o.client);
      this.book = new UserBook({
        // eth_getLogs: bsc-dataseed refuses every range ("limit exceeded"), so the user index can use its own client
        client: o.logsClient ?? o.client,
        logChunk: 2_000n,
        store: o.userStore?.(getAddress(cfg.EXECUTOR_ADDRESS)),
        executor: getAddress(cfg.EXECUTOR_ADDRESS),
        wbnb: o.wbnb,
        deployBlock: BigInt(cfg.EB_DEPLOY_BLOCK),
        limits: { maxUsers: cfg.EB_LOT_MAX_USERS, maxUsdtWei: parseEther(String(cfg.EB_LOT_MAX_USDT)), maxLots: cfg.EB_MAX_LOTS_PER_LAUNCH },
        refreshSec: cfg.EB_USERS_REFRESH_SEC,
        log: o.log,
      });
      const evStore = o.eventStore?.(getAddress(cfg.EXECUTOR_ADDRESS));
      if (evStore)
        this.events = new EventIndexer({
          client: o.logsClient ?? o.client,
          chainId: o.chainId,
          executor: getAddress(cfg.EXECUTOR_ADDRESS),
          deployBlock: BigInt(cfg.EB_DEPLOY_BLOCK),
          store: evStore,
          log: o.log,
        });
      this.exec = new LiveExecutor(
        {
          chainId: o.chainId,
          executor: getAddress(cfg.EXECUTOR_ADDRESS),
          wbnb: o.wbnb,
          slippageBps: cfg.LIVE_SLIPPAGE_BPS,
          testSellBps: cfg.LIVE_TEST_SELL_BPS,
          maxBuyTaxBps: 1000,
          maxSellTaxBps: 1000,
          maxRoundTripBps: 2000,
          deadlineBlocks: cfg.LIVE_DEADLINE_BLOCKS,
          gasLimitBuy: BigInt(cfg.LIVE_GAS_BUY),
          gasLimitSell: BigInt(cfg.LIVE_GAS_SELL),
          gasPerUser: BigInt(cfg.EB_GAS_PER_USER),
          tipWei: parseEther(String(cfg.LIVE_TIP_BNB)),
          tipTo: getAddress(cfg.LIVE_TIP_TO ?? cfg.EXECUTOR_ADDRESS),
          maxBlocksToWait: cfg.LIVE_MAX_WAIT_BLOCKS,
        },
        this.signer,
        new NonceManager(o.client, getAddress(cfg.HOT_WALLET_ADDRESS)),
        this.submitter,
        o.gasPrice,
        this.book,
        { client: o.client, from: getAddress(cfg.HOT_WALLET_ADDRESS) },
      );
      this.reason = 'boot checks pending';
    } catch (e) {
      this.reason = (e as Error).message;
      o.log(`[live] NOT configured: ${this.reason}`);
    }
  }

  get configured(): boolean {
    return !!this.exec;
  }

  /** Start boot checks (retried every minute until they pass) and the arm poll. */
  start(): void {
    if (!this.exec) {
      // Not trading LIVE: still show the wallets' BNB balances if their addresses are set (read-only).
      if (this.watch.hot || this.watch.cold) {
        void this.refreshBalance();
        const t = setInterval(() => void this.refreshBalance(), 30_000);
        t.unref();
        this.timers.push(t);
      }
      return;
    }
    this.book?.start();
    this.events?.start();
    const check = () => void this.bootCheck();
    check();
    this.timers.push(setInterval(() => (this.ready ? void this.refreshBalance() : check()), 60_000));
    this.timers.push(setInterval(() => void this.pollArm(), 3_000));
    for (const t of this.timers) t.unref();
  }

  stop(): void {
    for (const t of this.timers) clearInterval(t);
    this.book?.stop();
    this.events?.stop();
    this.signer?.close();
  }

  private async bootCheck(): Promise<void> {
    const lc = this.lc!;
    const fail = (why: string) => {
      if (this.reason !== why) this.o.log(`[live] not ready: ${why}`);
      this.reason = why;
      this.ready = false;
    };
    try {
      const chainId = await this.o.client.getChainId();
      if (chainId !== this.o.chainId) return fail(`node is on chain ${chainId}, CHAIN_ID is ${this.o.chainId}`);
      const hot = getAddress(lc.HOT_WALLET_ADDRESS);
      let signerAddr: string;
      try {
        signerAddr = await this.signer!.address();
      } catch (e) {
        return fail(`signer unreachable (${(e as Error).message})`);
      }
      if (getAddress(signerAddr) !== hot) return fail(`signer holds ${signerAddr}, HOT_WALLET_ADDRESS is ${hot}`);
      const ex = getAddress(lc.EXECUTOR_ADDRESS);
      const [operator, owner, paused] = await Promise.all([
        this.o.client.readContract({ address: ex, abi: EB_EXECUTOR_ABI, functionName: 'operator' }),
        this.o.client.readContract({ address: ex, abi: EB_EXECUTOR_ABI, functionName: 'owner' }),
        this.o.client.readContract({ address: ex, abi: EB_EXECUTOR_ABI, functionName: 'paused' }),
      ]).catch(() => [null, null, null] as const);
      if (!operator) return fail(`no EarlyBirdExecutor at ${ex}`);
      if (getAddress(operator) !== hot) return fail(`executor operator is ${operator}, not the hot wallet`);
      if (getAddress(owner!) === hot) return fail('executor owner is the hot wallet: the owner must be a separate (cold) wallet');
      if (paused) return fail('executor is paused by its owner (buys refused on-chain)');
      await this.exec!.recover().then((n) => n && this.o.log(`[live] recovered ${n} open lot(s) from the chain`));
      await this.refreshBalance();
      this.ready = true;
      this.reason = null;
      this.o.log(`[live] ready · hot ${hot} · executor ${ex} · users ${this.book?.summary().users ?? 0} (eligible ${this.book?.summary().eligible ?? 0}) · builders ${this.endpoints.map((b) => b.name).join(', ')}`);
    } catch (e) {
      fail(`boot check error: ${(e as Error).message.split('\n')[0]}`);
    }
  }

  /**
   * Null when this launch can be bought: at least one eligible user, and the hot wallet (operator) can pay
   * the lots' gas + tip and still keep the exit-gas reserve. The trade's value comes from the users' USDT,
   * never from the hot wallet, so `sizeWei` is not part of the hot wallet's bill.
   */
  funds(_sizeWei: bigint): string | null {
    const lc = this.lc;
    if (!lc) return 'live not configured';
    const lots = this.book?.nextLots() ?? [];
    if (lots.length === 0) return 'no eligible users (USDT floor, gas credit, allowance or daily cap)';
    if (this.balance === null) return 'hot wallet balance unknown';
    const tip = parseEther(String(lc.LIVE_TIP_BNB)) * BigInt(lots.length);
    const gas = lots.reduce((s, l) => s + this.exec!.buyGas({}, l.users.length), 0n) * this.o.gasPrice();
    const reserve = parseEther(String(lc.LIVE_MIN_RESERVE_BNB));
    const need = tip + gas + reserve;
    const have = this.balance - this.pendingWei;
    if (have >= need) return null;
    const why = `hot wallet ${fmt(have)} BNB < lot gas+tip ${fmt(tip + gas)} + reserve ${fmt(reserve)} BNB`;
    if (Date.now() - this.lowAlertAt > 30 * 60_000) {
      this.lowAlertAt = Date.now();
      this.o.alert(`LIVE buy skipped: ${why}. Top up ${lc.HOT_WALLET_ADDRESS} (BNB on BSC).`);
    }
    return why;
  }

  private async refreshBalance(): Promise<void> {
    const hotAddr = this.lc ? getAddress(this.lc.HOT_WALLET_ADDRESS) : this.watch.hot;
    const coldAddr = this.lc ? getAddress(this.lc.COLD_WALLET_ADDRESS) : this.watch.cold;
    const read = (a: Address | null, last: bigint | null) => (a ? this.o.client.getBalance({ address: a }).catch(() => last) : Promise.resolve(null));
    const [hot, cold] = await Promise.all([read(hotAddr, this.balance), read(coldAddr, this.coldBalance)]);
    if (this.lc) void this.refreshAssets();
    this.balance = hot;
    this.coldBalance = cold;
  }

  private async refreshAssets(): Promise<void> {
    const lc = this.lc;
    if (!lc) return;
    const ex = getAddress(lc.EXECUTOR_ADDRESS);
    const c = this.o.client;
    const view = <T>(functionName: string) => c.readContract({ address: ex, abi: EB_EXECUTOR_ABI, functionName: functionName as never }) as Promise<T>;
    try {
      const usdtAddr = await view<Address>('USDT');
      const [bnb, usdt, claimable, lotCount, paused, fee, maxFee, owner] = await Promise.all([
        c.getBalance({ address: ex }),
        c.readContract({ address: usdtAddr, abi: erc20Abi, functionName: 'balanceOf', args: [ex] }),
        view<bigint>('totalClaimable'),
        view<bigint>('lotCount'),
        view<boolean>('paused'),
        view<bigint>('feePerTrade'),
        view<bigint>('MAX_FEE_PER_TRADE'),
        view<Address>('owner'),
      ]);
      this.assets = {
        bnb: Number(bnb) / 1e18,
        usdt: Number(usdt) / 1e18,
        claimableUsdt: Number(claimable) / 1e18,
        openLots: this.exec?.openLotCount() ?? 0,
        lotCount: Number(lotCount),
        paused,
        feePerTradeBnb: Number(fee) / 1e18,
        maxFeePerTradeBnb: Number(maxFee) / 1e18,
        owner,
        readAt: Date.now(),
      };
    } catch {
      // keep the last snapshot; the next refresh retries
    }
  }

  /**
   * Admin sweep from the hot wallet to the cold wallet (dashboard only; the signer re-checks the
   * recipient). BNB always leaves the transfer's own gas, and while LIVE lots are open it also leaves
   * LIVE_MIN_RESERVE_BNB (their exits need gas). Buys in flight are counted too.
   */
  async sweep(req: SweepRequest, by: string): Promise<{ ok: boolean; message: string }> {
    const lc = this.lc;
    if (!lc || !this.exec) return { ok: false, message: `LIVE is not configured: ${this.reason ?? 'unknown'}` };
    if (!this.ready) return { ok: false, message: `LIVE boot checks have not passed: ${this.reason ?? 'pending'}` };
    if (this.sweeping) return { ok: false, message: 'another sweep is still running' };
    this.sweeping = true;
    try {
      const hot = getAddress(lc.HOT_WALLET_ADDRESS);
      const cold = getAddress(lc.COLD_WALLET_ADDRESS);
      const gp = this.o.gasPrice();
      if (req.asset === 'bnb') {
        const bal = await this.o.client.getBalance({ address: hot });
        const open = this.exec.openLotCount();
        const keep = open > 0 ? parseEther(String(lc.LIVE_MIN_RESERVE_BNB)) : 0n;
        const max = bal - SWEEP_GAS_BNB * gp - keep - this.pendingWei;
        if (max <= 0n) return { ok: false, message: `nothing to sweep: balance ${fmt(bal)} BNB${open ? `, ${open} open lot(s) keep ${fmt(keep)} BNB for exits` : ''}` };
        const value = req.amount === 'all' ? max : req.amount;
        if (value <= 0n) return { ok: false, message: 'amount must be above 0' };
        if (value > max) return { ok: false, message: `at most ${fmt(max)} BNB can leave now${open ? ` (${open} open lot(s) keep ${fmt(keep)} BNB for exits)` : ''}` };
        const r = await this.exec.sendOut({ to: cold, data: '0x', value, gas: SWEEP_GAS_BNB, head: this.head });
        await this.refreshBalance();
        const msg = r.ok ? `sent ${fmt(value)} BNB to the cold wallet · tx ${r.hash}` : `sweep failed at ${r.stage}: ${r.error}`;
        this.o.log(`[sweep] ${msg} (by ${by})`);
        this.o.alert(`Hot wallet sweep by ${by}: ${msg}`.slice(0, 300));
        return { ok: r.ok, message: msg };
      }
      const token = getAddress(req.token);
      if (token === getAddress(lc.EXECUTOR_ADDRESS)) return { ok: false, message: 'that is the executor contract, not a token' };
      const bal = await this.o.client.readContract({ address: token, abi: erc20Abi, functionName: 'balanceOf', args: [hot] }).catch(() => null);
      if (bal === null) return { ok: false, message: `could not read the hot wallet's balance of ${token} (not an ERC-20?)` };
      const amount = req.amount === 'all' ? bal : req.amount;
      if (amount <= 0n) return { ok: false, message: `the hot wallet holds none of ${token}` };
      if (amount > bal) return { ok: false, message: `the hot wallet holds only ${bal} units of ${token}` };
      const data = encodeFunctionData({ abi: erc20Abi, functionName: 'transfer', args: [cold, amount] });
      const est = await this.o.client.estimateGas({ account: hot, to: token, data }).catch(() => null);
      if (est === null) return { ok: false, message: 'the token transfer would revert (simulated from the hot wallet)' };
      const gas = (est * 13n) / 10n;
      if (gas > TOKEN_SWEEP_MAX_GAS_ENGINE) return { ok: false, message: `the token transfer needs ${est} gas, above the ${TOKEN_SWEEP_MAX_GAS_ENGINE} sweep limit` };
      if (this.balance !== null && this.balance < gas * gp) return { ok: false, message: 'the hot wallet has too little BNB for the transfer gas' };
      const r = await this.exec.sendOut({ to: token, data, value: 0n, gas, head: this.head });
      await this.refreshBalance();
      const msg = r.ok ? `sent ${amount} units of ${token} to the cold wallet · tx ${r.hash}` : `token sweep failed at ${r.stage}: ${r.error}`;
      this.o.log(`[sweep] ${msg} (by ${by})`);
      this.o.alert(`Hot wallet token sweep by ${by}: ${msg}`.slice(0, 300));
      return { ok: r.ok, message: msg };
    } catch (e) {
      return { ok: false, message: `sweep error: ${(e as Error).message.split('\n')[0]}` };
    } finally {
      this.sweeping = false;
    }
  }

  private async pollArm(): Promise<void> {
    for (const book of LIVE_BOOKS) {
      let next: LiveArm | null;
      try {
        next = parseArm(await this.o.readArm(book));
      } catch {
        continue; // Redis blip: keep the last state
      }
      const was = !!this.arms[book];
      this.arms[book] = next;
      const name = LIVE_BOOK_LABEL[book];
      if (!was && next) {
        this.o.log(`[live] ${book} ARMED by ${next.by}${this.ready ? '' : ` (not ready: ${this.reason})`}`);
        this.o.alert(`${name}: LIVE ARMED by ${next.by}${this.ready ? '' : ` — but not ready: ${this.reason}`}`);
      } else if (was && !next) {
        this.o.log(`[live] ${book} disarmed`);
        this.o.alert(`${name}: LIVE disarmed, back to PAPER (open live positions keep their exits)`);
      }
    }
  }

  /** This book buys with real BNB now: MODE=LIVE, boot checks passed, and the book is armed. */
  active(book: LiveBook = 'sniper'): boolean {
    return this.o.mode === 'LIVE' && this.ready && !!this.arms[book];
  }

  /** Builder windows to save to builder_stats (empty when LIVE is not configured). */
  builderWindows(): BuilderWindow[] {
    return this.submitter?.windows() ?? [];
  }

  /** For the real-book PositionManager (undefined = no live exits possible). */
  seller(): LiveSeller | undefined {
    const ex = this.exec;
    if (!ex || !this.lc) return undefined;
    return {
      sell: async (a) => {
        try {
          return await ex.sell(a);
        } finally {
          void this.refreshBalance();
        }
      },
      sellSlippageBps: this.lc.LIVE_SELL_SLIPPAGE_BPS, maxAttempts: 3 };
  }

  /** Our executor contract (null when LIVE isn't configured): its swaps are ours, never an outside buyer. */
  get executorAddress(): Address | null {
    return this.lc ? (getAddress(this.lc.EXECUTOR_ADDRESS) as Address) : null;
  }

  /** The `.env` live size (null when LIVE isn't configured). */
  get envSizeBnb(): number | null {
    return this.lc?.LIVE_SIZE_BNB ?? null;
  }

  /** New size per live buy from the dashboard (Settings → Trade size); refused above MAX_BNB_PER_TRADE. */
  setLiveSize(bnb: number): string | null {
    if (!(bnb > 0) || bnb > this.o.maxBnbPerTrade) return `live size ${bnb} BNB must be above 0 and at most MAX_BNB_PER_TRADE ${this.o.maxBnbPerTrade}`;
    if (this.lc && bnb !== this.liveSizeBnb) this.o.log(`[live] size per trade ${this.liveSizeBnb} → ${bnb} BNB`);
    this.liveSizeBnb = bnb;
    return null;
  }

  /**
   * A member's next buy size, read fresh from the contract (nextTradeSize), in USDT and BNB at the pair price.
   * Also refreshes the user book so the member's lot is current for the buy that follows.
   */
  async shareOf(user: Address): Promise<{ ok: true; usdtWei: bigint; bnbWei: bigint } | { ok: false; message: string }> {
    const lc = this.lc;
    if (!lc || !this.book) return { ok: false, message: 'LIVE is not configured' };
    const [amount, skip] = (await this.o.client.readContract({ address: getAddress(lc.EXECUTOR_ADDRESS), abi: EB_EXECUTOR_ABI, functionName: 'nextTradeSize', args: [user] })) as readonly [bigint, number];
    if (skip !== 0 || amount === 0n) return { ok: false, message: `not eligible now: ${SKIP[skip] ?? `skip ${skip}`}` };
    await this.book.refresh();
    const bnbWei = usdtToBnb(amount, this.book.pairPrice);
    return bnbWei > 0n ? { ok: true, usdtWei: amount, bnbWei } : { ok: false, message: 'no USDT/BNB price yet' };
  }

  /** A book's live entry (sniper: the PaperTrader's real book; scout: Scout buys). Undefined when not configured. */
  entry(book: LiveBook = 'sniper'): LiveEntry | undefined {
    const ex = this.exec;
    if (!ex || !this.lc) return undefined;
    const gate = this;
    return {
      active: () => this.active(book),
      // read on every buy: the BNB equivalent of what the eligible users' risk shares add up to right now
      // (each user's share is fixed on-chain by their own risk setting; the dashboard size is not used)
      get sizeWei() {
        return gate.book?.nextTotalWei() ?? 0n;
      },
      tipWei: parseEther(String(this.lc.LIVE_TIP_BNB)),
      slippageBps: this.lc.LIVE_SLIPPAGE_BPS,
      head: () => this.head,
      simulateBuy: (a) => ex.simulateBuy(a),
      buy: async (a) => {
        const cost = parseEther(String(this.lc!.LIVE_TIP_BNB)) + ex.buyGas(a) * this.o.gasPrice();
        this.pendingWei += cost;
        try {
          return await ex.buy(a);
        } finally {
          await this.refreshBalance();
          this.pendingWei -= cost;
        }
      },
      onFail: (t) => this.o.alert(t),
      funds: (sizeWei) => this.funds(sizeWei),
    };
  }

  status(): LiveStatus {
    return {
      configured: this.configured,
      ready: this.ready,
      armed: !!this.arms.sniper,
      armedBy: this.arms.sniper?.by ?? null,
      armedAt: this.arms.sniper?.at ?? null,
      books: {
        sniper: { armed: !!this.arms.sniper, by: this.arms.sniper?.by ?? null, at: this.arms.sniper?.at ?? null },
        scout: { armed: !!this.arms.scout, by: this.arms.scout?.by ?? null, at: this.arms.scout?.at ?? null },
      },
      reason: this.reason,
      hot: this.lc?.HOT_WALLET_ADDRESS ?? this.watch.hot,
      executor: this.lc?.EXECUTOR_ADDRESS ?? null,
      sizeBnb: this.lc ? this.liveSizeBnb : null,
      hotBalanceBnb: this.balance === null ? null : Number(this.balance) / 1e18,
      cold: this.lc?.COLD_WALLET_ADDRESS ?? this.watch.cold,
      coldBalanceBnb: this.coldBalance === null ? null : Number(this.coldBalance) / 1e18,
      reserveBnb: this.lc?.LIVE_MIN_RESERVE_BNB ?? null,
      builders: this.submitter?.summary() ?? {},
      users: this.book?.summary() ?? null,
      assets: this.assets ? { ...this.assets, openLots: this.exec?.openLotCount() ?? this.assets.openLots } : null,
    };
  }
}
