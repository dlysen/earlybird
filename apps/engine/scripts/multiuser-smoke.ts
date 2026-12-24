/**
 * End-to-end smoke of the multi-user path on a local BSC fork (never mainnet):
 *   anvil --fork-url <bsc rpc> --chain-id 31337 --port 8547
 *   tsx scripts/multiuser-smoke.ts
 *
 * Deploys EarlyBirdExecutor (from chain/out), funds 3 users with USDT via PancakeSwap, they approve +
 * configure + send BNB. Then the real engine pieces run: UserBook → LiveExecutor → SignerServer
 * (policy) over a unix socket → Submitter → receipt. Buys CAKE for all users in one buyFor, sells
 * 50% then the rest, and checks every user got USDT back and the executor holds nothing.
 */
import { BSC } from '@lh/chain';
import { readFileSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPublicClient, createWalletClient, formatEther, formatUnits, http, parseAbi, parseEther, type Address, type Hex, type PublicClient } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { LiveExecutor } from '../src/execution/live';
import { NonceManager } from '../src/execution/nonce';
import { simulateRoundTrip } from '../src/execution/paperSim';
import { SignerClient } from '../src/execution/signerClient';
import { Submitter } from '../src/execution/submit';
import { UserBook } from '../src/users/book';
import { SignerServer } from '../../signer/src/server';

const RPC = process.env.SMOKE_RPC ?? 'http://127.0.0.1:8547';
const CAKE = '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82' as Address;
const CAKE_PAIR = '0x0eD7e52944161450477ee417DE9Cd3a859b14fD0' as Address;
// anvil's well-known dev keys (test mnemonic): #0 owner/deployer, #1 operator (hot wallet), #2-#4 users
const KEYS: Hex[] = [
  '0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80',
  '0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d',
  '0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a',
  '0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6',
  '0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a',
];
const [ownerA, opA, ...userA] = KEYS.map((k) => privateKeyToAccount(k));
const RISK = [100, 200, 1000]; // 1%, 2%, 10%
const USDT_FOR = [parseEther('0.2'), parseEther('1'), parseEther('0.1')]; // BNB swapped to USDT per user

const ok = (cond: unknown, msg: string) => {
  if (!cond) throw new Error(`FAIL: ${msg}`);
  console.log(`  ok  ${msg}`);
};
const j = (v: unknown) => JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? x.toString() : x));

const client = createPublicClient({ transport: http(RPC) }) as PublicClient;
const chainId = await client.getChainId();
if (chainId === 56) throw new Error('refusing to run on BSC mainnet');
const wallet = (a: (typeof KEYS)[number] | ReturnType<typeof privateKeyToAccount>) =>
  createWalletClient({ account: typeof a === 'string' ? privateKeyToAccount(a) : a, transport: http(RPC), chain: { id: chainId, name: 'fork', nativeCurrency: { name: 'BNB', symbol: 'BNB', decimals: 18 }, rpcUrls: { default: { http: [RPC] } } } });
const wait = (hash: Hex) => client.waitForTransactionReceipt({ hash });

const ERC20 = parseAbi(['function balanceOf(address) view returns (uint256)', 'function approve(address,uint256) returns (bool)']);
const ROUTER = parseAbi(['function swapExactETHForTokens(uint256,address[],address,uint256) payable returns (uint256[])']);
const usdt = (a: Address) => client.readContract({ address: BSC.USDT, abi: ERC20, functionName: 'balanceOf', args: [a] });

