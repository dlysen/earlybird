/** Hex-prefixed EVM address. Kept as a plain template type so `shared` has no viem dependency. */
export type Address = `0x${string}`;
export type Hex = `0x${string}`;

export type Mode = 'PAPER' | 'LIVE';

export type LaunchSource =
  | 'v2'
  | 'v3'
  | 'infinity-cl'
  | 'infinity-bin'
  | 'fourmeme-grad'
  | 'flap-grad'
  | 'trading-enabled'
  | 'mempool';

/** One normalized "a token became tradable" event (spec §7.1). */
export type LaunchEvent = {
  /** `${chainId}:${source}:${txHash}:${logIndex}` */
  id: string;
  chainId: number;
  source: LaunchSource;
  token: Address;
  quote: Address;
  /** Pair/pool address, or an Infinity PoolId (bytes32). */
  pool: Address | Hex;
  hooks?: Address;
  liquidityQuote?: bigint;
  block?: bigint;
  txHash?: Hex;
  /** Set when the liquidity tx is not mined yet. */
  pendingTx?: Hex;
  deployer?: Address;
  /** Source-specific facts for the risk engine, e.g. 'single-sided', 'fee=2500'. */
  notes?: string[];
  /** process.hrtime.bigint() at detection, in ns. */
  detectedAt: bigint;
};

export type Verdict = {
  launchId: string;
  pass: boolean;
  score: number;
  hardFails: string[];
  flags: string[];
  buyTaxBps?: number;
  sellTaxBps?: number;
  transferTaxBps?: number;
  sellOk?: boolean;
  latencyMs: number;
};

export type OrderSide = 'buy' | 'sell';
export type OrderStatus = 'built' | 'sent' | 'included' | 'reverted' | 'dropped' | 'paper-filled' | 'failed';
export type SubmitMode = 'paper' | 'private' | 'bundle-backrun';

export type Order = {
  id: string;
  launchId?: string;
  mode: Mode;
  side: OrderSide;
  token: Address;
  sizeQuote: bigint;
  minOut: bigint;
  tip?: bigint;
  builders: string[];
  submitMode: SubmitMode;
  status: OrderStatus;
  txHash?: Hex;
  includedBlock?: bigint;
  inclusionMs?: number;
  error?: string;
};

export type PositionStatus = 'open' | 'closing' | 'closed' | 'trapped';

export type Position = {
  id: string;
  token: Address;
  pool: Address | Hex;
  entryOrderId: string;
  qty: bigint;
  costQuote: bigint;
  status: PositionStatus;
  slPct: number;
  openedAt: number;
  closedAt?: number;
  realizedPnl?: bigint;
};

/** One observed chain head, with the timing used for lag metrics. */
export type HeadSample = {
  number: bigint;
  hash: Hex;
  /** Block timestamp in ms (BSC carries the ms part in mixHash, BEP-520). */
  blockTimeMs: number;
  /** Local wall clock when the head arrived. */
  receivedAtMs: number;
  /** receivedAtMs - blockTimeMs. Includes local clock skew. */
  lagMs: number;
  /** ms since the previous head arrived (undefined for the first). */
  intervalMs?: number;
  /** Block numbers skipped since the previous head (0 = none). */
  gap: number;
};
