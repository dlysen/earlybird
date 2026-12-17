// Token detail (spec §7.10 page 3). Phase 2 shows the launch event; the sim breakdown, bytecode flags,
// holders, deployer history and the detected → verdict → sent → included timeline join in Phases 4–5.
import { useQuery } from '@tanstack/react-query';
import { ArrowLeft, ExternalLink } from 'lucide-react';
import type { ReactNode } from 'react';
import { Link, useParams } from 'react-router';
import { useHealth } from '../components/Shell';
import { Badge, Card, Notice, Section, Spinner } from '../components/ui';
import { api, type Launch } from '../lib/api';
import { LP_LABEL, LP_TONE, SAFETY_BADGE, fmtUsdCompact, fmtUsdPrice, pctChange, quoteUsd, safetyOf, unlockLabel } from '../lib/safety';
import { SOURCE_LABEL, SOURCE_TONE, bscscan, fmtAmount, isPoolId, liquidityBnb, noteTone, ownershipBadge, quoteAmount, quoteSymbol } from '../lib/format';

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-[120px_1fr] gap-3 border-b border-line/70 py-2.5 last:border-b-0 lg:grid-cols-[160px_1fr]">
      <dt className="text-[12.5px] font-semibold text-muted">{label}</dt>
      <dd className="min-w-0 break-all text-[13.5px]">{children}</dd>
    </div>
  );
}

function Addr({ a, href }: { a: string; href?: string }) {
  return (
    <span className="font-mono text-[12.5px]">
      {a}
      {href && (
        <a href={href} target="_blank" rel="noreferrer" className="ml-1.5 inline-flex align-middle text-muted hover:text-ink" aria-label="Open on BscScan">
          <ExternalLink className="size-3.5" />
        </a>
      )}
    </span>
  );
}

function OwnerRow({ l }: { l: Launch }) {
  const b = ownershipBadge(l.ownership, l.detectedAt);
  const o = l.ownership;
  return (
    <span className="flex flex-wrap items-center gap-2">
      <span title={b.title}>
        <Badge tone={b.tone}>{b.label}</Badge>
      </span>
      {o?.status === 'owned' && o.owner && <Addr a={o.owner} href={bscscan.address(o.owner)} />}
      {o && <span className="text-[12px] text-muted">checked {new Date(o.checkedAt).toLocaleTimeString()}{o.renouncedAt ? ` · renounced seen ${new Date(o.renouncedAt).toLocaleTimeString()}` : ''}</span>}
    </span>
  );
}

const MINT_TEXT = { yes: 'Dev can mint (simulated)', function: 'Has a mint function', no: 'No mint', unknown: 'Not checked' } as const;

function Pct({ v }: { v: number | null }) {
  if (v === null) return null;
  return <span className={v >= 0 ? 'text-emerald-600 dark:text-emerald-400' : 'text-rose-600 dark:text-rose-400'}> {v >= 0 ? '+' : ''}{v.toFixed(1)}%</span>;
}

function SafetyCard({ l, bnbUsd }: { l: Launch; bnbUsd: number | undefined }) {
  const s = safetyOf(l);
  const b = SAFETY_BADGE[s.verdict];
  const c = l.checks;
  const sym = quoteSymbol(l.quote);
  const u = quoteUsd(sym, bnbUsd);
  const usd = (v: number | null) => (u === undefined || v === null ? '–' : fmtUsdPrice(v * u));
  const bps = (v: number | null) => (v === null ? '–' : `${(v / 100).toFixed(1)}%`);
  return (
    <Card title="Safety" subtitle={c ? `check ${c.n} · ${new Date(c.checkedAt).toLocaleTimeString()}` : 'waiting for the first check'}>
      <div className="mb-3 flex flex-wrap items-center gap-2">
        <Badge tone={b.tone}>{b.label}</Badge>
        {s.reasons.map((r) => (
          <span key={r} className="text-[12.5px] text-rose-600 dark:text-rose-400">✗ {r}</span>
        ))}
        {s.good.map((g) => (
          <span key={g} className="text-[12.5px] text-emerald-600 dark:text-emerald-400">✓ {g}</span>
        ))}
      </div>
      {c && (
        <dl>
          <Row label="Mint">
            {MINT_TEXT[c.mint]}
            {c.mintBy && <span className="text-muted"> · by </span>}
            {c.mintBy && <Addr a={c.mintBy} href={bscscan.address(c.mintBy)} />}
          </Row>
          <Row label="Upgradeable">{c.upgradeable === null ? '–' : c.upgradeable ? 'Yes (proxy)' : 'No'}</Row>
          <Row label="LP">
            <span className="flex flex-wrap items-center gap-2">
              <Badge tone={LP_TONE[c.lp]}>{LP_LABEL[c.lp]}</Badge>
              <span className="text-[12.5px] text-muted">burned {bps(c.lpBurnedBps)} · locked {bps(c.lpLockedBps)} · dev {bps(c.lpDevBps)}</span>
            </span>
          </Row>
          {c.lpLocker && (
            <Row label="Locker">
              <Addr a={c.lpLocker} href={bscscan.address(c.lpLocker)} /> <span className="text-muted">· {unlockLabel(c.lpUnlockAt)}</span>
            </Row>
          )}
          <Row label="Price now">
            <span className="num">
              {usd(c.priceNow)}
              <Pct v={pctChange(c.priceNow, c.priceLaunch)} />
            </span>
          </Row>
          <Row label="Launch / peak">
            <span className="num">
              {usd(c.priceLaunch)} / {usd(c.priceMax)}
              <Pct v={pctChange(c.priceMax, c.priceLaunch)} />
            </span>
          </Row>
          <Row label="Market cap">{u === undefined || c.mcapNow === null ? '–' : fmtUsdCompact(c.mcapNow * u)}</Row>
          <Row label="Liquidity">
            <span className="num">
              {c.liqNow === null ? '–' : `${fmtAmount(c.liqNow, 3)} ${sym}`}
              <span className="text-muted"> · peak {c.liqMax === null ? '–' : `${fmtAmount(c.liqMax, 3)} ${sym}`}</span>
              {c.liqNow !== null && <Pct v={pctChange(c.liqNow, c.liqMax)} />}
            </span>
          </Row>
        </dl>
      )}
    </Card>
  );
}

