/**
 * Dev fixture for the user page (apps/user) on a local BSC fork (never mainnet):
 *   anvil --fork-url <bsc rpc> --chain-id 31337 --port 8547 --host 0.0.0.0 --hardfork cancun
 *   tsx scripts/user-page-dev.ts deploy            → deploys EarlyBirdExecutor, gives anvil #5 some USDT + BNB,
 *                                                    prints the VITE_* lines for apps/user/.env
 *   tsx scripts/user-page-dev.ts buy <executor>    → the operator (anvil #1) buys CAKE for every eligible user,
 *                                                    so a position shows on the page
 * The page user is anvil #5, or PAGE_USER=<address> (e.g. a phone wallet holding anvil #0). It is left un-onboarded:
 * approve, risk and gas credit are done in the page.
 * (--hardfork cancun: newer hardforks read a system contract every block, and the upstream node has pruned it.)
 */
import { BSC } from '@lh/chain';
import { EB_EXECUTOR_ABI, ROUTE } from '@lh/chain/abi/earlyBird';
import { readFileSync } from 'node:fs';
import { type Address, type Hex, createPublicClient, createWalletClient, formatUnits, http, parseAbi, parseEther, zeroAddress } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';

const RPC = process.env.SMOKE_RPC ?? 'http://127.0.0.1:8547';
const CAKE = '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82' as Address;
const CAKE_PAIR = '0x0eD7e52944161450477ee417DE9Cd3a859b14fD0' as Address;
const KEYS: Hex[] = [
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a', // #2 owner (not #0, so #0 can be a page user)
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d', // #1 operator
  '0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba', // #5 the page's test user
  '0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e', // #6 warm-up user
];
const [ownerA, opA, userA, warmA] = KEYS.map((k) => privateKeyToAccount(k));

const client = createPublicClient({ transport: http(RPC) });
const chainId = await client.getChainId();
if (chainId === 56) throw new Error('refusing to run on BSC mainnet');
const chain = { id: chainId, name: 'fork', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } };
const wallet = (a: typeof ownerA) => createWalletClient({ account: a!, transport: http(RPC), chain });
const wait = (hash: Hex) => client.waitForTransactionReceipt({ hash });
const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const ROUTER = parseAbi(['function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])']);

