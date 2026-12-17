/** Run the launch safety + price check from the CLI: pnpm --filter @lh/engine check-launch <launchId> [...] (reads the launch from the API). */
import { createChainClients } from '@lh/chain';
import { loadConfig, type Address } from '@lh/shared';
import { checkOwnership } from '../src/risk/ownership';
import { LaunchChecker, type LaunchLite } from '../src/risk/launchChecks';

const api = process.env.API_URL ?? 'http://127.0.0.1:8796';
const ids = process.argv.slice(2);
const clients = createChainClients(loadConfig());
const checker = new LaunchChecker(clients.http);
const list = ids.length
  ? await Promise.all(ids.map(async (id) => ((await (await fetch(`${api}/launches/${encodeURIComponent(id)}`)).json()) as { launch: LaunchLite }).launch))
  : (((await (await fetch(`${api}/launches?limit=${process.env.N ?? 10}`)).json()) as { launches: LaunchLite[] }).launches);
for (const l of list) {
  const o = await checkOwnership(clients.http, l.token as Address);
  const t = Date.now();
  const c = await checker.check(l, o.owner, 1);
  const unlock = c.lpUnlockAt === null ? '' : c.lpUnlockAt === Number.MAX_SAFE_INTEGER ? ' unlock=forever' : ` unlock=${new Date(c.lpUnlockAt).toISOString().slice(0, 10)}`;
  console.log(
    `${l.source.padEnd(13)} ${l.token.slice(-6)} owner=${o.status.padEnd(9)} mint=${c.mint}${c.mintBy ? `(${c.mintBy.slice(0, 8)})` : ''}${c.upgradeable ? ' PROXY' : ''} ` +
      `lp=${c.lp} burned=${c.lpBurnedBps ?? '-'} locked=${c.lpLockedBps ?? '-'} dev=${c.lpDevBps ?? '-'}${unlock} ` +
      `price=${c.priceNow?.toExponential(3) ?? '-'} mcap=${c.mcapNow?.toFixed(1) ?? '-'} liq=${c.liqNow?.toFixed(2) ?? '-'} (${Date.now() - t} ms)`,
  );
}
await clients.close();
