import type { Hex } from '@lh/shared';
import type { PublicClient } from 'viem';
import type { RawLog } from './types';

type SubscribeTransport = {
  type: string;
  subscribe?: (args: {
    params: ['logs', { topics: Hex[][]; address?: Hex[] }];
    onData: (d: { result?: RawLog }) => void;
    onError: (e: Error) => void;
  }) => Promise<{ unsubscribe: () => Promise<unknown> }>;
};

/** Raw `eth_subscribe('logs')` on a WS client: no per-log re-fetch, hex fields left as-is. */
export async function subscribeLogs(
  client: PublicClient,
  topics: Hex[],
  onLog: (log: RawLog) => void,
  onError: (e: Error) => void,
): Promise<() => Promise<void>> {
  const t = client.transport as unknown as SubscribeTransport;
  if (t.type !== 'webSocket' || !t.subscribe) throw new Error('log discovery needs a WebSocket client (NODE_WS_URL)');
  const { unsubscribe } = await t.subscribe({
    params: ['logs', { topics: [topics] }],
    onData: (d) => {
      if (d?.result) onLog(d.result);
    },
    onError,
  });
  return async () => {
    await unsubscribe().catch(() => {});
  };
}
