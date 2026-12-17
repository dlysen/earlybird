/** Check token ownership from the CLI: pnpm --filter @lh/engine check-ownership <token> [...] */
import { createChainClients } from '@lh/chain';
import { loadConfig, type Address } from '@lh/shared';
import { checkOwnership } from '../src/risk/ownership';

const tokens = process.argv.slice(2) as Address[];
if (!tokens.length) throw new Error('usage: check-ownership <token> [...]');
const clients = createChainClients(loadConfig());
for (const t of tokens) {
  const o = await checkOwnership(clients.http, t);
  console.log(t, o.status, o.owner ?? '-', o.method ?? '-');
}
await clients.close();