// ---------------------------------------------------------------- deploy
const art = JSON.parse(readFileSync(`${process.env.CHAIN_DIR ?? '/volume2/BlockChain/chain'}/out/EarlyBirdExecutor.sol/EarlyBirdExecutor.json`, 'utf8') /* chain/ moved 2026-12-19; Mac: CHAIN_DIR=/Volumes/BlockChain/chain */);
const deployHash = await wallet(ownerA!).deployContract({
  abi: art.abi,
  bytecode: art.bytecode.object,
  args: [
    ownerA!.address, opA!.address, '0x0000000000000000000000000000000000000000', BSC.USDT, parseEther('10'), parseEther('0.002'), parseEther('0.00005'), 3600n,
    BSC.WBNB, BSC.pancakeV2.factory, '0x00fb7f630766e6a796048ea87d01acd3068e8ff67d078148a3fa3f4a84f69bd5',
    '0x41ff9AA7e16B8B1a8a8dc4f0eFacd93D02d071c9', '0x6ce8eb472fa82df5469c6ab6d485f17c3ad13c8cd7af59b3d4a8026c5ce0f7e2',
    '0x238a358808379702088667322f80aC48bAd5e6c4', '0xa0FfB9c1CE1Fe56963B0321B32E7A0302114058b',
  ],
});
const executor = (await wait(deployHash)).contractAddress!;
const deployBlock = await client.getBlockNumber({ cacheTime: 0 });
console.log(`chain ${chainId} · executor ${executor} · operator ${opA!.address}`);

// ---------------------------------------------------------------- users join
for (let i = 0; i < 3; i++) {
  const w = wallet(userA[i]!);
  await wait(await w.writeContract({ address: BSC.pancakeV2.router, abi: ROUTER, functionName: 'swapExactETHForTokens', args: [0n, [BSC.WBNB, BSC.USDT], userA[i]!.address, 2n ** 40n], value: USDT_FOR[i]! }));
  await wait(await w.writeContract({ address: BSC.USDT, abi: ERC20, functionName: 'approve', args: [executor, 2n ** 255n] }));
  await wait(await w.writeContract({ address: executor, abi: art.abi, functionName: 'configure', args: [RISK[i], Math.min(10, Math.floor(3000 / RISK[i]!))] }));  // risk x trades/day <= 30%
  await wait(await w.sendTransaction({ to: executor, value: parseEther('0.01') })); // gas credit by plain transfer
}
const before = await Promise.all(userA.map((u) => usdt(u!.address)));
console.log('users USDT', before.map((b) => formatUnits(b, 18)).join(' / '));
const opBal0 = await client.getBalance({ address: opA!.address });

// ---------------------------------------------------------------- engine pieces
const dir = mkdtempSync(join(tmpdir(), 'eb-smoke-'));
const sock = join(dir, 'signer.sock');
const server = new SignerServer(
  opA!,
  {
    chainId,
    executor,
    coldWallet: ownerA!.address,
    maxDailyValueWei: parseEther('0.1'),
    maxTipWei: 0n,
    maxRefundWei: parseEther('0.01'),
    maxUsersPerLot: 20,
    maxGas: 8_000_000n,
    maxGasPriceWei: 50_000_000_000n,
    maxBuyTaxBps: 1000,
    maxSellTaxBps: 1000,
    maxRoundTripBps: 2000,
    maxSignsPerMinute: 30,
  },
  { socketPath: sock, log: (m) => console.log(`  ${m}`) },
);
await server.listen();
const signer = new SignerClient(sock);
const book = new UserBook({
  client,
  executor,
  wbnb: BSC.WBNB,
  deployBlock,
  limits: { maxUsers: 20, maxUsdtWei: parseEther('2000'), maxLots: 1 },
  refreshSec: 60,
  log: console.log,
});
await book.refresh();
console.log('book', j(book.summary()));
ok(book.summary().eligible === 3, 'all 3 users eligible');

const gasPrice = await client.getGasPrice();
const live = new LiveExecutor(
  {
    chainId, executor, wbnb: BSC.WBNB, slippageBps: 1500, testSellBps: 100, maxBuyTaxBps: 1000, maxSellTaxBps: 1000, maxRoundTripBps: 2000,
    deadlineBlocks: 5, gasLimitBuy: 450_000n, gasLimitSell: 300_000n, gasPerUser: 110_000n, tipWei: 0n, tipTo: executor, maxBlocksToWait: 10,
  },
  signer,
  new NonceManager(client, opA!.address),
  new Submitter([{ name: 'local', url: RPC }], client),
  () => gasPrice,
  book,
  { client, from: opA!.address },
);

