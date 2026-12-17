-- Scout tokens can come from GeckoTerminal (busiest PancakeSwap V2 / WBNB pools on BSC): DexScreener's
-- profile and boost lists are almost all Solana (docs/scout.md).
ALTER TABLE scout_tokens MODIFY source ENUM('ours','dexscreener','geckoterminal') NOT NULL;
