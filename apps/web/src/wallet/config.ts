// Network + wallet config from build-time env (apps/user/.env, see .env.example).
import { EB_EXECUTOR_ABI } from '@lh/chain/abi/earlyBird';
import { type Address, type Chain, defineChain, getAddress, isAddress, parseAbi } from 'viem';
import { bsc } from 'viem/chains';
import { createConfig, fallback, http } from 'wagmi';
import { injected, mock, walletConnect } from 'wagmi/connectors';

const env = import.meta.env;
export const CHAIN_ID = Number(env.VITE_CHAIN_ID ?? 56);
const RPC = (env.VITE_RPC_URL as string | undefined) || undefined;
/**
 * Reads on BSC: VITE_RPC_URL first if set, then publicnode and bnbchain (both CORS *, ~0.5 s). Not viem's
 * default (thirdweb), which hung on contract reads and left the member pages loading forever.
 */
const BSC_READ_RPCS = [...(RPC ? [RPC] : []), 'https://bsc-rpc.publicnode.com', 'https://bsc-dataseed.bnbchain.org'];

const local = defineChain({
  id: 31337,
  name: 'EarlyBird testnet',
  nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 },
  rpcUrls: { default: { http: [RPC ?? 'http://127.0.0.1:8545'] } },
  contracts: bsc.contracts, // forked BSC state: Multicall3 is at the same address
});

export const CHAIN: Chain = CHAIN_ID === 31337 ? local : bsc;
export const EXPLORER = CHAIN_ID === 31337 ? 'https://explorer-testnet.orbix.onl' : 'https://bscscan.com';

const ex = (env.VITE_EXECUTOR_ADDRESS as string | undefined) ?? '';
export const EXECUTOR: Address | undefined = isAddress(ex) ? getAddress(ex) : undefined;
/** EarlyBirdSwap (Popular-tokens fee swap); unset until it is deployed: the page then shows quotes only */
const swapEnv = (env.VITE_SWAP_ADDRESS as string | undefined) ?? '';
export const SWAP: Address | undefined = isAddress(swapEnv) ? getAddress(swapEnv) : undefined;

/** Dev only (chain 31337): an anvil default account the node signs for, so the page can be tested without a wallet extension. */
const devAcct = (env.VITE_DEV_ACCOUNT as string | undefined) ?? '';
export const DEV_ACCOUNT: Address | undefined = CHAIN_ID === 31337 && isAddress(devAcct) ? getAddress(devAcct) : undefined;

/** Reown (WalletConnect) project id: public, but kept in .env so each deployment can use its own. */
export const WC_PROJECT_ID = ((env.VITE_WC_PROJECT_ID as string | undefined) ?? '').trim();

const origin = typeof location !== 'undefined' ? location.origin : 'https://earlybird.app';
const wc = WC_PROJECT_ID
  ? [
      walletConnect({
        projectId: WC_PROJECT_ID,
        showQrModal: true, // QR on desktop, wallet list / deep links on phones
        metadata: {
          name: 'EarlyBird',
          description: 'Approve once, set your risk, and the bot trades new BSC launches for you.',
          url: origin,
          icons: [typeof location !== 'undefined' ? new URL('favicon.svg', location.href).href : `${origin}/favicon.svg`],
        },
        qrModalOptions: { themeMode: 'dark', themeVariables: { '--wcm-accent-color': '#d97706', '--wcm-z-index': '1000' } },
      }),
    ]
  : [];

export const wagmiConfig = createConfig({
  chains: [CHAIN],
  connectors: [injected(), ...wc, ...(DEV_ACCOUNT ? [mock({ accounts: [DEV_ACCOUNT], features: { reconnect: true } })] : [])],
  transports: { [CHAIN.id]: CHAIN_ID === 31337 ? http(CHAIN.rpcUrls.default.http[0]) : fallback(BSC_READ_RPCS.map((u) => http(u, { timeout: 8_000, retryCount: 1 }))) },
});

export const ABI = EB_EXECUTOR_ABI;
export const ERC20_ABI = parseAbi([
  'function balanceOf(address) view returns (uint256)',
  'function allowance(address owner, address spender) view returns (uint256)',
  'function approve(address spender, uint256 amount) returns (bool)',
  'function symbol() view returns (string)',
  'function decimals() view returns (uint8)',
]);

declare module 'wagmi' {
  interface Register {
    config: typeof wagmiConfig;
  }
}
