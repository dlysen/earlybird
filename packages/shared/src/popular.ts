// Popular tokens (large caps with deep PancakeSwap pools on BSC). Addresses checked on-chain on 2026-12-17:
// symbol/decimals read from each contract; depth from PancakeSwap V2 getAmountsOut and V3 QuoterV2.
// Left out for thin pools (>3 % price impact on a $1k buy on both V2 and V3): TON, XLM, ATOM, ETC.
// `binance` = the Binance spot USDT pair used for price, chart and indicators (same asset, CEX price).

export type PopularToken = {
  /** display symbol */
  symbol: string;
  name: string;
  /** BSC token (WBNB for BNB) */
  address: `0x${string}`;
  decimals: number;
  /** Binance spot pair for candles and the 24 h ticker */
  binance: string;
  /** native BNB: the member pays/receives BNB, wrapped inside the swap */
  native?: boolean;
};

export const POPULAR_TOKENS: readonly PopularToken[] = [
  { symbol: 'BNB', name: 'BNB', address: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c', decimals: 18, binance: 'BNBUSDT', native: true },
  { symbol: 'BTC', name: 'Bitcoin (BTCB)', address: '0x7130d2A12B9BCbFAe4f2634d864A1Ee1Ce3Ead9c', decimals: 18, binance: 'BTCUSDT' },
  { symbol: 'ETH', name: 'Ethereum', address: '0x2170Ed0880ac9A755fd29B2688956BD959F933F8', decimals: 18, binance: 'ETHUSDT' },
  { symbol: 'SOL', name: 'Solana', address: '0x570A5D26f7765Ecb712C0924E4De545B89fD43dF', decimals: 18, binance: 'SOLUSDT' },
  { symbol: 'XRP', name: 'XRP', address: '0x1D2F0da169ceB9fC7B3144628dB156f3F6c60dBE', decimals: 18, binance: 'XRPUSDT' },
  { symbol: 'DOGE', name: 'Dogecoin', address: '0xbA2aE424d960c26247Dd6c32edC70B295c744C43', decimals: 8, binance: 'DOGEUSDT' },
  { symbol: 'ADA', name: 'Cardano', address: '0x3EE2200Efb3400fAbB9AacF31297cBdD1d435D47', decimals: 18, binance: 'ADAUSDT' },
  { symbol: 'LINK', name: 'Chainlink', address: '0xF8A0BF9cF54Bb92F17374d9e9A321E6a111a51bD', decimals: 18, binance: 'LINKUSDT' },
  { symbol: 'AVAX', name: 'Avalanche', address: '0x1CE0c2827e2eF14D5C4f29a091d735A204794041', decimals: 18, binance: 'AVAXUSDT' },
  { symbol: 'DOT', name: 'Polkadot', address: '0x7083609fCE4d1d8Dc0C979AAb8c869Ea2C873402', decimals: 18, binance: 'DOTUSDT' },
  { symbol: 'TRX', name: 'TRON', address: '0xCE7de646e7208a4Ef112cb6ed5038FA6cC6b12e3', decimals: 6, binance: 'TRXUSDT' },
  { symbol: 'LTC', name: 'Litecoin', address: '0x4338665CBB7B2485A8855A139b75D5e34AB0DB94', decimals: 18, binance: 'LTCUSDT' },
  { symbol: 'UNI', name: 'Uniswap', address: '0xBf5140A22578168FD562DCcF235E5D43A02ce9B1', decimals: 18, binance: 'UNIUSDT' },
  { symbol: 'SHIB', name: 'Shiba Inu', address: '0x2859e4544C4bB03966803b044A93563Bd2D0DD4D', decimals: 18, binance: 'SHIBUSDT' },
  { symbol: 'BCH', name: 'Bitcoin Cash', address: '0x8fF795a6F4D97E7887C79beA79aba5cc76444aDf', decimals: 18, binance: 'BCHUSDT' },
  { symbol: 'NEAR', name: 'NEAR Protocol', address: '0x1Fa4a73a3F0133f0025378af00236f3aBDEE5D63', decimals: 18, binance: 'NEARUSDT' },
  { symbol: 'CAKE', name: 'PancakeSwap', address: '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82', decimals: 18, binance: 'CAKEUSDT' },
  { symbol: 'PEPE', name: 'Pepe', address: '0x25d887Ce7a35172C62FeBFD67a1856F20FaEbB00', decimals: 18, binance: 'PEPEUSDT' },
  { symbol: 'FIL', name: 'Filecoin', address: '0x0D8Ce2A99Bb6e3B7Db580eD848240e4a0F9aE153', decimals: 18, binance: 'FILUSDT' },
  { symbol: 'AAVE', name: 'Aave', address: '0xfb6115445Bff7b52FeB98650C87f44907E58f802', decimals: 18, binance: 'AAVEUSDT' },
];

export const popularBySymbol = (s: string): PopularToken | undefined => POPULAR_TOKENS.find((t) => t.symbol.toLowerCase() === s.toLowerCase());
