// Live channel: one WebSocket to the API's /ws, auto-reconnecting. New launches are pushed into
// the React Query cache so every list that shows launches updates without refetching.
import { useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import type { Checks, Health, Launch, Ownership, OwnershipFilter, Position } from './api';
import { matchesOwnership } from './format';

export type LiveState = 'connecting' | 'open' | 'closed';

type Msg =
  | { type: 'launch'; launch: Launch }
  | { type: 'ownership'; token: string; ownership: Ownership }
  | { type: 'check'; launchId: string; checks: Checks }
  | { type: 'position'; position: Position }
  | { type: 'scout'; scout: { token?: string; status?: string } }
  | { type: 'health'; health: Health };

type Page = { launches: Launch[] };
/** Query keys: ['launches', source|'all', ownershipFilter|'all', safetyFilter|'all'] and ['older', …same…, cursor]. */
const filterOf = (key: readonly unknown[]): OwnershipFilter | undefined => (key[2] === 'all' || key[2] === undefined ? undefined : (key[2] as OwnershipFilter));
const safetyFilterOf = (key: readonly unknown[]): string | undefined => (key[3] === 'all' || key[3] === undefined ? undefined : String(key[3]));

export function useLive(): { state: LiveState; liveCount: number } {
  const qc = useQueryClient();
  const [state, setState] = useState<LiveState>('connecting');
  const [liveCount, setLiveCount] = useState(0);

  useEffect(() => {
    let ws: WebSocket | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    let attempt = 0;
    let scoutRefetch: ReturnType<typeof setTimeout> | undefined;
    let stopped = false;

    const connect = () => {
      setState('connecting');
      const proto = location.protocol === 'https:' ? 'wss' : 'ws';
      ws = new WebSocket(`${proto}://${location.host}/ws`);
      ws.onopen = () => {
        attempt = 0;
        setState('open');
      };
      ws.onmessage = (ev) => {
        let msg: Msg;
        try {
          msg = JSON.parse(String(ev.data)) as Msg;
        } catch {
          return;
        }
        if (msg.type === 'health') qc.setQueryData(['health'], msg.health);
        if (msg.type === 'launch') {
          setLiveCount((n) => n + 1);
          // Prepend to every cached list whose source + ownership filters match (ownership is
          // still null here, so only unfiltered / 'pending' lists take it).
          for (const [key, old] of qc.getQueriesData<Page>({ queryKey: ['launches'] })) {
            const src = key[1];
            if (!old || old.launches.some((l) => l.id === msg.launch.id)) continue;
            if (src !== 'all' && src !== msg.launch.source) continue;
            if (!matchesOwnership(msg.launch.ownership, filterOf(key))) continue;
            const sf = safetyFilterOf(key);
            if (sf && sf !== 'pending') continue; // not checked yet: only unfiltered / pending lists
            qc.setQueryData<Page>(key, { launches: [msg.launch, ...old.launches].slice(0, 500) });
          }
          void qc.invalidateQueries({ queryKey: ['stats'] });
        }
        if (msg.type === 'ownership') {
          const patch = (l: Launch) => (l.token === msg.token ? { ...l, ownership: msg.ownership } : l);
          const hit = (p: Page | undefined) => !!p?.launches.some((l) => l.token === msg.token);
          for (const [key, old] of qc.getQueriesData<Page>({ queryKey: ['launches'] })) {
            if (!old) continue;
            const f = filterOf(key) ?? safetyFilterOf(key);
            if (f) {
              // filtered list: the token may now enter or leave it, so refetch
              void qc.invalidateQueries({ queryKey: key, exact: true });
            } else if (hit(old)) {
              qc.setQueryData<Page>(key, { launches: old.launches.map(patch) });
            }
          }
          qc.setQueriesData<{ pages: Page[] }>({ queryKey: ['older'] }, (old) =>
            old && old.pages.some(hit) ? { ...old, pages: old.pages.map((p) => ({ launches: p.launches.map(patch) })) } : old,
          );
          qc.setQueriesData<{ launch: Launch; raw: unknown }>({ queryKey: ['launch'] }, (old) =>
            old && old.launch.token === msg.token ? { ...old, launch: patch(old.launch) } : old,
          );
        }
        if (msg.type === 'position') {
          const pos = msg.position;
          // open list: patch in place, or refetch when a position opens/closes
          for (const [key, old] of qc.getQueriesData<{ positions: Position[] }>({ queryKey: ['positions'] })) {
            const status = key[1];
            if (!old || status === 'shadow') continue; // shadow lanes are not streamed
            const i = old.positions.findIndex((p) => p.id === pos.id);
            if (i >= 0 && (status === 'all' || status === pos.status)) {
              qc.setQueryData(key, { positions: old.positions.map((p) => (p.id === pos.id ? pos : p)) });
            } else {
              void qc.invalidateQueries({ queryKey: key, exact: true });
            }
          }
          qc.setQueriesData<{ position: Position; trades: unknown[] }>({ queryKey: ['position', pos.id] }, (old) => (old ? { ...old, position: pos } : old));
          if (pos.status !== 'open') {
            void qc.invalidateQueries({ queryKey: ['position', pos.id] });
            void qc.invalidateQueries({ queryKey: ['pnl'] });
          }
        }
        if (msg.type === 'scout') {
          // a check lands every few seconds across all tokens: refetch the open Scout views at most every 20 s
          if (!scoutRefetch) {
            scoutRefetch = setTimeout(() => {
              scoutRefetch = undefined;
              void qc.invalidateQueries({ queryKey: ['scout'] });
            }, 20_000);
          }
        }
        if (msg.type === 'check') {
          const patch = (l: Launch) => (l.id === msg.launchId ? { ...l, checks: msg.checks } : l);
          const hit = (p: Page | undefined) => !!p?.launches.some((l) => l.id === msg.launchId);
          for (const [key, old] of qc.getQueriesData<Page>({ queryKey: ['launches'] })) {
            if (!old) continue;
            const prev = old.launches.find((l) => l.id === msg.launchId);
            // a filtered list only needs a refetch when the launch may enter/leave it (first check or LP change)
            if (safetyFilterOf(key) && (!prev || !prev.checks || prev.checks.lp !== msg.checks.lp || prev.checks.mint !== msg.checks.mint)) {
              void qc.invalidateQueries({ queryKey: key, exact: true });
            } else if (hit(old)) {
              qc.setQueryData<Page>(key, { launches: old.launches.map(patch) });
            }
          }
          qc.setQueriesData<{ pages: Page[] }>({ queryKey: ['older'] }, (old) =>
            old && old.pages.some(hit) ? { ...old, pages: old.pages.map((p) => ({ launches: p.launches.map(patch) })) } : old,
          );
          qc.setQueriesData<{ launch: Launch; raw: unknown }>({ queryKey: ['launch'] }, (old) =>
            old && old.launch.id === msg.launchId ? { ...old, launch: patch(old.launch) } : old,
          );
        }
      };
      ws.onclose = () => {
        setState('closed');
        if (stopped) return;
        attempt++;
        retry = setTimeout(connect, Math.min(15_000, 500 * 2 ** attempt));
      };
    };
    connect();
    return () => {
      stopped = true;
      if (retry) clearTimeout(retry);
      clearTimeout(scoutRefetch);
      ws?.close();
    };
  }, [qc]);

  return { state, liveCount };
}
