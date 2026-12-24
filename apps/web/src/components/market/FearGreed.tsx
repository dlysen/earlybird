// Crypto Fear & Greed index (alternative.me, 0 = extreme fear, 100 = extreme greed) as a half-circle gauge.
import type { Sentiment } from '../../lib/api';

const band = (v: number) =>
  v < 25 ? { label: 'Extreme fear', cls: 'text-rose-600 dark:text-rose-400' }
  : v < 45 ? { label: 'Fear', cls: 'text-orange-600 dark:text-orange-400' }
  : v <= 55 ? { label: 'Neutral', cls: 'text-amber-600 dark:text-amber-300' }
  : v <= 75 ? { label: 'Greed', cls: 'text-lime-600 dark:text-lime-400' }
  : { label: 'Extreme greed', cls: 'text-emerald-600 dark:text-emerald-400' };

export function FearGreed({ s }: { s: Sentiment['fearGreed'] }) {
  const now = s?.now;
  if (!now) return <p className="text-[13px] text-muted">Fear & Greed unavailable right now.</p>;
  const v = Math.max(0, Math.min(100, now.value));
  const a = Math.PI * (1 - v / 100); // 180° (0) → 0° (100)
  const x = 60 + 46 * Math.cos(a);
  const y = 60 - 46 * Math.sin(a);
  const b = band(v);
  const week = s.history[7]?.value;
  return (
    <div className="flex items-center gap-4">
      <svg viewBox="0 0 120 68" className="h-[72px] w-[128px] shrink-0" role="img" aria-label={`Fear and Greed ${v}`}>
        <defs>
          <linearGradient id="fg" x1="0" x2="1">
            <stop offset="0" stopColor="#e11d48" />
            <stop offset="0.45" stopColor="#f59e0b" />
            <stop offset="1" stopColor="#10b981" />
          </linearGradient>
        </defs>
        <path d="M14 60 A46 46 0 0 1 106 60" fill="none" stroke="url(#fg)" strokeWidth="10" strokeLinecap="round" />
        <line x1="60" y1="60" x2={x} y2={y} stroke="currentColor" strokeWidth="3" strokeLinecap="round" className="text-ink" />
        <circle cx="60" cy="60" r="4" className="fill-current text-ink" />
      </svg>
      <div>
        <p className={`num text-[26px] font-extrabold leading-none ${b.cls}`}>{v}</p>
        <p className={`text-[13px] font-bold ${b.cls}`}>{b.label}</p>
        {week !== undefined && <p className="text-[12px] text-muted">a week ago: {week}</p>}
      </div>
    </div>
  );
}
