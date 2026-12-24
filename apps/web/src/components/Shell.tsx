// The app shell (adapted from trading-hub): Lumen's mobile shell (header, tab bar, drawer, sheets, toasts)
// below 1024px, and the desktop layout at lg: fixed sidebar + top bar (= the spec's control bar).
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { Bird, ChevronRight, Lock, Crosshair, Menu, OctagonX, Palette, Radio, Settings as SettingsIcon, X } from 'lucide-react';
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router';
import { api, controlToken, LIVE_BOOK_LABEL, type Health, type LiveBook } from '../lib/api';
import { useLive, type LiveState } from '../lib/live';
import { GROUP_LABEL, NAV, PUBLIC_PATHS, TABS, navFor, type NavItem } from '../lib/nav';
import { useAccount } from 'wagmi';
import { useThemeState } from '../lib/theme';
import { AccentPicker, ModeSwitch, ThemeToggleButton } from './ThemeControls';
import { ConnectButton } from '../wallet/WalletUi';
import { useRole } from '../wallet/role';
import { Sheet, UiContext, useUi, type UiState } from './Ui';
import { cx } from './ui';

export function useHealth() {
  return useQuery({ queryKey: ['health'], queryFn: api.health, refetchInterval: 15_000, retry: false });
}

function Brand({ light }: { light?: boolean }) {
  return (
    <span className="flex items-center gap-2.5">
      <span className={cx('grid size-9 place-items-center rounded-xl', light ? 'bg-white/20 backdrop-blur' : 'bg-linear-to-br from-brand to-brand-2 text-on-brand shadow-glow')}>
        <Bird className="size-[18px]" />
      </span>
      <span className="text-[15px] font-extrabold tracking-tight">EarlyBird</span>
    </span>
  );
}

// ------------------------------------------------------------------ control-bar pills
/** The engine heartbeat is fresh when written in the last 15 s (its Redis TTL). */
function engineUp(h: Health | undefined) {
  return !!h?.engine && Date.now() - h.engine.at < 15_000;
}

function SystemPill() {
  const h = useHealth();
  if (h.isPending) return <span className="status-pill tone-neutral">Checking</span>;
  if (h.isError) return <span className="status-pill tone-danger" title="The API is not answering">API down</span>;
  const d = h.data;
  const parts = [!d.db && 'DB', !d.redis && 'Redis'].filter(Boolean);
  if (parts.length) return <span className="status-pill tone-warn" title={`${parts.join(' and ')} not reachable from the API`}>{parts.join(' + ')} down</span>;
  if (!engineUp(d)) return <span className="status-pill tone-warn" title="No engine heartbeat in the last 15 s">Engine off</span>;
  return <span className="status-pill tone-ok">Engine up</span>;
}

/** What the real book is doing right now: LIVE only when MODE=LIVE, ready and armed; else PAPER. */
export function useTradingMode(): { live: boolean; label: 'LIVE' | 'PAPER' | 'DEMO'; detail: string } {
  const demo = useControl().data?.demo;
  const e = useHealth().data?.engine;
  const l = e?.live;
  if (demo) return { live: false, label: 'DEMO', detail: 'demo mode: simulated trades, no real buys' };
  const live = e?.mode === 'LIVE' && !!l?.ready && !!l?.armed;
  return {
    live,
    label: live ? 'LIVE' : 'PAPER',
    detail: live ? `real BNB · ${l?.sizeBnb ?? '?'} BNB per trade` : e?.mode === 'LIVE' ? 'LIVE not armed: simulated fills' : 'simulated fills',
  };
}

function ModePill() {
  const h = useHealth();
  const demo = useControl().data?.demo;
  const e = h.data?.engine;
  const mode = e?.mode ?? 'PAPER';
  const live = e?.live;
  if (demo)
    return (
      <span className="status-pill tone-info" title="Demo mode: positions and PnL are simulated trades, no real buys">
        DEMO
      </span>
    );
  if (mode !== 'LIVE')
    return (
      <span className="status-pill tone-info" title="Paper mode: nothing is signed">
        PAPER
      </span>
    );
  const books = live?.books ?? { sniper: { armed: !!live?.armed, by: live?.armedBy ?? null, at: live?.armedAt ?? null } };
  const on = (Object.keys(LIVE_BOOK_LABEL) as LiveBook[]).filter((b) => books[b]?.armed);
  const armed = on.length > 0 && !!live?.ready;
  const names = on.map((b) => LIVE_BOOK_LABEL[b]).join(' + ');
  const title = armed
    ? `LIVE: ${on.map((b) => `${LIVE_BOOK_LABEL[b]} (armed by ${books[b]?.by ?? '?'})`).join(', ')}. Other books paper-trade.`
    : live?.ready
      ? 'MODE=LIVE, ready, no book armed: everything paper-trades'
      : `MODE=LIVE but not ready: ${live?.reason ?? 'boot checks pending'}`;
  return (
    <span className={cx('status-pill', armed ? 'tone-danger' : 'tone-warn')} title={title}>
      {armed ? `LIVE · ${names}` : live?.ready ? 'LIVE · disarmed' : 'LIVE · not ready'}
    </span>
  );
}

