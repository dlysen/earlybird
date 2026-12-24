/**
 * LaunchHunter signer (spec §7.6): the only process that ever holds the hot-wallet key.
 *
 * - Key: an encrypted v3 keystore (`cast wallet import`), KEYSTORE_PATH. The passphrase comes from
 *   KEYSTORE_PASSWORD_FILE (a Docker secret) or, for dev, KEYSTORE_PASSWORD (removed from the env
 *   right after reading). Neither is ever logged.
 * - Interface: a unix socket (SIGNER_SOCKET), see server.ts. No TCP port.
 * - Policy: policy.ts. Caps come from this process's env, so a compromised engine can't raise them.
 */
import { readFileSync } from 'node:fs';
import { getAddress, parseEther, parseGwei, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { z } from 'zod';
import { decryptKeystore } from './keystore';
import { SignerServer } from './server';

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);
const addr = z.string().regex(/^0x[0-9a-fA-F]{40}$/).transform((a) => getAddress(a));
const num = (d: number) => z.coerce.number().positive().default(d);

const Env = z.object({
  KEYSTORE_PATH: z.string().min(1),
  KEYSTORE_PASSWORD_FILE: z.string().optional(),
  KEYSTORE_PASSWORD: z.string().optional(),
  /** Refuse to start if the keystore holds another address (catches a swapped file). */
  SIGNER_EXPECTED_ADDRESS: addr.optional(),
  SIGNER_SOCKET: z.string().default('/run/lh/signer.sock'),
  SIGNER_STATE_PATH: z.string().default('/var/lib/lh-signer/state.json'),
  CHAIN_ID: z.coerce.number().int().positive(),
  EXECUTOR_ADDRESS: addr,
  COLD_WALLET_ADDRESS: addr,
  /** BNB the hot wallet may send as value per day (builder tips + gas-credit refunds) */
  SIGNER_MAX_DAILY_VALUE_BNB: num(0.5),
  SIGNER_MAX_TIP_BNB: num(0.001),
  SIGNER_MAX_REFUND_BNB: num(0.05),
  SIGNER_MAX_USERS: z.coerce.number().int().min(1).max(100).default(60),
  SIGNER_MAX_GAS: z.coerce.number().int().positive().default(8_000_000),
  SIGNER_MAX_GAS_PRICE_GWEI: num(5),
  SIGNER_MAX_BUY_TAX_BPS: z.coerce.number().int().min(0).max(10_000).default(1000),
  SIGNER_MAX_SELL_TAX_BPS: z.coerce.number().int().min(0).max(10_000).default(1000),
  SIGNER_MAX_ROUND_TRIP_BPS: z.coerce.number().int().min(0).max(10_000).default(2000),
  SIGNER_MAX_SIGNS_PER_MIN: z.coerce.number().int().positive().default(30),
});

function fail(msg: string): never {
  log(`[signer] ${msg}`);
  process.exit(1);
}

const parsed = Env.safeParse(process.env);
if (!parsed.success) fail(`bad config: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
const env = parsed.data;

let password: string;
if (env.KEYSTORE_PASSWORD_FILE) {
  try {
    password = readFileSync(env.KEYSTORE_PASSWORD_FILE, 'utf8').replace(/\r?\n$/, '');
  } catch {
    fail('cannot read KEYSTORE_PASSWORD_FILE');
  }
} else if (env.KEYSTORE_PASSWORD !== undefined) {
  password = env.KEYSTORE_PASSWORD;
} else {
  fail('set KEYSTORE_PASSWORD_FILE (Docker secret) or KEYSTORE_PASSWORD');
}
delete process.env.KEYSTORE_PASSWORD;

let json: string;
try {
  json = readFileSync(env.KEYSTORE_PATH, 'utf8');
} catch {
  fail('cannot read KEYSTORE_PATH');
}

let account: ReturnType<typeof privateKeyToAccount>;
try {
  const { privateKey } = decryptKeystore(json, password);
  password = '';
  account = privateKeyToAccount(`0x${privateKey.toString('hex')}` as Hex);
  privateKey.fill(0);
} catch (e) {
  fail(`keystore: ${(e as Error).name === 'KeystoreError' ? (e as Error).message : 'decrypt failed'}`);
}
if (env.SIGNER_EXPECTED_ADDRESS && account.address !== env.SIGNER_EXPECTED_ADDRESS) {
  fail(`keystore holds ${account.address}, expected ${env.SIGNER_EXPECTED_ADDRESS}`);
}
if (account.address === env.COLD_WALLET_ADDRESS) fail('the hot wallet must not be the cold wallet');

const server = new SignerServer(
  account,
  {
    chainId: env.CHAIN_ID,
    executor: env.EXECUTOR_ADDRESS,
    coldWallet: env.COLD_WALLET_ADDRESS,
    maxDailyValueWei: parseEther(String(env.SIGNER_MAX_DAILY_VALUE_BNB)),
    maxTipWei: parseEther(String(env.SIGNER_MAX_TIP_BNB)),
    maxRefundWei: parseEther(String(env.SIGNER_MAX_REFUND_BNB)),
    maxUsersPerLot: env.SIGNER_MAX_USERS,
    maxGas: BigInt(env.SIGNER_MAX_GAS),
    maxGasPriceWei: parseGwei(String(env.SIGNER_MAX_GAS_PRICE_GWEI)),
    maxBuyTaxBps: env.SIGNER_MAX_BUY_TAX_BPS,
    maxSellTaxBps: env.SIGNER_MAX_SELL_TAX_BPS,
    maxRoundTripBps: env.SIGNER_MAX_ROUND_TRIP_BPS,
    maxSignsPerMinute: env.SIGNER_MAX_SIGNS_PER_MIN,
  },
  { socketPath: env.SIGNER_SOCKET, statePath: env.SIGNER_STATE_PATH, log },
);
await server.listen();
log(
  `[signer] ${account.address} on ${env.SIGNER_SOCKET} · chain ${env.CHAIN_ID} · executor ${env.EXECUTOR_ADDRESS} · ` +
    `≤ ${env.SIGNER_MAX_USERS} users/lot, tip ≤ ${env.SIGNER_MAX_TIP_BNB}, refund ≤ ${env.SIGNER_MAX_REFUND_BNB}, value ≤ ${env.SIGNER_MAX_DAILY_VALUE_BNB} BNB/day`,
);

const stop = async () => {
  await server.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
