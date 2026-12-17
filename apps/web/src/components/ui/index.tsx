// React wrappers around Lumen's component classes (styles/lumen.css). Colors come only from tokens
// (brand, canvas, surface, surface-2, ink, muted, line) and the tone-* helpers in overrides.css.
import { CircleAlert, CircleCheck, Info, TriangleAlert } from 'lucide-react';
import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactNode, Ref, SelectHTMLAttributes } from 'react';

export function cx(...parts: (string | false | null | undefined)[]) {
  return parts.filter(Boolean).join(' ');
}

// ------------------------------------------------------------------ buttons
type Variant = 'primary' | 'gradient' | 'soft' | 'secondary' | 'outline' | 'ghost' | 'danger';
const VARIANT: Record<Variant, string> = {
  primary: 'btn-primary',
  gradient: 'btn-gradient',
  soft: 'btn-soft',
  secondary: 'btn-neutral',
  outline: 'btn-outline',
  ghost: 'btn-ghost',
  danger: 'tone-danger hover:brightness-110',
};
type Size = 'xs' | 'sm' | 'md' | 'lg';
const SIZE: Record<Size, string> = { xs: 'btn-xs', sm: 'btn-sm', md: '', lg: 'btn-lg' };

export function Button({
  variant = 'secondary',
  size = 'md',
  busy,
  block,
  className,
  children,
  ...rest
}: ButtonHTMLAttributes<HTMLButtonElement> & { variant?: Variant; size?: Size; busy?: boolean; block?: boolean }) {
  return (
    <button type="button" {...rest} disabled={rest.disabled || busy} className={cx('btn', VARIANT[variant], SIZE[size], block && 'btn-block', className)}>
      {busy && <span className="size-4 animate-spin rounded-full border-2 border-current border-t-transparent" aria-hidden />}
      {children}
    </button>
  );
}

// ------------------------------------------------------------------ forms
/** React 19: `ref` is a plain prop, spread onto the input. */
export function Input(props: InputHTMLAttributes<HTMLInputElement> & { ref?: Ref<HTMLInputElement> }) {
  return <input {...props} className={cx('input', props.className)} />;
}

export function Select(props: SelectHTMLAttributes<HTMLSelectElement>) {
  return <select {...props} className={cx('select', props.className)} />;
}

export function Field({ label, hint, error, children, htmlFor }: { label: string; hint?: ReactNode; error?: string | undefined; children: ReactNode; htmlFor?: string }) {
  return (
    <div className={cx('field', error && 'field-error')}>
      <label htmlFor={htmlFor} className="label">
        {label}
      </label>
      {children}
      {error ? <p className="field-hint">{error}</p> : hint ? <p className="field-hint">{hint}</p> : null}
    </div>
  );
}

export function Switch({ label, ...rest }: InputHTMLAttributes<HTMLInputElement> & { label: string }) {
  return <input type="checkbox" role="switch" aria-label={label} {...rest} className={cx('switch switch-brand', rest.className)} />;
}

// ------------------------------------------------------------------ layout
export function Card({
  title,
  subtitle,
  actions,
  children,
  className,
  flush,
}: {
  title?: ReactNode;
  subtitle?: ReactNode;
  actions?: ReactNode;
  children: ReactNode;
  className?: string;
  /** no body padding (lists, tables) */
  flush?: boolean;
}) {
  return (
    <section className={cx('card', className)}>
      {(title || actions) && (
        <header className="flex flex-wrap items-start justify-between gap-3 px-5 pt-5">
          <div className="min-w-0">
            {title && <h2 className="text-[15.5px] font-extrabold">{title}</h2>}
            {subtitle && <p className="section-sub mt-0.5">{subtitle}</p>}
          </div>
          {actions && <div className="flex shrink-0 flex-wrap items-center gap-2">{actions}</div>}
        </header>
      )}
      <div className={flush ? (title || actions ? 'pt-3' : '') : 'card-body'}>{children}</div>
    </section>
  );
}

