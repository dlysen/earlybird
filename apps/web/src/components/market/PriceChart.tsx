// Candlestick chart with EMA 20/50/200 overlays, plus RSI(14) and MACD(12,26,9) panels. Plain SVG (no chart
// library): one viewBox scaled to the card width. Hover shows the candle under the cursor.
import { ema, macd, rsi } from '@lh/chain';
import { useMemo, useState } from 'react';
import type { Candle } from '../../lib/api';

const W = 800;
const PRICE_H = 260;
const SUB_H = 70;
const GAP = 14;
const PAD_R = 58; // price labels on the right

const EMAS = [
  { n: 20, cls: 'text-sky-500' },
  { n: 50, cls: 'text-amber-500' },
  { n: 200, cls: 'text-fuchsia-500' },
] as const;

export function fmtPrice(v: number): string {
  if (!Number.isFinite(v)) return '–';
  if (v >= 1000) return v.toLocaleString('en-US', { maximumFractionDigits: 0 });
  if (v >= 1) return v.toLocaleString('en-US', { maximumFractionDigits: 2 });
  if (v >= 0.01) return v.toPrecision(4);
  return v.toPrecision(3);
}

function line(vals: (number | null)[], x: (i: number) => number, y: (v: number) => number): string {
  let d = '';
  vals.forEach((v, i) => {
    if (v == null) return;
    d += `${d === '' || vals[i - 1] == null ? 'M' : 'L'}${x(i).toFixed(1)} ${y(v).toFixed(1)}`;
  });
  return d;
}

