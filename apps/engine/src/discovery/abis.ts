import { parseAbiItem, toEventSelector } from 'viem';

/** Event ABIs. Every entry must match a source logged in docs/addresses.md. */
export const ev = {
  // PancakeSwap V2 (UniswapV2-compatible): factory + pair.
  v2PairCreated: parseAbiItem('event PairCreated(address indexed token0, address indexed token1, address pair, uint256 allPairsLength)'),
  v2Mint: parseAbiItem('event Mint(address indexed sender, uint256 amount0, uint256 amount1)'),
  // PancakeSwap V3 (UniswapV3-compatible): factory + pool.
  v3PoolCreated: parseAbiItem(
    'event PoolCreated(address indexed token0, address indexed token1, uint24 indexed fee, int24 tickSpacing, address pool)',
  ),
  v3Initialize: parseAbiItem('event Initialize(uint160 sqrtPriceX96, int24 tick)'),
  v3Mint: parseAbiItem(
    'event Mint(address sender, address indexed owner, int24 indexed tickLower, int24 indexed tickUpper, uint128 amount, uint256 amount0, uint256 amount1)',
  ),

  // PancakeSwap Infinity (infinity-core ICLPoolManager / IBinPoolManager). PoolId=bytes32, Currency/IHooks=address.
  clInitialize: parseAbiItem(
    'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, address hooks, uint24 fee, bytes32 parameters, uint160 sqrtPriceX96, int24 tick)',
  ),
  clModifyLiquidity: parseAbiItem(
    'event ModifyLiquidity(bytes32 indexed id, address indexed sender, int24 tickLower, int24 tickUpper, int256 liquidityDelta, bytes32 salt)',
  ),
  binInitialize: parseAbiItem(
    'event Initialize(bytes32 indexed id, address indexed currency0, address indexed currency1, address hooks, uint24 fee, bytes32 parameters, uint24 activeId)',
  ),
  binMint: parseAbiItem(
    'event Mint(bytes32 indexed id, address indexed sender, uint256[] ids, bytes32 salt, bytes32[] amounts, bytes32 compositionFeeAmount, bytes32 feeAmountToProtocol)',
  ),

  // four.meme TokenManager2 (fourmeme-docs ITokenManager2.sol). No indexed params.
  fmTokenCreate: parseAbiItem(
    'event TokenCreate(address creator, address token, uint256 requestId, string name, string symbol, uint256 totalSupply, uint256 launchTime, uint256 launchFee)',
  ),
  fmTradeStop: parseAbiItem('event TradeStop(address token)'),
  fmLiquidityAdded: parseAbiItem('event LiquidityAdded(address base, uint256 offers, address quote, uint256 funds)'),

  // Flap Portal (docs.flap.sh build-an-indexer). No indexed params.
  flTokenCreated: parseAbiItem(
    'event TokenCreated(uint256 ts, address creator, uint256 nonce, address token, string name, string symbol, string meta)',
  ),
  flTokenQuoteSet: parseAbiItem('event TokenQuoteSet(address token, address quoteToken)'),
  flLaunchedToDEX: parseAbiItem('event LaunchedToDEX(address token, address pool, uint256 amount, uint256 eth)'),
} as const;

export const topic = Object.fromEntries(Object.entries(ev).map(([k, v]) => [k, toEventSelector(v)])) as {
  [K in keyof typeof ev]: `0x${string}`;
};
