// Builders & latency (spec §7.10 page 5, Phase 7): per-builder inclusion and latency from the hourly
// builder_stats rows, the live counters since the engine started, and every LIVE sell attempt with its
// tx and revert reason (why a LIVE sell failed where the paper twin sold).
import { useQuery } from '@tanstack/react-query';
import { ExternalLink, Radar } from 'lucide-react';
import { useState } from 'react';
import { Link } from 'react-router';
import { useHealth } from '../components/Shell';
import { Badge, Card, EmptyState, Notice, Section, Spinner, Stat, Tabs, type Tone } from '../components/ui';
import { api, type LiveSell } from '../lib/api';
import { bscscan, clockTime } from '../lib/format';

const RANGES = [
  { key: '24', label: '24 h' },
  { key: '168', label: '7 days' },
  { key: '720', label: '30 days' },
] as const;

/**
 * Custom-error selectors seen in LIVE sell reverts → names (LHExecutor's own errors, plus errors raised by
 * tokens). Raw revert data is one unbroken hex string, so it is decoded where known and always wrapped.
 */
const REVERTS: Record<string, { name: string; args: ('address' | 'uint')[]; hint?: string }> = {
  // LHSwap._transfer: the token's transfer from our executor to the pool reverted or returned false
  '0x39f1c8d9': { name: 'TransferFailed', args: ['address'], hint: 'the token blocked our executor sending it to the pool' },
  '0xb958f4d0': { name: 'MinOut', args: ['uint'], hint: 'got less than the minimum (price moved or tax rose)' },
  '0xdc760c2a': { name: 'Honeypot', args: ['uint', 'uint'] },
  '0x4589e58a': { name: 'WrongRoute', args: [] },
  '0x3d693ada': { name: 'NotAllowed', args: [] },
  '0x203d82d8': { name: 'Expired', args: [] },
  '0x36405305': { name: 'BadAsset', args: [] },
};

/** "…0x39f1c8d9000…<token>" → "TransferFailed(token): the token refused …"; anything else unchanged. */
export function readableRevert(text: string, token: string): string {
  return text.replace(/0x([0-9a-f]{8})((?:[0-9a-f]{64})*)/gi, (whole, sel: string, data: string) => {
    const r = REVERTS[`0x${sel.toLowerCase()}`];
    if (!r || data.length !== r.args.length * 64) return whole;
    const args = r.args.map((t, i) => {
      const w = data.slice(i * 64, i * 64 + 64);
      if (t === 'uint') return BigInt(`0x${w}`).toString();
      const a = `0x${w.slice(24)}`.toLowerCase();
      return a === token.toLowerCase() ? 'token' : `${a.slice(0, 8)}…${a.slice(-4)}`;
    });
    return `${r.name}(${args.join(', ')})${r.hint ? `: ${r.hint}` : ''}`;
  });
}

const STATUS_TONE: Record<string, Tone> = { filled: 'ok', reverted: 'danger', dropped: 'warn', refused: 'warn', 'send-failed': 'warn' };
const ms = (v: number | null | undefined) => (v === null || v === undefined ? '–' : `${v} ms`);
const fmtBnb = (v: number | null) => (v === null ? '–' : v.toFixed(6));

