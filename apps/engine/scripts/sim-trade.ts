/** Paper round trip from the CLI: pnpm --filter @lh/engine sim-trade [token ...] (default: the latest V2 WBNB launches from the API). */
import { createChainClients, BSC } from '@lh/chain';
import { loadConfig, type Address } from '@lh/shared';
import { parseEther } from 'viem';
import { simulateRoundTrip } from '../src/execution/paperSim';

const cfg = loadConfig();
const clients = createChainClients(cfg);
const api = process.env.API_URL ?? 'http://127.0.0.1:8796';
const size = parseEther(String(process.env.SIZE ?? cfg.PAPER_SIZE_BNB));
let tokens = process.argv.slice(2) as Address[];
if (!tokens.length) {
  const r = (await (await fetch(`${api}/launches?source=v2&limit=${process.env.N ?? 12}`)).json()) as { launches: { token: Address; quote: string; checks: { symbol: string | null; lp: string } | null }[] };
  tokens = r.launches.filter((l) => l.quote.toLowerCase() === BSC.WBNB.toLowerCase()).map((l) => l.token);
}
for (const token of tokens) {
  const t = Date.now();
  const r = await simulateRoundTrip(clients.http, { router: BSC.pancakeV2.router, wbnb: BSC.WBNB, token, sizeWei: size });
  console.log(
    `${token} ` +
      (r.ok
        ? `qty=${r.qty} back=${(Number(r.bnbBack) / 1e18).toFixed(8)} buyTax=${r.buyTaxBps} sellTax=${r.sellTaxBps} roundTrip=${r.roundTripBps}bps gas=${r.gasBuy}/${r.gasSell}`
        : `FAIL at ${r.stage}: ${r.error}`) +
      ` (${Date.now() - t} ms)`,
  );
}
await clients.close();