/** Description + actions under the page title (the title itself lives in the header / top bar). */
export function PageHeader({ description, actions }: { description?: ReactNode; actions?: ReactNode }) {
  if (!description && !actions) return null;
  return (
    <div className="section flex flex-wrap items-end justify-between gap-3 pb-1 lg:pt-1">
      {description && <p className="max-w-2xl text-[13.5px] text-muted">{description}</p>}
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** Page body: Lumen's section gutter, plus a responsive grid on larger screens. */
export function Section({ children, className }: { children: ReactNode; className?: string }) {
  return <section className={cx('section', className)}>{children}</section>;
}

// ------------------------------------------------------------------ data display
export type Tone = 'neutral' | 'ok' | 'warn' | 'danger' | 'info' | 'brand';

export function Badge({ tone = 'neutral', children, dot }: { tone?: Tone; children: ReactNode; dot?: boolean }) {
  return <span className={cx(dot ? 'status-pill' : 'tag', `tone-${tone}`)}>{children}</span>;
}

export function Stat({ label, value, sub, tone, icon }: { label: string; value: ReactNode; sub?: ReactNode; tone?: Tone; icon?: ReactNode }) {
  return (
    <div className="card card-body flex items-start gap-3.5">
      {icon && <span className={cx('icon-box', tone && tone !== 'neutral' ? `tone-${tone}` : '')}>{icon}</span>}
      <div className="min-w-0">
        <p className="eyebrow">{label}</p>
        <p className="num mt-1 truncate text-[22px] font-extrabold leading-tight">{value}</p>
        {sub && <p className="mt-0.5 text-[12px] text-muted">{sub}</p>}
      </div>
    </div>
  );
}

const ALERT: Record<Tone, { cls: string; icon: ReactNode }> = {
  info: { cls: 'alert-info', icon: <Info /> },
  neutral: { cls: 'alert-info', icon: <Info /> },
  brand: { cls: 'tone-brand', icon: <Info /> },
  ok: { cls: 'alert-success', icon: <CircleCheck /> },
  warn: { cls: 'alert-warning', icon: <TriangleAlert /> },
  danger: { cls: 'alert-danger', icon: <CircleAlert /> },
};

export function Notice({ tone = 'info', children }: { tone?: Tone; children: ReactNode }) {
  const a = ALERT[tone];
  return (
    <div className={cx('alert', a.cls)} role={tone === 'danger' ? 'alert' : undefined}>
      {a.icon}
      <div className="min-w-0 flex-1">{children}</div>
    </div>
  );
}

export function Spinner({ label = 'Loading' }: { label?: string }) {
  return (
    <div className="flex items-center justify-center gap-3 p-8 text-[13px] text-muted" role="status">
      <span className="spinner size-6" aria-hidden /> {label}…
    </div>
  );
}

export function EmptyState({ icon, title, children }: { icon?: ReactNode; title: string; children?: ReactNode }) {
  return (
    <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
      {icon && <span className="icon-box icon-box-lg mb-1">{icon}</span>}
      <p className="text-[15px] font-extrabold">{title}</p>
      {children && <div className="max-w-md text-[13.5px] text-muted">{children}</div>}
    </div>
  );
}

/** Lumen pill tabs; scroll sideways on phones. */
export function Tabs<T extends string>({ tabs, value, onChange }: { tabs: { key: T; label: string }[]; value: T; onChange: (t: T) => void }) {
  return (
    <div role="tablist" className="tabs-pills no-scrollbar px-4 pb-1 pt-1">
      {tabs.map((t) => (
        <button key={t.key} type="button" role="tab" aria-selected={value === t.key} className={cx(value === t.key && 'is-active')} onClick={() => onChange(t.key)}>
          {t.label}
        </button>
      ))}
    </div>
  );
}

export function when(iso: string | null | undefined): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleString(undefined, { year: 'numeric', month: 'short', day: '2-digit', hour: '2-digit', minute: '2-digit' });
}

export function initials(name: string | undefined): string {
  return (name ?? '?')
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((w) => w[0]!.toUpperCase())
    .join('');
}
