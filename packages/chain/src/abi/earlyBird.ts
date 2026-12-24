/**
 * EarlyBirdExecutor ABI (contracts/src/EarlyBirdExecutor.sol), the parts the engine, signer and API use.
 * Selectors are pinned in earlyBird.test.ts against the compiled artifact (forge methodIdentifiers),
 * so a struct change in the contract fails the tests instead of signing garbage.
 */
import { parseAbi, toFunctionSelector } from 'viem';

export const EB_EXECUTOR_ABI = parseAbi([
  'struct Pool { uint8 route; address pool; uint24 fee; address hooks; bytes32 parameters; }',
  'struct BuyParams { Pool pool; address token; address quote; uint256 minTokensPerUsdt; uint16 testSellBps; uint16 maxBuyTaxBps; uint16 maxSellTaxBps; uint16 maxRoundTripBps; uint64 deadlineBlock; address builder; uint256 tip; }',
  // operator / keeper
  'function buyFor(BuyParams p, address[] users) payable returns (uint256 lotId)',
  'function sellLot(uint256 lotId, uint16 bps, uint256 minUsdtOut) returns (uint256 usdtOut)',
  'function refundGas(address user) payable',
  // owner (dashboard → owner wallet)
  'function setPaused(bool p)',
  'function setFeePerTrade(uint256 fee)',
  // users
  'function configure(uint16 riskBps, uint16 maxTradesPerDay)',
  'function setActive(bool active)',
  'function depositGas() payable',
  'function exitMine(uint256 lotId, uint256 idx, uint256 minUsdtOut) returns (uint256 usdtOut)',
  'function exitMineVia(uint256 lotId, uint256 idx, uint256 minUsdtOut, address pair, address quote) returns (uint256 usdtOut)',
  'function abandon(uint256 lotId, uint256 idx)',
  'function claim()',
  // views
  'function owner() view returns (address)',
  'function operator() view returns (address)',
  'function keeper() view returns (address)',
  'function USDT() view returns (address)',
  'function USDT_WBNB_PAIR() view returns (address)',
  'function MIN_WALLET_USDT() view returns (uint256)',
  'function feePerTrade() view returns (uint256)',
  'function paused() view returns (bool)',
  'function lotCount() view returns (uint256)',
  'function totalShares(address token) view returns (uint256)',
  'function tradesLeft(address user) view returns (uint256)',
  'function nextTradeSize(address user) view returns (uint256 amount, uint8 skip)',
  'function accounts(address user) view returns (uint16 riskBps, uint16 maxTradesPerDay, uint16 tradesInWindow, uint40 windowStart, uint40 lastBuy, bool active, uint128 gasCredit, uint64 trades)',
  'function claimable(address user) view returns (uint256)',
  'function totalClaimable() view returns (uint256)',
  'function MAX_FEE_PER_TRADE() view returns (uint256)',
  'function ADMIN_DELAY() view returns (uint256)',
  'function MAX_DAILY_RISK_BPS() view returns (uint32)',
  'function pendingRoles() view returns (address operator, address keeper, uint64 eta)',
  'function lot(uint256 lotId) view returns (address token, address quote, Pool pool, address[] users, uint256[] shares, uint256 open)',
  'function tokensOf(uint256 lotId, uint256 idx) view returns (uint256)',
  // events
  'event AccountSet(address indexed user, uint16 riskBps, uint16 maxTradesPerDay, bool active)',
  'event GasDeposited(address indexed user, uint256 amount, uint256 credit)',
  'event GasRefunded(address indexed user, uint256 amount, uint256 credit)',
  'event Skipped(uint256 indexed lotId, address indexed user, uint8 reason)',
  'event Joined(uint256 indexed lotId, address indexed user, uint256 usdtIn, uint256 shares)',
  'event Bought(uint256 indexed lotId, address indexed token, uint256 usdtIn, uint256 tokensKept, uint256 sharesMinted, uint256 usdtBack, uint256 buyTaxBps, uint256 sellTaxBps, uint256 roundTripBps)',
  'event Sold(uint256 indexed lotId, address indexed token, uint256 sharesSold, uint256 tokensSold, uint256 usdtOut, bool emergency)',
  'event Paid(uint256 indexed lotId, address indexed user, uint256 usdt)',
  'event PayoutDeferred(uint256 indexed lotId, address indexed user, uint256 usdt)',
  'event Claimed(address indexed user, uint256 usdt)',
  'event Abandoned(uint256 indexed lotId, address indexed user, uint256 shares)',
  'event RolesProposed(address operator, address keeper, uint64 eta)',
  'event LotPoolProposed(uint256 indexed lotId, bytes32 route, uint64 eta)',
  // errors
  'error Expired()',
  'error BadValue()',
  'error BadAsset()',
  'error BadRisk()',
  'error BadUsers()',
  'error BadLot()',
  'error NoBuyers()',
  'error BadGuard()',
  'error NotReady(uint64 eta)',
  'error NothingPending()',
  'error MinOut(uint256 got)',
  'error Honeypot(uint8 reason, uint256 bps)',
  'error NotAllowed()',
  'error ZeroAddress()',
  'error IsPaused()',
  'error DeadPosition()',
  'error FeeTooHigh()',
  'error BadPool()',
  'error TransferFailed(address token)',
  'error ZeroOut()',
]);

/** Route enum in LHSwap.sol. */
export const ROUTE = { V2: 0, V3: 1, INF_CL: 2 } as const;

/** Skipped(reason) codes in EarlyBirdExecutor. */
export const SKIP_REASON: Record<number, string> = {
  1: 'inactive',
  2: 'no-gas-credit',
  3: 'low-balance',
  4: 'allowance',
  5: 'daily-cap',
  6: 'pull-failed',
  7: 'too-soon',
};

/** Contract limits (constants in EarlyBirdExecutor). */
export const EB_LIMITS = { minRiskBps: 10, maxRiskBps: 1000, maxTradesPerDay: 50, maxDailyRiskBps: 3000, minBuyIntervalSec: 30, maxUsersPerLot: 100, maxTaxBps: 2500, maxRoundTripBps: 3000, maxTestSellBps: 5000 } as const;

const POOL = '(uint8,address,uint24,address,bytes32)';
export const EB_SELECTORS = {
  buyFor: toFunctionSelector(`buyFor((${POOL},address,address,uint256,uint16,uint16,uint16,uint16,uint64,address,uint256),address[])`),
  sellLot: toFunctionSelector('sellLot(uint256,uint16,uint256)'),
  refundGas: toFunctionSelector('refundGas(address)'),
} as const;