// ---------------------------------------------------------------- buy
const size = book.nextTotalWei();
const sim = await simulateRoundTrip(client, { router: BSC.pancakeV2.router, wbnb: BSC.WBNB, token: CAKE, sizeWei: size });
if (!sim.ok) throw new Error(`sim failed: ${j(sim)}`);
const head = await client.getBlockNumber();
const pre = await live.simulateBuy({ token: CAKE, pair: CAKE_PAIR, sizeWei: size, expectedTokens: sim.qty, head });
console.log('pre-flight', j(pre));
ok(pre.ok, 'eth_simulateV1 pre-flight of the exact buyFor passes');
const buy = await live.buy({ token: CAKE, pair: CAKE_PAIR, sizeWei: size, expectedTokens: sim.qty, head, gasHint: { buy: sim.gasBuy, sell: sim.gasSell } });
console.log('BUY', j(buy));
ok(buy.ok && buy.users === 3 && (buy.tokensOut ?? 0n) > 0n, 'one buyFor filled for 3 users');
const afterBuy = await Promise.all(userA.map((u) => usdt(u!.address)));
for (let i = 0; i < 3; i++) {
  const spent = before[i]! - afterBuy[i]!;
  const want = (before[i]! * BigInt(RISK[i]!)) / 10_000n;
  ok(spent > (want * 95n) / 100n && spent <= want, `user ${i + 1} paid ~${RISK[i]! / 100}% (${formatUnits(spent, 18)} of ${formatUnits(want, 18)} USDT, test-sell refund back)`);
}
const acct = await client.readContract({ address: executor, abi: art.abi, functionName: 'accounts', args: [userA[0]!.address] }) as unknown[];
ok(acct[6] === parseEther('0.01') - parseEther('0.00005'), 'gas credit charged one fee');

// a second buy right away: the contract's per-user interval makes everyone ineligible
await book.refresh();
ok(book.nextLots().length === 0, 'right after a buy nobody is eligible (30 s interval)');

// ---------------------------------------------------------------- sells
const half = await live.sell({ token: CAKE, pair: CAKE_PAIR, amount: buy.ok ? buy.tokensOut! / 2n : 0n, minOut: 1n, emergency: false, head: await client.getBlockNumber() });
console.log('SELL 50%', j(half));
ok(half.ok && (half.usdtOut ?? 0n) > 0n, 'TP1: half sold, USDT paid to users');
const rest = await live.sell({ token: CAKE, pair: CAKE_PAIR, amount: 0n, minOut: 1n, emergency: false, head: await client.getBlockNumber() });
console.log('SELL rest', j(rest));
ok(rest.ok, 'rest sold');
const after = await Promise.all(userA.map((u) => usdt(u!.address)));
for (let i = 0; i < 3; i++) {
  const lost = before[i]! - after[i]!;
  const want = (before[i]! * BigInt(RISK[i]!)) / 10_000n;
  ok(lost < (want * 3n) / 100n, `user ${i + 1} round trip cost ${formatUnits(lost, 18)} USDT (< 3% of the trade: pool fees only)`);
}
const exUsdt = await usdt(executor);
const exCake = await client.readContract({ address: CAKE, abi: ERC20, functionName: 'balanceOf', args: [executor] });
ok(exUsdt === 0n && exCake === 0n && (await client.getBalance({ address: executor })) === 0n, 'executor holds nothing');
const opBal1 = await client.getBalance({ address: opA!.address });
console.log(`operator: +${formatEther(parseEther('0.03'))} BNB deposits received earlier · spent ${formatEther(opBal0 - opBal1)} BNB gas on buy + 2 sells`);
ok(live.openLots().length === 0, 'no open lots left');

// signer refuses what the policy forbids
const bad = await signer.sign({ type: 'legacy', chainId, nonce: 999, to: BSC.USDT, data: '0x', value: 1n, gas: 21000n, gasPrice }).then(() => null, (e: Error) => e.message);
ok(bad && /not the executor/.test(bad), `signer refuses a transfer elsewhere (${bad})`);

signer.close();
await server.close();
console.log('\nSMOKE PASSED');
process.exit(0);