const PAGE_USER = (process.env.PAGE_USER ?? userA!.address) as Address;
const [cmd, arg] = process.argv.slice(2);
if (cmd === 'deploy') {
  const art = JSON.parse(readFileSync(`${process.env.CHAIN_DIR ?? '/volume2/BlockChain/chain'}/out/EarlyBirdExecutor.sol/EarlyBirdExecutor.json`, 'utf8') /* chain/ moved 2026-12-19; Mac: CHAIN_DIR=/Volumes/BlockChain/chain */);
  const hash = await wallet(ownerA).deployContract({
    abi: art.abi,
    bytecode: art.bytecode.object,
    args: [
      ownerA!.address, opA!.address, zeroAddress, BSC.USDT, parseEther('10'), parseEther('0.002'), parseEther('0.00005'), 3600n,
      BSC.WBNB, BSC.pancakeV2.factory, '0x00fb7f630766e6a796048ea87d01acd3068e8ff67d078148a3fa3f4a84f69bd5',
      '0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9', '0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2',
      '0x238a358808379702088667322f80aC48bAd5e6c4', '0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b',
    ],
  });
  const executor = (await wait(hash)).contractAddress!;
  await wait(
    await wallet(userA).writeContract({
      address: BSC.pancakeV2.router,
      abi: ROUTER,
      functionName: 'swapExactETHForTokens',
      args: [0n, [BSC.WBNB, BSC.USDT], PAGE_USER, 2n ** 40n],
      value: parseEther('0.25'),
    }),
  );
  // Warm-up while the fork is fresh: the upstream node prunes state after about a minute, and anvil can't
  // fetch a slot it hasn't seen after that. A full buy + sell with #6 touches every token / pair slot the
  // page flow needs; #5 approving 0 fetches its allowance slot.
  const w6 = wallet(warmA);
  await wait(await w6.writeContract({ address: BSC.pancakeV2.router, abi: ROUTER, functionName: 'swapExactETHForTokens', args: [0n, [BSC.WBNB, BSC.USDT], warmA!.address, 2n ** 40n], value: parseEther('0.1') }));
  await wait(await w6.writeContract({ address: BSC.USDT, abi: ERC20, functionName: 'approve', args: [executor, 2n ** 255n] }));
  await wait(await w6.writeContract({ address: executor, abi: EB_EXECUTOR_ABI, functionName: 'configure', args: [100, 10] }));
  await wait(await w6.writeContract({ address: executor, abi: EB_EXECUTOR_ABI, functionName: 'depositGas', value: parseEther('0.001') }));
  const b = await buyCake(executor, [warmA!.address]);
  if (b.status !== 'success') throw new Error('warm-up buy reverted: restart anvil (fresh fork) and run deploy again');
  // the page reads the token's name too
  const META = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
  await client.readContract({ address: CAKE, abi: META, functionName: 'symbol' });
  await client.readContract({ address: CAKE, abi: META, functionName: 'decimals' });
  // the page batches its reads through Multicall3: fetch that account too, or every page read fails once the fork ages
  await client.readContract({ address: '0xcA11bde05977b3631167028862bE2a173976CA11', abi: parseAbi(['function getBlockNumber() view returns (uint256)']), functionName: 'getBlockNumber' });
  await wait(await wallet(opA).writeContract({ address: executor, abi: EB_EXECUTOR_ABI, functionName: 'sellLot', args: [1n, 10_000, 1n], gas: 1_000_000n }));
  // fetch the page user's allowance slot now (approve 0 from it; anvil impersonates any address, no key needed)
  await client.request({ method: 'anvil_impersonateAccount' as never, params: [PAGE_USER] as never });
  await wait(await createWalletClient({ account: PAGE_USER, transport: http(RPC), chain }).writeContract({ address: BSC.USDT, abi: ERC20, functionName: 'approve', args: [executor, 0n] }));
  await client.request({ method: 'anvil_stopImpersonatingAccount' as never, params: [PAGE_USER] as never });
  console.log(`warm-up buy + sell done (${b.status})`);
  const bal = await client.readContract({ address: BSC.USDT, abi: ERC20, functionName: 'balanceOf', args: [PAGE_USER] });
  console.log(`executor ${executor}\ntest user ${PAGE_USER} holds ${formatUnits(bal, 18)} USDT\n`);
  console.log(`VITE_CHAIN_ID=31337\nVITE_RPC_URL=${process.env.PAGE_RPC ?? RPC}\nVITE_EXECUTOR_ADDRESS=${executor}\nVITE_DEV_ACCOUNT=${PAGE_USER}`);
} else if (cmd === 'buy' && arg) {
  const executor = arg as Address;
  const [size, skip] = await client.readContract({ address: executor, abi: EB_EXECUTOR_ABI, functionName: 'nextTradeSize', args: [PAGE_USER] });
  if (skip !== 0) throw new Error(`test user not eligible yet (skip ${skip}): approve, set risk and add gas in the page first`);
  const r = await buyCake(executor, [PAGE_USER]);
  console.log(`buyFor ${r.status}: ${formatUnits(size, 18)} USDT of CAKE for ${PAGE_USER} (gas ${r.gasUsed})`);
} else {
  console.log('usage: user-page-dev.ts deploy | buy <executor>');
}

async function buyCake(executor: Address, users: Address[]) {
  const p = {
    pool: { route: ROUTE.V2, pool: CAKE_PAIR, fee: 0, hooks: zeroAddress, parameters: `0x${'0'.repeat(64)}` as Hex },
    token: CAKE,
    quote: BSC.WBNB,
    minTokensPerUsdt: 1n,
    testSellBps: 1000,
    maxBuyTaxBps: 1000,
    maxSellTaxBps: 1000,
    maxRoundTripBps: 1500,
    deadlineBlock: 0n,
    builder: zeroAddress,
    tip: 0n,
  };
  return wait(await wallet(opA).writeContract({ address: executor, abi: EB_EXECUTOR_ABI, functionName: 'buyFor', args: [p, users], gas: 2_000_000n })); // own limit: an exact estimate trips the 2300-gas reentrancy sentry
}
