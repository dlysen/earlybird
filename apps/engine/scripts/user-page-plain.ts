/**
 * Dev fixture for the user page on a PLAIN anvil (not a BSC fork), e.g. the shared NAS node at :8545 that already
 * has a mock USDT at the BSC USDT address. There is no PancakeSwap there, so only the user steps work
 * (approve, risk, gas credit, status); the bot can't buy or sell. For buy/exit use user-page-dev.ts on a fork.
 *
 *   PLAIN_RPC=http://192.168.100.79:8545 tsx scripts/user-page-plain.ts
 *
 * Adds Multicall3 at its standard address if missing (the page batches its reads through it), deploys
 * EarlyBirdExecutor (owner anvil #2, operator anvil #1; the swap addresses are placeholders), prints the VITE_* lines.
 */
import { BSC } from '@lh/chain';
import { readFileSync } from 'node:fs';
import { type Hex, createPublicClient, createWalletClient, http, parseEther, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = process.env.PLAIN_RPC ?? 'http://192.168.100.79:8545';
const FORK_RPC = process.env.FORK_RPC ?? 'http://127.0.0.1:8547'; // where to copy Multicall3's code from
const MULTICALL3 = '0xcA11bde05977b3631167028862bE2a173976CA11';
// anvil default accounts #2 (owner) and #1 (operator): public test keys, never funded on a real chain
const owner = privateKeyToAccount('0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a');
const operator = privateKeyToAccount('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');

const client = createPublicClient({ transport: http(RPC) });
const chainId = await client.getChainId();
if (chainId === 56) throw new Error('refusing to run on BSC mainnet');
const chain = { id: chainId, name: 'plain', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };

if (((await client.getCode({ address: BSC.USDT })) ?? '0x').length <= 2) throw new Error('no USDT contract at the BSC USDT address on this chain');

if (((await client.getCode({ address: MULTICALL3 })) ?? '0x').length <= 2) {
  const code = await createPublicClient({ transport: http(FORK_RPC) }).getCode({ address: MULTICALL3 });
  if (!code || code.length <= 2) throw new Error(`could not read Multicall3 code from ${FORK_RPC}`);
  await client.request({ method: 'anvil_setCode' as never, params: [MULTICALL3, code] as never });
  console.log('Multicall3 added');
} else console.log('Multicall3 already there');

const art = JSON.parse(readFileSync(`${process.env.CHAIN_DIR ?? '/volume2/BlockChain/chain'}/out/EarlyBirdExecutor.sol/EarlyBirdExecutor.json`, 'utf8') /* chain/ moved 2026-12-19; Mac: CHAIN_DIR=/Volumes/BlockChain/chain */);
const hash = await createWalletClient({ account: owner, transport: http(RPC), chain }).deployContract({
  abi: art.abi,
  bytecode: art.bytecode.object as Hex,
  args: [
    owner.address, operator.address, zeroAddress, BSC.USDT, parseEther('10'), parseEther('0.002'), parseEther('0.00005'), 3600n,
    BSC.WBNB, BSC.pancakeV2.factory, `0x${'0'.repeat(64)}`, zeroAddress, `0x${'0'.repeat(64)}`, zeroAddress, zeroAddress,
  ],
});
const r = await client.waitForTransactionReceipt({ hash });
if (r.status !== 'success' || !r.contractAddress) throw new Error('deploy failed');
console.log(`executor ${r.contractAddress} (block ${r.blockNumber})\n`);
console.log(`VITE_CHAIN_ID=${chainId}\nVITE_RPC_URL=${RPC}\nVITE_EXECUTOR_ADDRESS=${r.contractAddress}`);