function LagPill() {
  const h = useHealth();
  const e = h.data?.engine;
  if (!e || !engineUp(h.data)) return null;
  const paused = e.entries === 'paused';
  const lag = e.lagP50 === null ? '–' : `${Math.round(e.lagP50)} ms`;
  return (
    <span
      className={cx('status-pill', paused ? 'tone-danger' : (e.lagP95 ?? 0) > 900 ? 'tone-warn' : 'tone-ok')}
      title={`Head ${e.head ?? '–'} · lag p50 ${lag}, p95 ${e.lagP95 === null ? '–' : Math.round(e.lagP95) + ' ms'} · missed ${e.missed}${paused ? ` · entries paused: ${e.pausedFor.join(', ')}` : ''}`}
    >
      {paused ? 'Entries paused' : `Lag ${lag}`}
    </span>
  );
}

const LIVE_LABEL: Record<LiveState, string> = { open: 'Live', connecting: 'Connecting', closed: 'Offline' };
function LivePill() {
  const { live } = useUi();
  return (
    <span className={cx('status-pill', live.state === 'open' ? 'tone-ok' : live.state === 'connecting' ? 'tone-neutral' : 'tone-danger')} title="Live launch stream">
      <Radio className="size-3.5" /> {LIVE_LABEL[live.state]}
    </span>
  );
}

export function useControl() {
  return useQuery({ queryKey: ['control'], queryFn: api.control, refetchInterval: 10_000, retry: false });
}

/**
 * Kill switch (spec §7.8): stops NEW entries; open positions keep their exits. Needs the API_TOKEN
 * saved in Settings. The engine reads lh:kill every 3 s.
 */
function KillButton({ block }: { block?: boolean }) {
  const c = useControl();
  const qc = useQueryClient();
  const { toast } = useUi();
  const on = c.data?.kill === true;
  const m = useMutation({
    mutationFn: () => (on ? api.resume() : api.kill()),
    onSuccess: (r) => toast(r.kill ? 'Kill switch ON: no new entries' : 'Kill switch cleared', r.kill ? 'danger' : 'success'),
    onError: (e: Error) => toast(`Kill switch: ${e.message}`, 'danger'),
    onSettled: () => void qc.invalidateQueries({ queryKey: ['control'] }),
  });
  const why = !c.data?.controlEnabled
    ? 'Control is off: set API_TOKEN in .env and restart the api'
    : !controlToken.get()
      ? 'Save the API token in Settings first'
      : null;
  const click = () => {
    if (!on && !window.confirm('Stop all NEW entries? Open positions keep their exits.')) return;
    m.mutate();
  };
  return (
    <button
      type="button"
      className={cx('btn btn-sm', on ? 'btn-danger' : 'tone-danger', block && 'btn-block')}
      disabled={!!why || m.isPending || c.isPending}
      onClick={click}
      title={why ?? (on ? 'Kill switch is ON: click to clear it' : 'Stop new entries')}
      aria-pressed={on}
    >
      <OctagonX /> {on ? 'Kill ON · resume' : 'Kill switch'}
    </button>
  );
}

// ------------------------------------------------------------------ navigation
function NavSections({ onNavigate }: { onNavigate?: () => void }) {
  const { isAdmin } = useRole();
  return (
    <>
      {(['watch', 'trade', 'tune'] as const).map((g) => (
        <div key={g}>
          <p className="th-nav-label">{GROUP_LABEL[g]}</p>
          {NAV.filter((n) => n.group === g && (!n.admin || isAdmin)).map((n) => (
            <NavRow key={n.path} item={n} onNavigate={onNavigate} />
          ))}
        </div>
      ))}
    </>
  );
}

function NavRow({ item, onNavigate }: { item: NavItem; onNavigate?: (() => void) | undefined }) {
  const Icon = item.icon;
  const { isConnected } = useAccount();
  const locked = !isConnected && !PUBLIC_PATHS.has(item.path);
  return (
    <NavLink to={item.path} end={item.path === '/'} onClick={onNavigate} className={({ isActive }) => cx('menu-link', isActive && 'is-active')}>
      <span className="icon-box icon-box-sm">
        <Icon className="size-[18px]" />
      </span>
      <span className="min-w-0 flex-1 truncate">{item.label}</span>
      {locked && <Lock className="size-3.5 opacity-60" aria-label="Connect a wallet to open" />}
      {item.ready ? <ChevronRight className="lg:hidden" /> : <span className="tag">P{item.phase}</span>}
    </NavLink>
  );
}