export function Builders() {
  const [range, setRange] = useState<(typeof RANGES)[number]['key']>('168');
  const live = useHealth().data?.engine?.live;
  const report = useQuery({ queryKey: ['builders', range], queryFn: () => api.builders(Number(range)), refetchInterval: 60_000 });
  const sells = useQuery({ queryKey: ['live-sells'], queryFn: () => api.liveSells(60), refetchInterval: 30_000 });
  const now = Object.entries(live?.builders ?? {});

  return (
    <>
      <Section className="pt-4">
        <Notice tone="info">
          LIVE transactions go privately to every builder at once; the first to accept wins. Included = the tx landed on-chain and this builder had accepted it. Latency is the builder's answer time to our send.
        </Notice>
      </Section>

      <Section className="pt-4">
        <div className="mb-2 flex items-center justify-between gap-3">
          <h2 className="text-[13px] font-semibold uppercase tracking-wide text-muted">Per builder</h2>
          <Tabs tabs={RANGES.map((r) => ({ key: r.key, label: r.label }))} value={range} onChange={setRange} />
        </div>
        {report.isPending ? (
          <Spinner label="Loading builder stats" />
        ) : report.isError ? (
          <Notice tone="danger">Could not load builder stats: {report.error.message}</Notice>
        ) : report.data.builders.length === 0 ? (
          <Card>
            <EmptyState icon={<Radar />} title="No LIVE sends in this window">
              Builder stats are saved every minute while the engine sends LIVE transactions.
            </EmptyState>
          </Card>
        ) : (
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {report.data.builders.map((b) => (
              <Stat
                key={b.builder}
                label={b.builder}
                icon={<Radar />}
                value={b.includedPct === null ? '–' : `${b.includedPct}% included`}
                sub={`${b.included} of ${b.sent} sent · p50 ${ms(b.p50Ms)} · p95 ${ms(b.p95Ms)}${b.worstHourP95Ms !== null ? ` · worst hour p95 ${b.worstHourP95Ms} ms` : ''}`}
                tone={b.includedPct === null ? 'neutral' : b.includedPct >= 80 ? 'ok' : b.includedPct >= 50 ? 'warn' : 'danger'}
              />
            ))}
          </div>
        )}
      </Section>

      {now.length > 0 && (
        <Section className="pt-4">
          <Card title="Since the engine started" subtitle="Live counters (reset on restart); the cards above come from the saved hourly windows.">
            <table className="th-table">
              <thead>
                <tr>
                  <th>Builder</th>
                  <th className="text-right">Sent</th>
                  <th className="text-right">Accepted</th>
                  <th className="text-right">First</th>
                  <th className="text-right">p50 / p95</th>
                </tr>
              </thead>
              <tbody>
                {now.map(([name, b]) => (
                  <tr key={name} title={b.lastError ?? undefined}>
                    <td>{name}</td>
                    <td className="num text-right">{b.sent}</td>
                    <td className="num text-right">{b.acceptPct}%</td>
                    <td className="num text-right">{b.firstPct}%</td>
                    <td className="num text-right">
                      {b.p50 ?? '–'} / {b.p95 ?? '–'} ms
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </Card>
        </Section>
      )}

      <Section className="pt-6">
        <h2 className="mb-2 text-[13px] font-semibold uppercase tracking-wide text-muted">LIVE sell attempts</h2>
        {sells.isPending ? (
          <Spinner label="Loading sells" />
        ) : sells.isError ? (
          <Notice tone="danger">Could not load sells: {sells.error.message}</Notice>
        ) : sells.data.sells.length === 0 ? (
          <p className="text-[13px] text-muted">None recorded yet. Every LIVE sell attempt (filled, reverted, dropped) appears here with its tx and revert reason.</p>
        ) : (
          <Card flush>
            <div className="overflow-x-auto">
              <table className="th-table">
                <thead>
                  <tr>
                    <th>Time</th>
                    <th>Token</th>
                    <th>Exit</th>
                    <th>Result</th>
                    <th className="text-right">Expected / min / got BNB</th>
                    <th>Why</th>
                    <th>Tx</th>
                  </tr>
                </thead>
                <tbody>
                  {sells.data.sells.map((s) => (
                    <SellRow key={s.id} s={s} />
                  ))}
                </tbody>
              </table>
            </div>
          </Card>
        )}
      </Section>
    </>
  );
}

function SellRow({ s }: { s: LiveSell }) {
  return (
    <tr>
      <td className="num whitespace-nowrap">{s.at ? clockTime(s.at) : '–'}</td>
      <td>{s.positionId ? <Link to={`/position/${s.positionId}`} className="hover:underline">{s.symbol ?? s.token.slice(0, 8)}</Link> : (s.symbol ?? s.token.slice(0, 8))}</td>
      <td className="whitespace-nowrap">
        {s.emergency ? 'emergency' : (s.reason ?? '–')}
        {s.attempt && s.attempt > 1 ? ` · try ${s.attempt}` : ''}
      </td>
      <td>
        <Badge dot tone={STATUS_TONE[s.status] ?? 'neutral'}>
          {s.status}
        </Badge>
      </td>
      <td className="num whitespace-nowrap text-right">
        {fmtBnb(s.expectedBnb)} / {s.emergency ? 'any' : fmtBnb(s.minOutBnb)} / {fmtBnb(s.gotBnb)}
      </td>
      <td className="min-w-[220px] max-w-[340px] text-[12px] text-muted" title={s.error ?? undefined}>
        {/* raw revert data is one long unbroken hex word: wrap it, cap at two lines (full text on hover) */}
        <div className="line-clamp-2 break-all">
          {s.error
            ? readableRevert(s.error.replace(/^revert: reverted on-chain \(gas spent\):?\s*/, ''), s.token) || 'reverted (reason not read)'
            : s.inclusionMs !== null
              ? `landed in ${s.inclusionMs} ms via ${s.builder ?? '?'}`
              : ''}
        </div>
      </td>
      <td>
        {s.txHash ? (
          <a href={bscscan.tx(s.txHash)} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-mono text-[11.5px] hover:underline">
            {s.txHash.slice(0, 10)}… <ExternalLink className="size-3" aria-hidden />
          </a>
        ) : (
          '–'
        )}
      </td>
    </tr>
  );
}
