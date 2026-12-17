import type { Tone } from '../components/ui';
import type { Launch, LaunchSource, Ownership, OwnershipFilter } from './api';

/** BSC quote tokens the engine accepts (lowercase). */
const QUOTES: Record<string, { symbol: string; kind: 'bnb' | 'usd' }> = {
  '0xbb4cdb9cbd36b01bd1cbaebf2de08d9173bc095c': { symbol: 'WBNB', kind: 'bnb' },
  '0x0000000000000000000000000000000000000000': { symbol: 'BNB', kind: 'bnb' },
  '0x55d398326f99059ff775485246999027b3197955': { symbol: 'USDT', kind: 'usd' },
};

/** Owner badge: green = nobody can call owner-only functions any more, amber = the dev still can. */
export function ownershipBadge(o: Ownership | null, detectedAt: string, now = Date.now()): { label: string; tone: Tone; title: string } {
  if (!o) {
    const fresh = now - new Date(detectedAt).getTime() < 120_000;
    return { label: fresh ? 'Checking' : '–', tone: 'neutral', title: fresh ? 'Owner check in progress' : 'Not checked' };
  }
  const caveat = 'Hidden admin roles are not checked yet (Phase 4).';
  switch (o.status) {
    case 'renounced':
      return { label: 'Renounced', tone: 'ok', title: `${o.method ?? 'owner()'} returns ${o.owner ?? '0x0'}. ${caveat}` };
    case 'none':
      return { label: 'No owner', tone: 'info', title: `No owner() / getOwner() function: nothing to renounce. ${caveat}` };
    case 'owned':
      return { label: 'Owned', tone: 'warn', title: `Owner ${o.owner} via ${o.method}. Re-checked for 1 h after launch.` };
    default:
      return { label: 'Unknown', tone: 'neutral', title: 'Owner check failed (RPC error); retried on schedule.' };
  }
}

export const OWNERSHIP_FILTERS: { value: OwnershipFilter | undefined; label: string }[] = [
  { value: undefined, label: 'Any owner' },
  { value: 'renounced', label: 'Renounced' },
  { value: 'ownerless', label: 'Renounced or no owner' },
  { value: 'none', label: 'No owner fn' },
  { value: 'owned', label: 'Owned' },
];

/** Does a launch belong in a list filtered by ownership? (live updates) */
export function matchesOwnership(o: Ownership | null, f: OwnershipFilter | undefined): boolean {
  if (!f) return true;
  if (f === 'pending') return o === null;
  if (!o) return false;
  if (f === 'ownerless') return o.status === 'renounced' || o.status === 'none';
  return o.status === f;
}

export const SOURCE_LABEL: Record<LaunchSource, string> = {
  v2: 'PCS V2',
  v3: 'PCS V3',
  'infinity-cl': 'Infinity CL',
  'infinity-bin': 'Infinity Bin',
  'fourmeme-grad': 'four.meme',
  'flap-grad': 'Flap',
  'trading-enabled': 'Trading on',
  mempool: 'Mempool',
};

export const SOURCE_TONE: Record<LaunchSource, Tone> = {
  v2: 'neutral',
  v3: 'info',
  'infinity-cl': 'brand',
  'infinity-bin': 'brand',
  'fourmeme-grad': 'ok',
  'flap-grad': 'ok',
  'trading-enabled': 'warn',
  mempool: 'warn',
};

export const ALL_SOURCES = Object.keys(SOURCE_LABEL) as LaunchSource[];

export const quoteSymbol = (addr: string) => QUOTES[addr.toLowerCase()]?.symbol ?? short(addr);

/** Raw 18-decimal quote amount → human number. */
export function quoteAmount(raw: string | null): number | undefined {
  if (raw === null) return undefined;
  return Number(BigInt(raw)) / 1e18;
}

/** BNB-equivalent liquidity (USD quotes converted with the engine's BNB price). */
export function liquidityBnb(l: Launch, bnbUsd: number | undefined): number | undefined {
  const amt = quoteAmount(l.liquidityQuote);
  const q = QUOTES[l.quote.toLowerCase()];
  if (amt === undefined || !q) return undefined;
  if (q.kind === 'bnb') return amt;
  return bnbUsd ? amt / bnbUsd : undefined;
}

export function fmtAmount(n: number | undefined, digits = 2): string {
  if (n === undefined || !Number.isFinite(n)) return '–';
  if (n !== 0 && Math.abs(n) < 0.01) return n.toExponential(1);
  return n.toLocaleString(undefined, { maximumFractionDigits: digits, minimumFractionDigits: n >= 100 ? 0 : Math.min(digits, 2) });
}

export const short = (a: string, head = 6, tail = 4) => (a.length <= head + tail + 1 ? a : `${a.slice(0, head)}…${a.slice(-tail)}`);

export const bscscan = {
  token: (a: string) => `https://bscscan.com/token/${a}`,
  address: (a: string) => `https://bscscan.com/address/${a}`,
  tx: (h: string) => `https://bscscan.com/tx/${h}`,
  block: (b: string) => `https://bscscan.com/block/${b}`,
};

/** Is a pool id an Infinity PoolId (bytes32) rather than a contract address? */
export const isPoolId = (p: string) => p.length === 66;

export function ago(iso: string, now = Date.now()): string {
  const s = Math.max(0, Math.round((now - new Date(iso).getTime()) / 1000));
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86_400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86_400)}d ago`;
}

export const clockTime = (iso: string) => new Date(iso).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit' });

/** Notes the engine attaches that deserve a warning colour on the feed. */
export function noteTone(n: string): Tone {
  if (n.startsWith('hook:') || n === 'fee>=10%') return 'danger';
  if (n.startsWith('hooks=') || n.endsWith('-unconfirmed') || n === 'single-sided') return 'warn';
  return 'neutral';
}
