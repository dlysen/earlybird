// Shell-level UI state shared with pages: theme, bottom sheets and toasts (Lumen's app.js behaviours in React).
import { createContext, useContext, type ReactNode } from 'react';
import type { LiveState } from '../lib/live';
import type { ThemeState } from '../lib/theme';

export interface UiState {
  theme: ThemeState & { save: (patch: { mode?: ThemeState['mode']; accent?: ThemeState['accent'] }) => void };
  sheet: string | null;
  openSheet: (id: string | null) => void;
  toast: (message: string, tone?: 'dark' | 'success' | 'danger') => void;
  live: { state: LiveState; liveCount: number };
}

export const UiContext = createContext<UiState | null>(null);

export function useUi(): UiState {
  const v = useContext(UiContext);
  if (!v) throw new Error('useUi outside the shell');
  return v;
}

/** Lumen bottom sheet. Opened with openSheet(id); the backdrop and Escape close it. */
export function Sheet({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  const { sheet } = useUi();
  const open = sheet === id;
  return (
    <div className={`sheet${open ? ' is-open' : ''}`} role="dialog" aria-modal="true" aria-label={label} aria-hidden={!open} inert={!open}>
      <div className="sheet-grip" />
      {children}
    </div>
  );
}
