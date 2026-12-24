import { BarChart3, Coins, Layers, Radar, Radio, Settings2, ShieldCheck, Telescope, UserRound, type LucideIcon } from 'lucide-react';

export interface NavItem {
  path: string;
  label: string;
  /** shorter label for the mobile tab bar */
  short?: string;
  icon: LucideIcon;
  /** Build phase that delivers the page with real data (CLAUDE.md §12). `ready` = works today. */
  phase: number;
  ready?: boolean;
  blurb: string;
  group: 'watch' | 'trade' | 'tune';
  /** shown and opened only for the admin wallet (COLD_WALLET_ADDRESS) */
  admin?: boolean;
}

/** Open to everyone; every other page needs a connected wallet (routes/RequireWallet). */
export const PUBLIC_PATHS = new Set(['/', '/scout', '/popular']);

/** The dashboard pages from spec §7.10 (the control bar is the top bar, not a page). */
export const NAV: NavItem[] = [
  { path: '/', label: 'Live feed', short: 'Feed', icon: Radio, phase: 2, ready: true, group: 'watch', blurb: 'Every launch the engine detects: source, pool, liquidity, notes. Verdicts join in Phase 4.' },
  { path: '/scout', label: 'Scout tokens', short: 'Scout', icon: Telescope, phase: 8, ready: true, group: 'watch', blurb: 'Tokens 48 h+ old that keep passing the Scout standard: pool, LP, contract, sellable, holders, trading, history and a public face. Research, then buy by hand or in auto mode.' },
  { path: '/popular', label: 'Popular tokens', short: 'Popular', icon: Coins, phase: 8, ready: true, group: 'watch', blurb: 'The top 20 established coins on BNB Chain to hold: chart and indicators, Fear & Greed, the market regime, and a swap from your own wallet.' },
  { path: '/positions', label: 'Positions', icon: Layers, phase: 5, ready: true, group: 'trade', blurb: 'Users: your share of each open trade, with exit. Admin: every bot position with PnL, TP/SL progress and sell / emergency buttons.' },
  { path: '/risk', label: 'Red flags', short: 'Flags', icon: ShieldCheck, phase: 8, ready: true, group: 'tune', blurb: 'Patterns and wallets the bot never trades: address suffix, contract code, launcher, creator / LP adder / funder wallets.' },
  { path: '/builders', label: 'Builders & latency', short: 'Builders', icon: Radar, phase: 7, ready: true, group: 'tune', blurb: 'Per-builder inclusion rate, p50/p95 latency, and every LIVE sell attempt with its tx and revert reason.' },
  { path: '/pnl', label: 'PnL & analytics', short: 'PnL', icon: BarChart3, phase: 5, ready: true, group: 'trade', blurb: 'Users: every trade the bot ran for you and its result. Admin: daily PnL, win rate by source and profile, and which skips would have won or lost.' },
  { path: '/account', label: 'My account', short: 'Account', icon: UserRound, phase: 2, ready: true, group: 'trade', blurb: 'Your EarlyBird account: approve USDT, risk per trade, gas credit, auto-trading, claim. Plus this device\'s appearance.' },
  { path: '/settings', label: 'Settings', icon: Settings2, phase: 2, ready: true, group: 'tune', admin: true, blurb: 'Admin only (the cold wallet): assets, control, live trading, trade sizes, connections.' },
];

export const GROUP_LABEL: Record<NavItem['group'], string> = {
  watch: 'Watch',
  trade: 'Trade',
  tune: 'Tune',
};

const by = (p: string) => NAV.find((n) => n.path === p)!;
/** Mobile tab bar: four tabs around the centre button. */
export const TABS: (NavItem | 'fab')[] = [by('/'), by('/positions'), 'fab', by('/pnl'), by('/risk')];

export function navFor(pathname: string): NavItem | undefined {
  if (pathname.startsWith('/launch/')) return { ...NAV[0]!, label: 'Token detail' };
  if (pathname.startsWith('/scout/')) return { ...by('/scout'), label: 'Scout token' };
  if (pathname.startsWith('/position/')) return { ...by('/positions'), label: 'Position' };
  if (pathname.startsWith('/popular/')) return { ...by('/popular'), label: 'Popular token' };
  return NAV.find((n) => n.path === pathname);
}
