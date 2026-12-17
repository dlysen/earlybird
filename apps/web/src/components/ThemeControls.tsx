import { Check, Monitor, Moon, Sun } from 'lucide-react';
import { ACCENTS, type Accent, type Mode } from '../lib/theme';
import { cx } from './ui';
import { useUi } from './Ui';

/** Colour pack swatches (Lumen accent packs). */
export function AccentPicker({ size = 'size-8' }: { size?: string }) {
  const { theme } = useUi();
  return (
    <div className="flex flex-wrap gap-2.5" role="radiogroup" aria-label="Colour">
      {(Object.entries(ACCENTS) as [Accent, string][]).map(([name, hex]) => (
        <button
          key={name}
          type="button"
          role="radio"
          aria-label={`${name} colour`}
          aria-checked={theme.accent === name}
          title={name}
          onClick={() => theme.save({ accent: name })}
          className={cx('grid place-items-center rounded-full ring-offset-2 ring-offset-surface transition active:scale-90', size, theme.accent === name && 'ring-2 ring-ink')}
          style={{ background: hex }}
        >
          {theme.accent === name && <Check className="size-4 text-white" />}
        </button>
      ))}
    </div>
  );
}

const MODES: { key: Mode; label: string; icon: typeof Sun }[] = [
  { key: 'light', label: 'Light', icon: Sun },
  { key: 'dark', label: 'Dark', icon: Moon },
  { key: 'auto', label: 'Auto', icon: Monitor },
];

/** Light / Dark / Auto, Lumen segmented style. */
export function ModeSwitch() {
  const { theme } = useUi();
  return (
    <div className="segmented" role="radiogroup" aria-label="Appearance">
      {MODES.map(({ key, label, icon: Icon }) => (
        <button
          key={key}
          type="button"
          role="radio"
          aria-checked={theme.mode === key}
          onClick={() => theme.save({ mode: key })}
          className={cx('flex items-center justify-center gap-1.5', theme.mode === key && 'is-active rounded-xl bg-surface shadow-soft')}
        >
          <Icon className="size-4" />
          {label}
        </button>
      ))}
    </div>
  );
}

/** Header button: flips light/dark (Auto users get the opposite of what they see now). */
export function ThemeToggleButton({ className = 'head-btn' }: { className?: string }) {
  const { theme } = useUi();
  return (
    <button
      type="button"
      className={className}
      aria-label="Toggle dark mode"
      onClick={() => theme.save({ mode: document.documentElement.classList.contains('dark') ? 'light' : 'dark' })}
    >
      <Moon className="size-5 dark:hidden" />
      <Sun className="hidden size-5 dark:block" />
    </button>
  );
}
