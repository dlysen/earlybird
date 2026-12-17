import { BarChart3, Layers, Radar, Radio, Settings2, ShieldCheck, Telescope, type LucideIcon } from 'lucide-react';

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
}

/** The dashboard pages from spec §7.10 (the control bar is the top bar, not a page). */
export const NAV: NavItem[] = [
  { path: '/', label: 'Live feed', short: 'Feed', icon: Radio, phase: 2, ready: true, group: 'watch', blurb: 'Every launch the engine detects: source, pool, liquidity, notes. Verdicts join in Phase 4.' },
  { path: '/scout', label: 'Scout tokens', short: 'Scout', icon: Telescope, phase: 8, ready: true, group: 'watch', blurb: 'Tokens 48 h+ old that keep passing the Scout standard: pool, LP, contract, sellable, holders, trading, history and a public face. Research, then buy by hand or in auto mode.' },
  { path: '/positions', label: 'Positions', icon: Layers, phase: 5, ready: true, group: 'trade', blurb: 'Open positions with PnL, entry vs current price, TP/SL progress, and sell / emergency buttons.' },
  { path: '/risk', label: 'Red flags', short: 'Flags', icon: ShieldCheck, phase: 8, ready: true, group: 'tune', blurb: 'Patterns and wallets the bot never trades: address suffix, contract code, launcher, creator / LP adder / funder wallets.' },
  { path: '/builders', label: 'Builders & latency', short: 'Builders', icon: Radar, phase: 7, ready: true, group: 'tune', blurb: 'Per-builder inclusion rate, p50/p95 latency, and every LIVE sell attempt with its tx and revert reason.' },
  { path: '/pnl', label: 'PnL & analytics', short: 'PnL', icon: BarChart3, phase: 5, ready: true, group: 'trade', blurb: 'Daily PnL, win rate by source and profile, and which skips would have won or lost.' },
  { path: '/settings', label: 'Settings', icon: Settings2, phase: 2, ready: true, group: 'tune', blurb: 'Appearance and connection status.' },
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
  return NAV.find((n) => n.path === pathname);
}
