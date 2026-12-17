/**
 * End-to-end smoke test of the paper position manager on a real pool, nothing written anywhere:
 * opens a paper position on CAKE/WBNB at the simulated fill, marks it every block, and lets a short
 * time exit close it. pnpm --filter @lh/engine paper-smoke  (HOLD_SEC=20 by default)
 */
import { BSC, createChainClients, HeadMonitor } from '@lh/chain';
import { loadConfig, type Address } from '@lh/shared';
import { parseEther } from 'viem';
import { simulateRoundTrip } from '../src/execution/paperSim';
import { PositionManager, realizedPnlWei } from '../src/positions/manager';
import { parseLadder } from '../src/positions/exits';

const cfg = loadConfig();
const clients = createChainClients(cfg);
const CAKE = '0x0E09FaBB73Bd3Ade0a17ECC321fD13a19e81cE82' as Address;
const PAIR = '0x0eD7e52944161450477ee417DE9Cd3a859b14fD0' as Address; // CAKE/WBNB V2
const hold = Number(process.env.HOLD_SEC ?? 20) * 1000;
const size = parseEther('0.0004');
const say = (m: string) => console.log(`${new Date().toISOString().slice(11, 23)} ${m}`);

const m = new PositionManager(
  clients.http,
  { router: BSC.pancakeV2.router, wbnb: BSC.WBNB, ladder: parseLadder('2:0.5,4:0.25'), stopLossPct: 35, trailPct: 30, maxHoldMs: hold, blockDropPct: 30, fromEntryPct: 50, maxSellTaxBps: 1000, updateMs: 2_000 },
  {
    onTrade: (_p, t) => say(`trade ${t.side} ${(Number(t.quoteWei) / 1e18).toFixed(8)} BNB gas ${(Number(t.gasWei) / 1e18).toFixed(8)} ${t.reason} ${t.detail ?? ''}`),
    onUpdate: (p) => say(`mark ${p.status} ${p.lastMultiple.toFixed(4)}x open=${p.qtyOpen}`),
    onClose: (p) => {
      say(`closed: ${p.exitReason} · pnl ${(Number(realizedPnlWei(p)) / 1e18).toFixed(8)} BNB`);
      mon.stop();
      void clients.close().then(() => process.exit(0));
    },
    log: say,
  },
);
m.gasPriceWei = await clients.http.getGasPrice();
const sim = await simulateRoundTrip(clients.http, { router: BSC.pancakeV2.router, wbnb: BSC.WBNB, token: CAKE, sizeWei: size });
if (!sim.ok) throw new Error(`sim failed: ${sim.stage} ${sim.error}`);
const [r0, r1] = (await clients.http.readContract({ address: PAIR, abi: [{ type: 'function', name: 'getReserves', stateMutability: 'view', inputs: [], outputs: [{ type: 'uint112' }, { type: 'uint112' }, { type: 'uint32' }] }], functionName: 'getReserves' })) as readonly [bigint, bigint, number];
m.openFrom({ launchId: 'smoke', token: CAKE, pair: PAIR, symbol: 'CAKE', profile: 'safe', sizeWei: size, entryQuote: CAKE.toLowerCase() < BSC.WBNB.toLowerCase() ? r1 : r0, block: null }, sim);
const mon = new HeadMonitor({ client: clients.ws!, onHead: (h) => void m.onHead(BigInt(h.number)), onError: (e) => say(`head error ${e.message}`) });
mon.start();
setTimeout(() => {
  say('timeout: no close within hold + 30 s');
  process.exit(1);
}, hold + 30_000).unref();
