/**
 * Static bytecode scan (spec §7.2 step 2, Phase 4): which owner powers a token's runtime code exposes.
 *
 * Walks the code opcode by opcode (skipping PUSH data, so constants are never read as opcodes) and
 * collects every PUSH4 constant: Solidity's function dispatcher compares the call's selector against
 * one PUSH4 per external function, so a selector in this set = the contract has that function.
 * Selectors come from the signatures below (viem computes them), never hand-typed hex.
 *
 * Limits: a renamed function (e.g. `setFeeX`) is not caught, and a selector can show up as an ordinary
 * constant. The study (docs/risk-study.md) decides which of these signals is worth enforcing.
 */
import type { Hex } from '@lh/shared';
import { toFunctionSelector } from 'viem';

export type PowerKind = 'blacklist' | 'freeze' | 'fee' | 'limits' | 'pause' | 'exclude' | 'trading' | 'mint' | 'ownable' | 'renounce';

const SIGS: Record<PowerKind, string[]> = {
  blacklist: [
    'blacklist(address)', 'blacklist(address,bool)', 'addBot(address)', 'addBots(address[])', 'setBots(address[],bool)', 'setBot(address,bool)',
    'blacklistAddress(address,bool)', 'setBlacklist(address,bool)', 'addToBlacklist(address)', 'addBlacklist(address)', 'setBlackList(address,bool)',
    'isBlacklisted(address)', 'isBot(address)', 'bots(address)', 'delBot(address)', 'removeBot(address)', 'setSniper(address,bool)', 'blockAddress(address)',
  ],
  /**
   * Owner can lock a holder's transfers until a time (2026-12-06: three LIVE positions on one template were
   * locked ~41.7 h right after our buy with setLock / batchSetLock; "Token is frozen: transfer not allowed yet").
   * The buy's in-tx test-sell can't see it: the lock lands in a later tx.
   */
  freeze: [
    'setLock(address,uint256)', 'batchSetLock(address[],uint256)', 'removeLock(address)', 'freezeUntil(address)',
    'freeze(address)', 'freeze(address,uint256)', 'freezeAccount(address)', 'freezeAccount(address,bool)', 'setFrozen(address,bool)',
    'isFrozen(address)', 'lockAddress(address,uint256)', 'lockWallet(address,uint256)',
  ],
  fee: [
    'setFee(uint256)', 'setFee(uint256,uint256)', 'setFees(uint256,uint256)', 'setTaxFee(uint256)', 'setTax(uint256)', 'setTax(uint256,uint256)',
    'setTaxes(uint256,uint256)', 'updateFees(uint256,uint256)', 'setBuyFee(uint256)', 'setSellFee(uint256)', 'setBuyTax(uint256)', 'setSellTax(uint256)',
    'updateBuyFees(uint256,uint256,uint256)', 'updateSellFees(uint256,uint256,uint256)', 'setBuyFees(uint256,uint256,uint256)', 'setSellFees(uint256,uint256,uint256)',
    'setFeePercent(uint256)', 'setTaxPercent(uint256)', 'setMarketingFee(uint256)', 'setLiquidityFee(uint256)', 'reduceFee(uint256)', 'setSwapFee(uint256)',
  ],
  limits: [
    'setMaxTxAmount(uint256)', 'setMaxTx(uint256)', 'setMaxWallet(uint256)', 'setMaxWalletSize(uint256)', 'updateMaxTxnAmount(uint256)',
    'updateMaxWalletAmount(uint256)', 'setMaxTxPercent(uint256)', 'setMaxWalletPercent(uint256)', 'setMaxSellAmount(uint256)', 'setMaxBuyAmount(uint256)',
  ],
  pause: ['pause()', 'unpause()', 'setPaused(bool)', 'setPause(bool)'],
  exclude: ['excludeFromFee(address)', 'excludeFromFees(address,bool)', 'setExcludeFromFee(address,bool)', 'setExcludedFromFee(address,bool)', 'includeInFee(address)', 'setIsFeeExempt(address,bool)'],
  trading: ['enableTrading()', 'openTrading()', 'setTradingEnabled(bool)', 'startTrading()', 'setTrading(bool)', 'setTradingOpen(bool)', 'launch()'],
  mint: ['mint(address,uint256)', 'mint(uint256)', 'mintTo(address,uint256)', 'issue(uint256)'],
  ownable: ['owner()', 'getOwner()', 'transferOwnership(address)'],
  renounce: ['renounceOwnership()'],
};

const BY_SELECTOR = new Map<string, PowerKind>();
for (const [kind, sigs] of Object.entries(SIGS) as [PowerKind, string[]][]) {
  for (const s of sigs) BY_SELECTOR.set(toFunctionSelector(`function ${s}`).slice(2), kind);
}

export type StaticScan = {
  codeSize: number;
  /** Owner powers found (kind → how many matching selectors). */
  powers: Partial<Record<PowerKind, number>>;
  /** External functions in the dispatcher (approx.: PUSH4 constants). */
  selectors: number;
  delegatecall: boolean;
  selfdestruct: boolean;
};

/** Runtime code without the Solidity CBOR metadata trailer (its length is the last 2 bytes). */
function stripMetadata(body: string): string {
  if (body.length <= 4) return body;
  const n = parseInt(body.slice(-4), 16) * 2 + 4;
  return n > 4 && n < body.length && body.slice(-n, -n + 2) === 'a2' ? body.slice(0, -n) : body;
}

export function scanBytecode(code: Hex | undefined | null): StaticScan | null {
  if (!code || code.length <= 2) return null;
  const body = stripMetadata(code.slice(2).toLowerCase());
  const bytes = body.length / 2;
  const powers: StaticScan['powers'] = {};
  const seen = new Set<string>();
  let delegatecall = false;
  let selfdestruct = false;
  for (let i = 0; i < bytes; i++) {
    const op = parseInt(body.slice(i * 2, i * 2 + 2), 16);
    if (op >= 0x60 && op <= 0x7f) {
      const n = op - 0x5f;
      if (op === 0x63) {
        const sel = body.slice(i * 2 + 2, i * 2 + 10);
        if (sel.length === 8 && !seen.has(sel)) {
          seen.add(sel);
          const kind = BY_SELECTOR.get(sel);
          if (kind) powers[kind] = (powers[kind] ?? 0) + 1;
        }
      }
      i += n;
    } else if (op === 0xf4) delegatecall = true;
    else if (op === 0xff) selfdestruct = true;
  }
  return { codeSize: code.length / 2 - 1, powers, selectors: seen.size, delegatecall, selfdestruct };
}
