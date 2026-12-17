// Theme runtime: Lumen light/dark/auto + accent packs (ported from trading-hub's lib/theme).
// Saved in localStorage and applied before paint by public/theme-init.js.
import { useCallback, useEffect, useState } from 'react';

export type Mode = 'light' | 'dark' | 'auto';
export type Accent =
  | 'violet' | 'blue' | 'sky' | 'teal' | 'green' | 'lime'
  | 'amber' | 'orange' | 'red' | 'rose' | 'pink' | 'graphite';

/** Swatch colours for the picker. The real values live in lumen.css `[data-accent=…]`. */
export const ACCENTS: Record<Accent, string> = {
  violet: '#6d5efc',
  blue: '#2563eb',
  sky: '#0284c7',
  teal: '#0d9488',
  green: '#16a34a',
  lime: '#65a30d',
  amber: '#d97706',
  orange: '#ea580c',
  red: '#dc2626',
  rose: '#e11d48',
  pink: '#db2777',
  graphite: '#334155',
};
export const DEFAULT_MODE: Mode = 'dark';
export const DEFAULT_ACCENT: Accent = 'amber';

const KEY_MODE = 'eb-theme';
const KEY_ACCENT = 'eb-accent';

const read = (k: string) => {
  try {
    return localStorage.getItem(k);
  } catch {
    return null;
  }
};
const write = (k: string, v: string) => {
  try {
    localStorage.setItem(k, v);
  } catch {
    /* private window */
  }
};

function applyMode(m: Mode) {
  const dark = m === 'dark' || (m === 'auto' && matchMedia('(prefers-color-scheme: dark)').matches);
  document.documentElement.classList.toggle('dark', dark);
}

export function useThemeState() {
  const [mode, setModeState] = useState<Mode>(() => (read(KEY_MODE) as Mode | null) ?? DEFAULT_MODE);
  const [accent, setAccentState] = useState<Accent>(() => {
    const a = read(KEY_ACCENT) as Accent | null;
    return a && a in ACCENTS ? a : DEFAULT_ACCENT;
  });

  useEffect(() => {
    applyMode(mode);
    if (mode !== 'auto') return;
    const mq = matchMedia('(prefers-color-scheme: dark)');
    const on = () => applyMode('auto');
    mq.addEventListener('change', on);
    return () => mq.removeEventListener('change', on);
  }, [mode]);

  useEffect(() => {
    document.documentElement.setAttribute('data-accent', accent);
    document.querySelector('meta[name="theme-color"]')?.setAttribute('content', ACCENTS[accent]);
  }, [accent]);

  const setMode = useCallback((m: Mode) => {
    write(KEY_MODE, m);
    setModeState(m);
  }, []);
  const setAccent = useCallback((a: Accent) => {
    write(KEY_ACCENT, a);
    setAccentState(a);
  }, []);
  return { mode, accent, setMode, setAccent };
}

export type ThemeState = ReturnType<typeof useThemeState>;