export function PriceChart({ candles, interval }: { candles: Candle[]; interval: string }) {
  const [hover, setHover] = useState<number | null>(null);
  const shown = 120; // candles drawn; indicators use the full history for warm-up
  const data = useMemo(() => {
    const closes = candles.map((c) => c.c);
    const e = EMAS.map((m) => ema(closes, m.n));
    const r = rsi(closes, 14);
    const m = macd(closes);
    const from = Math.max(0, candles.length - shown);
    return {
      c: candles.slice(from),
      e: e.map((x) => x.slice(from)),
      r: r.slice(from),
      m: { line: m.line.slice(from), signal: m.signal.slice(from), hist: m.hist.slice(from) },
    };
  }, [candles]);

  const n = data.c.length;
  if (n < 2) return <p className="text-[13px] text-muted">Not enough price data.</p>;
  const plotW = W - PAD_R;
  const step = plotW / n;
  const x = (i: number) => i * step + step / 2;

  const vis = [...data.c.flatMap((c) => [c.h, c.l]), ...data.e.flatMap((s) => s.filter((v): v is number => v != null))];
  let lo = Math.min(...vis);
  let hi = Math.max(...vis);
  const pad = (hi - lo) * 0.06 || hi * 0.01;
  lo -= pad;
  hi += pad;
  const py = (v: number) => PRICE_H - ((v - lo) / (hi - lo)) * PRICE_H;

  const rsiTop = PRICE_H + GAP;
  const ry = (v: number) => rsiTop + SUB_H - (v / 100) * SUB_H;
  const macdTop = rsiTop + SUB_H + GAP;
  const mv = [...data.m.line, ...data.m.signal, ...data.m.hist].filter((v): v is number => v != null);
  const mAbs = Math.max(...mv.map(Math.abs), 1e-12);
  const my = (v: number) => macdTop + SUB_H / 2 - (v / mAbs) * (SUB_H / 2);
  const H = macdTop + SUB_H;

  const ticks = Array.from({ length: 5 }, (_, i) => lo + ((hi - lo) * (i + 0.5)) / 5);
  const h = hover ?? n - 1;
  const hc = data.c[h]!;
  const lastRsi = data.r[n - 1];
  const lastHist = data.m.hist[n - 1];
  const prevHist = data.m.hist[n - 2];

  return (
    <div>
      <div className="mb-2 flex flex-wrap items-center gap-x-4 gap-y-1 text-[12px]">
        <span className="num text-muted">
          {new Date(hc.t).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: interval.endsWith('d') || interval.endsWith('w') ? undefined : '2-digit', minute: interval.endsWith('m') ? '2-digit' : undefined })}
        </span>
        <span className="num">O {fmtPrice(hc.o)}</span>
        <span className="num">H {fmtPrice(hc.h)}</span>
        <span className="num">L {fmtPrice(hc.l)}</span>
        <span className={`num font-bold ${hc.c >= hc.o ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}`}>C {fmtPrice(hc.c)}</span>
        {EMAS.map((m, k) => (
          <span key={m.n} className={`num ${m.cls}`}>
            EMA{m.n} {data.e[k]![h] != null ? fmtPrice(data.e[k]![h]!) : '–'}
          </span>
        ))}
      </div>
      <svg
        viewBox={`0 0 ${W} ${H}`}
        className="h-auto w-full select-none"
        role="img"
        aria-label="Price chart with moving averages, RSI and MACD"
        onMouseLeave={() => setHover(null)}
        onMouseMove={(ev) => {
          const r = (ev.currentTarget as SVGSVGElement).getBoundingClientRect();
          const i = Math.floor((((ev.clientX - r.left) / r.width) * W) / step);
          setHover(i >= 0 && i < n ? i : null);
        }}
      >
        {/* price grid */}
        {ticks.map((t) => (
          <g key={t}>
            <line x1={0} x2={plotW} y1={py(t)} y2={py(t)} className="stroke-current text-line" strokeWidth={0.6} />
            <text x={plotW + 6} y={py(t) + 4} className="fill-current text-muted" fontSize={11}>
              {fmtPrice(t)}
            </text>
          </g>
        ))}
        {/* candles */}
        {data.c.map((c, i) => {
          const up = c.c >= c.o;
          const cls = up ? 'text-emerald-500' : 'text-rose-500';
          const top = py(Math.max(c.o, c.c));
          const bh = Math.max(1, Math.abs(py(c.o) - py(c.c)));
          return (
            <g key={c.t} className={cls}>
              <line x1={x(i)} x2={x(i)} y1={py(c.h)} y2={py(c.l)} className="stroke-current" strokeWidth={1} />
              <rect x={x(i) - step * 0.35} y={top} width={step * 0.7} height={bh} className="fill-current" />
            </g>
          );
        })}
        {/* EMAs */}
        {EMAS.map((m, k) => (
          <path key={m.n} d={line(data.e[k]!, x, py)} className={`stroke-current ${m.cls}`} fill="none" strokeWidth={1.4} />
        ))}
        {/* last price */}
        <line x1={0} x2={plotW} y1={py(data.c[n - 1]!.c)} y2={py(data.c[n - 1]!.c)} className="stroke-current text-brand" strokeDasharray="3 3" strokeWidth={0.8} />

        {/* RSI */}
        <rect x={0} y={ry(70)} width={plotW} height={ry(30) - ry(70)} className="fill-current text-brand" opacity={0.07} />
        {[30, 50, 70].map((l) => (
          <g key={l}>
            <line x1={0} x2={plotW} y1={ry(l)} y2={ry(l)} className="stroke-current text-line" strokeWidth={0.6} strokeDasharray={l === 50 ? '2 3' : undefined} />
            <text x={plotW + 6} y={ry(l) + 4} className="fill-current text-muted" fontSize={10}>
              {l}
            </text>
          </g>
        ))}
        <path d={line(data.r, x, ry)} className="stroke-current text-violet-500" fill="none" strokeWidth={1.4} />
        <text x={4} y={rsiTop + 11} className="fill-current text-muted" fontSize={10}>
          RSI 14 {lastRsi != null ? lastRsi.toFixed(0) : ''}
        </text>

        {/* MACD */}
        <line x1={0} x2={plotW} y1={my(0)} y2={my(0)} className="stroke-current text-line" strokeWidth={0.6} />
        {data.m.hist.map((v, i) =>
          v == null ? null : (
            <rect
              key={i}
              x={x(i) - step * 0.35}
              y={Math.min(my(0), my(v))}
              width={step * 0.7}
              height={Math.max(0.5, Math.abs(my(v) - my(0)))}
              className={`fill-current ${v >= 0 ? 'text-emerald-500' : 'text-rose-500'}`}
              opacity={0.55}
            />
          ),
        )}
        <path d={line(data.m.line, x, my)} className="stroke-current text-sky-500" fill="none" strokeWidth={1.3} />
        <path d={line(data.m.signal, x, my)} className="stroke-current text-amber-500" fill="none" strokeWidth={1.3} />
        <text x={4} y={macdTop + 11} className="fill-current text-muted" fontSize={10}>
          MACD 12 26 9
        </text>

        {/* hover */}
        {hover != null && <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} className="stroke-current text-muted" strokeWidth={0.6} strokeDasharray="2 2" />}
      </svg>
      <div className="mt-2 flex flex-wrap gap-2 text-[12px]">
        {lastRsi != null && (
          <span className="tag tone-neutral">
            RSI {lastRsi.toFixed(0)}: {lastRsi >= 70 ? 'overbought' : lastRsi <= 30 ? 'oversold' : 'neutral'}
          </span>
        )}
        {lastHist != null && prevHist != null && (
          <span className={`tag ${lastHist >= 0 ? 'tone-ok' : 'tone-danger'}`}>
            MACD {lastHist >= 0 ? 'above' : 'below'} signal{(lastHist >= 0) !== (prevHist >= 0) ? ' · just crossed' : ''}
          </span>
        )}
      </div>
    </div>
  );
}