// ------------------------------------------------------------------ mobile
function MobileHeader({ title, onMenu }: { title: string; onMenu: () => void }) {
  const { openSheet } = useUi();
  return (
    <>
      <header className="header header-solid lg:hidden">
        <button type="button" className="head-btn" onClick={onMenu} aria-label="Open menu">
          <Menu className="size-5" />
        </button>
        <span className="header-title">{title}</span>
        <ConnectButton />
        <button type="button" className="head-btn" onClick={() => openSheet('status')} aria-label="Status">
          <Radio className="size-5" />
        </button>
      </header>
      <div className="header-spacer lg:hidden" />
    </>
  );
}

function TabBar() {
  const { openSheet } = useUi();
  return (
    <nav className="tabbar lg:hidden" aria-label="Main">
      <div className="tabbar-inner">
        {TABS.map((t) =>
          t === 'fab' ? (
            <button key="fab" type="button" className="tab" onClick={() => openSheet('status')} aria-label="Status and controls">
              <span className="tab-fab">
                <Crosshair className="size-6" />
              </span>
            </button>
          ) : (
            <NavLink key={t.path} to={t.path} end={t.path === '/'} className={({ isActive }) => cx('tab', isActive && 'is-active')}>
              <t.icon />
              <span>{t.short ?? t.label}</span>
            </NavLink>
          ),
        )}
      </div>
    </nav>
  );
}

function DrawerModeChip() {
  const m = useTradingMode();
  return (
    <span className={cx('chip h-7 text-[11.5px] text-white', m.live ? 'bg-rose-600' : 'glass')} title={m.detail}>
      {m.label}
    </span>
  );
}

function SidebarModeLine() {
  const m = useTradingMode();
  return (
    <div className="border-t border-line p-4 text-[11.5px] text-muted" title={m.detail}>
      BSC mainnet · chain 56 · <span className={cx('font-semibold', m.live ? 'text-rose-600 dark:text-rose-400' : '')}>{m.label}</span>
    </div>
  );
}

function Drawer({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <>
      <aside className={cx('drawer lg:hidden', open && 'is-open')} aria-label="Side menu" aria-hidden={!open} inert={!open}>
        <div className="bg-mesh shape-bubbles px-5 pb-6 pt-[calc(env(safe-area-inset-top)+20px)] text-white">
          <div className="relative flex items-center justify-between">
            <Brand light />
            <button type="button" className="grid size-10 place-items-center rounded-2xl bg-white/15 backdrop-blur" onClick={onClose} aria-label="Close menu">
              <X className="size-5" />
            </button>
          </div>
          <p className="relative mt-4 text-[12.5px] text-white/75">BSC launch sniper</p>
          <div className="relative mt-3 flex flex-wrap gap-2">
            <DrawerModeChip />
          </div>
        </div>
        <nav className="flex-1 overflow-y-auto px-3 pb-4">
          <NavSections onNavigate={onClose} />
          <div className="divider my-4" />
          <p className="th-nav-label pt-0">Appearance</p>
          <div className="space-y-3 px-3">
            <ModeSwitch />
            <AccentPicker size="size-8" />
          </div>
        </nav>
      </aside>
      <div className={cx('drawer-backdrop lg:hidden', open && 'is-open')} onClick={onClose} />
    </>
  );
}

/** Mobile control bar: the same pills as the desktop top bar, in a sheet. */
function StatusSheet() {
  const { openSheet } = useUi();
  const nav = useNavigate();
  const go = (to: string) => {
    openSheet(null);
    nav(to);
  };
  return (
    <Sheet id="status" label="Status and controls">
      <div className="px-5 pb-1 pt-3">
        <h3 className="text-lg font-extrabold">Status</h3>
        <p className="section-sub">Engine, node and stream health, and the kill switch.</p>
      </div>
      <div className="flex flex-wrap gap-2 px-5 py-3">
        <SystemPill />
        <ModePill />
        <LagPill />
        <LivePill />
      </div>
      <div className="grid grid-cols-2 gap-3 px-4 py-2">
        <button type="button" className="btn btn-neutral btn-block" onClick={() => openSheet('appearance')}>
          <Palette /> Appearance
        </button>
        <SettingsOrAccount go={go} />
      </div>
      <AdminOnly>
        <div className="px-4 pb-2">
          <KillButton block />
        </div>
      </AdminOnly>
    </Sheet>
  );
}

