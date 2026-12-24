import type { MarketRegime } from '../../lib/api';
import { Badge } from '../ui';

const TEXT: Record<MarketRegime, { label: string; tone: 'ok' | 'danger' | 'warn' }> = {
  uptrend: { label: 'Uptrend', tone: 'ok' },
  downtrend: { label: 'Downtrend', tone: 'danger' },
  range: { label: 'Range', tone: 'warn' },
};

/** Daily trend regime: price vs EMA50 vs EMA200 and the EMA50 slope (packages/shared/src/indicators.ts). */
export function RegimeBadge({ r }: { r: MarketRegime | null | undefined }) {
  if (!r) return <Badge>–</Badge>;
  const t = TEXT[r];
  return <Badge tone={t.tone}>{t.label}</Badge>;
}

export const REGIME_HELP =
  'Daily trend: Uptrend = price above the 50-day average, which is above the 200-day and rising. Downtrend = the mirror. Anything else = Range.';