export function LaunchDetail() {
  const { id = '' } = useParams();
  const q = useQuery({ queryKey: ['launch', id], queryFn: () => api.launch(id) });
  const bnbUsd = useHealth().data?.engine?.bnbUsd;

  if (q.isPending) return <Spinner label="Loading launch" />;
  if (q.isError)
    return (
      <Section className="pt-4">
        <Notice tone="danger">{q.error.message === '404' || q.error.message.includes('not found') ? 'No launch with this id.' : `Could not load: ${q.error.message}`}</Notice>
      </Section>
    );

  const l = q.data.launch;
  const amt = quoteAmount(l.liquidityQuote);
  const bnb = liquidityBnb(l, bnbUsd);

  return (
    <>
      <Section className="flex flex-wrap items-center gap-2 pt-4">
        <Link to="/" className="btn btn-ghost btn-sm">
          <ArrowLeft /> Feed
        </Link>
        <Badge tone={SOURCE_TONE[l.source]}>{SOURCE_LABEL[l.source]}</Badge>
        {l.checks?.symbol && <span className="text-[15px] font-semibold">{l.checks.symbol}</span>}
        {l.checks?.name && <span className="truncate text-[13px] text-muted">{l.checks.name}</span>}
      </Section>

      <Section className="grid gap-4 pt-3 pb-8 lg:grid-cols-[1.4fr_1fr]">
        <Card title="Launch event">
          <dl>
            <Row label="Token">
              <Addr a={l.token} href={bscscan.token(l.token)} />
            </Row>
            <Row label="Name">{l.checks?.name ?? <span className="text-muted">{l.checks ? 'not readable' : 'waiting for the first check'}</span>}</Row>
            <Row label="Symbol">{l.checks?.symbol ?? <span className="text-muted">–</span>}</Row>
            <Row label="Decimals">{l.checks?.decimals ?? <span className="text-muted">–</span>}</Row>
            {l.notes.length > 0 && (
              <Row label="Notes">
                <span className="flex flex-wrap gap-1">
                  {l.notes.map((n) => (
                    <Badge key={n} tone={noteTone(n)}>
                      {n}
                    </Badge>
                  ))}
                </span>
              </Row>
            )}
            <Row label="Quote">
              {quoteSymbol(l.quote)} <span className="text-muted">·</span> <Addr a={l.quote} />
            </Row>
            <Row label={isPoolId(l.pool) ? 'Pool id' : 'Pool'}>
              <Addr a={l.pool} href={isPoolId(l.pool) ? undefined : bscscan.address(l.pool)} />
            </Row>
            {l.hooks && (
              <Row label="Hooks">
                <Addr a={l.hooks} href={bscscan.address(l.hooks)} />
              </Row>
            )}
            <Row label="Liquidity">
              {amt === undefined ? (
                '–'
              ) : (
                <span className="num">
                  {fmtAmount(amt, 4)} {quoteSymbol(l.quote)}
                  {bnb !== undefined && quoteSymbol(l.quote) === 'USDT' && <span className="text-muted"> ≈ {fmtAmount(bnb)} BNB</span>}
                </span>
              )}
            </Row>
            <Row label="Owner">
              <OwnerRow l={l} />
            </Row>
            {l.deployer && (
              <Row label="Creator">
                <Addr a={l.deployer} href={bscscan.address(l.deployer)} />
              </Row>
            )}
            {l.lpAdder && l.lpAdder !== l.deployer && (
              <Row label="LP adder">
                <Addr a={l.lpAdder} href={bscscan.address(l.lpAdder)} />
              </Row>
            )}
            {l.funder && (
              <Row label="Funder">
                <Addr a={l.funder} href={bscscan.address(l.funder)} />
              </Row>
            )}
            {l.launcher && (
              <Row label="Launcher">
                <Addr a={l.launcher} href={bscscan.address(l.launcher)} />
              </Row>
            )}
            <Row label="Block">{l.block ? <a className="num text-brand hover:underline" href={bscscan.block(l.block)} target="_blank" rel="noreferrer">{l.block}</a> : '–'}</Row>
            <Row label="Tx">{l.txHash ? <Addr a={l.txHash} href={bscscan.tx(l.txHash)} /> : '–'}</Row>
            <Row label="Detected">{new Date(l.detectedAt).toLocaleString()}</Row>
            <Row label="Event id">
              <span className="font-mono text-[12px] text-muted">{l.id}</span>
            </Row>
          </dl>
        </Card>

        <div className="space-y-4">
          <SafetyCard l={l} bnbUsd={bnbUsd} />
          <Card title="Timeline" subtitle="Phase 5">
            <p className="text-[13.5px] text-muted">Detected → verdict → sent → included, with the milliseconds between each stage.</p>
          </Card>
          <Card title="Raw event" flush>
            <pre className="max-h-80 overflow-auto px-5 pb-5 font-mono text-[11.5px] leading-relaxed text-muted">{JSON.stringify(q.data.raw, null, 2)}</pre>
          </Card>
        </div>
      </Section>
    </>
  );
}