// ------------------------------------------------------------------ desktop
function Sidebar() {
  return (
    <aside className="th-sidebar" aria-label="Main">
      <div className="flex h-16 shrink-0 items-center px-5">
        <Link to="/">
          <Brand />
        </Link>
      </div>
      <nav className="flex-1 overflow-y-auto px-3 pb-4">
        <NavSections />
      </nav>
      <SidebarModeLine />
    </aside>
  );
}

/** Shows its children only to the admin (the executor owner wallet). */
/** Admin: Settings. Everyone else: their own account. */
function SettingsOrAccount({ go }: { go: (path: string) => void }) {
  const admin = useRole().isAdmin;
  return (
    <button type="button" className="btn btn-neutral btn-block" onClick={() => go(admin ? '/settings' : '/account')}>
      <SettingsIcon /> {admin ? 'Settings' : 'My account'}
    </button>
  );
}

export function AdminOnly({ children }: { children: ReactNode }) {
  return useRole().isAdmin ? <>{children}</> : null;
}

function Topbar({ item }: { item: NavItem | undefined }) {
  const { openSheet } = useUi();
  return (
    <header className="th-topbar">
      <div className="min-w-0 flex-1">
        <p className="eyebrow">{item ? GROUP_LABEL[item.group] : ''}</p>
        <h1 className="truncate text-[19px] font-extrabold leading-tight">{item?.label ?? 'Not found'}</h1>
      </div>
      <SystemPill />
      <ModePill />
      <LagPill />
      <LivePill />
      <AdminOnly>
        <KillButton />
      </AdminOnly>
      <button type="button" className="head-btn" onClick={() => openSheet('appearance')} aria-label="Appearance">
        <Palette className="size-5" />
      </button>
      <ThemeToggleButton />
      <ConnectButton />
    </header>
  );
}

function AppearanceSheet() {
  return (
    <Sheet id="appearance" label="Appearance">
      <div className="space-y-4 px-5 pb-4 pt-3">
        <div>
          <h3 className="text-lg font-extrabold">Appearance</h3>
          <p className="section-sub">Saved on this device.</p>
        </div>
        <ModeSwitch />
        <div>
          <p className="eyebrow mb-2.5">Colour</p>
          <AccentPicker size="size-9" />
        </div>
      </div>
    </Sheet>
  );
}

// ------------------------------------------------------------------ shell
export function Shell() {
  const { pathname } = useLocation();
  const t = useThemeState();
  const live = useLive();
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [sheet, openSheet] = useState<string | null>(null);
  const [toasts, setToasts] = useState<{ id: number; message: string; tone: string }[]>([]);
  const nextId = useRef(0);

  const toast = useCallback((message: string, tone: 'dark' | 'success' | 'danger' = 'dark') => {
    const id = ++nextId.current;
    setToasts((x) => [...x, { id, message, tone }]);
    setTimeout(() => setToasts((x) => x.filter((y) => y.id !== id)), 2800);
  }, []);

  const theme = useMemo<UiState['theme']>(
    () => ({
      ...t,
      save: ({ mode, accent }) => {
        if (mode) t.setMode(mode);
        if (accent) t.setAccent(accent);
      },
    }),
    [t],
  );

  useEffect(() => {
    document.body.style.overflow = sheet || drawerOpen ? 'hidden' : '';
  }, [sheet, drawerOpen]);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        openSheet(null);
        setDrawerOpen(false);
      }
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, []);
  useEffect(() => {
    window.scrollTo(0, 0);
  }, [pathname]);

  const item = navFor(pathname);
  const ui = useMemo<UiState>(() => ({ theme, sheet, openSheet, toast, live }), [theme, sheet, toast, live]);

  return (
    <UiContext.Provider value={ui}>
      <Sidebar />
      <div className="th-main">
        <div className="app">
          <MobileHeader title={item?.label ?? 'EarlyBird'} onMenu={() => setDrawerOpen(true)} />
          <Topbar item={item} />
          <main className="page" id="main">
            <div className="th-content">
              <Outlet />
            </div>
          </main>
          <TabBar />
        </div>
      </div>
      <Drawer open={drawerOpen} onClose={() => setDrawerOpen(false)} />
      <div className={cx('backdrop', sheet && 'is-open')} onClick={() => openSheet(null)} />
      <StatusSheet />
      <AppearanceSheet />
      <div className="toast-root" aria-live="polite">
        {toasts.map((x) => (
          <div key={x.id} className={cx('toast', x.tone === 'success' && 'bg-emerald-600 text-white', x.tone === 'danger' && 'bg-rose-600 text-white')} role="status">
            <span className="flex-1">{x.message}</span>
          </div>
        ))}
      </div>
    </UiContext.Provider>
  );
}
