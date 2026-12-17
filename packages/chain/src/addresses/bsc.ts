import type { Address } from '@lh/shared';

/**
 * BSC mainnet address book (spec §6).
 *
 * Every entry must be logged in docs/addresses.md with its official source before LIVE use.
 * `null` = not yet sourced from official docs; code that needs it must fail closed.
 * On-chain consistency is checked by `pnpm addresses:verify`.
 */
export const BSC = {
  chainId: 56,
  WBNB: '0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c',
  USDT: '0x55d398326f99059fF775485246999027B3197955',
  USD1: null,
  pancakeV2: {
    factory: '0xcA143Ce32Fe78f1f7019d7d551a6402fC5350c73',
    router: '0x10ED43C718714eb63d5aA57B78B54704E256024E',
  },
  pancakeV3: {
    factory: '0x0BFbCF9fa4f9C56B0F40a671Ad40E0805A091865',
    smartRouter: '0x13f4EA83D0bd40E75C8222255bc855a974568Dd4',
    quoterV2: '0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997',
  },
  infinity: {
    vault: '0x238a358808379702088667322f80aC48bAd5e6c4',
    clPoolManager: '0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b',
    binPoolManager: '0xC697d2898e0D09264376196696c51D7aBbbAA4a9',
  },
  launchpads: {
    fourMemeTokenManager2: '0x5c952063c7fc8610FFDB798152D69F0B9550762b',
    fourMemeHelper3: '0xF251F83e40a78868FcfA3FA4599Dad6494E46034',
    flapPortal: '0xe2cE6ab80874Fa9Fa2aAE65D277Dd6B8e65C9De0',
  },
} as const satisfies AddressBook;

export type AddressBook = {
  chainId: number;
  WBNB: Address;
  USDT: Address;
  USD1: Address | null;
  pancakeV2: { factory: Address; router: Address };
  pancakeV3: { factory: Address; smartRouter: Address | null; quoterV2: Address | null };
  infinity: { vault: Address | null; clPoolManager: Address | null; binPoolManager: Address | null };
  launchpads: { fourMemeTokenManager2: Address | null; fourMemeHelper3: Address | null; flapPortal: Address | null };
};
