/**
 * On-chain consistency check for the address book. It proves the addresses are
 * live contracts that agree with each other (router → factory, router → WBNB, ...).
 * It does NOT replace the official-docs check: record both in docs/addresses.md.
 *
 *   pnpm addresses:verify
 */
import { loadConfig } from '@lh/shared';
import { parseAbi } from 'viem';
import { BSC } from '../addresses/bsc';
import { createChainClients } from '../clients';

const erc20 = parseAbi(['function symbol() view returns (string)', 'function decimals() view returns (uint8)']);
const v2Router = parseAbi(['function factory() view returns (address)', 'function WETH() view returns (address)']);
const v2Factory = parseAbi(['function allPairsLength() view returns (uint256)']);
const v3Factory = parseAbi(['function feeAmountTickSpacing(uint24) view returns (int24)']);

const cfg = loadConfig({ FALLBACK_RPC_URL: 'https://bsc-dataseed.bnbchain.org', ...process.env });
const { http: client, endpoints } = createChainClients(cfg);
if (cfg.CHAIN_ID !== 56) throw new Error('verify-addresses only knows BSC mainnet (56)');

type Row = { name: string; address: string; check: string; ok: boolean };
const rows: Row[] = [];
const eq = (a: string, b: string) => a.toLowerCase() === b.toLowerCase();

async function hasCode(name: string, address: `0x${string}`) {
  const code = await client.getCode({ address });
  rows.push({ name, address, check: `bytecode ${code ? (code.length - 2) / 2 : 0} bytes`, ok: !!code && code !== '0x' });
}

const block = await client.getBlockNumber();

await hasCode('WBNB', BSC.WBNB);
const wbnbSym = await client.readContract({ address: BSC.WBNB, abi: erc20, functionName: 'symbol' });
rows.push({ name: 'WBNB', address: BSC.WBNB, check: `symbol()=${wbnbSym}`, ok: wbnbSym === 'WBNB' });

await hasCode('USDT', BSC.USDT);
const [usdtSym, usdtDec] = await Promise.all([
  client.readContract({ address: BSC.USDT, abi: erc20, functionName: 'symbol' }),
  client.readContract({ address: BSC.USDT, abi: erc20, functionName: 'decimals' }),
]);
rows.push({ name: 'USDT', address: BSC.USDT, check: `symbol()=${usdtSym} decimals()=${usdtDec}`, ok: usdtSym === 'USDT' && usdtDec === 18 });

await hasCode('pancakeV2.router', BSC.pancakeV2.router);
const [rFactory, rWeth] = await Promise.all([
  client.readContract({ address: BSC.pancakeV2.router, abi: v2Router, functionName: 'factory' }),
  client.readContract({ address: BSC.pancakeV2.router, abi: v2Router, functionName: 'WETH' }),
]);
rows.push({ name: 'pancakeV2.router', address: BSC.pancakeV2.router, check: `factory()=v2 factory, WETH()=WBNB`, ok: eq(rFactory, BSC.pancakeV2.factory) && eq(rWeth, BSC.WBNB) });

await hasCode('pancakeV2.factory', BSC.pancakeV2.factory);
const pairs = await client.readContract({ address: BSC.pancakeV2.factory, abi: v2Factory, functionName: 'allPairsLength' });
rows.push({ name: 'pancakeV2.factory', address: BSC.pancakeV2.factory, check: `allPairsLength()=${pairs}`, ok: pairs > 1_000_000n });

await hasCode('pancakeV3.factory', BSC.pancakeV3.factory);
const fees = [100, 500, 2500, 10000] as const;
const spacing = await Promise.all(
  fees.map((f) => client.readContract({ address: BSC.pancakeV3.factory, abi: v3Factory, functionName: 'feeAmountTickSpacing', args: [f] })),
);
rows.push({ name: 'pancakeV3.factory', address: BSC.pancakeV3.factory, check: `tickSpacing 100/500/2500/10000 = ${spacing.join('/')}`, ok: spacing.join('/') === '1/10/50/200' });

const today = new Date().toISOString().slice(0, 10);
console.log(`On-chain check at block ${block} via ${endpoints.http.join(', ')} (${today})\n`);
for (const r of rows) console.log(`${r.ok ? 'PASS' : 'FAIL'}  ${r.name.padEnd(20)} ${r.address}  ${r.check}`);

const failed = rows.filter((r) => !r.ok);
if (failed.length) {
  console.error(`\n${failed.length} check(s) failed. Do not use these addresses.`);
  process.exit(1);
}
console.log('\nAll on-chain checks passed. Still required: confirm each address on its official docs page.');
