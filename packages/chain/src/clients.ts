import type { Config } from '@lh/shared';
import { bsc, bscTestnet } from 'viem/chains';
import { createPublicClient, fallback, http, webSocket, type Chain, type PublicClient } from 'viem';

const CHAINS: Record<number, Chain> = { 56: bsc, 97: bscTestnet };

export type ChainClients = {
  chain: Chain;
  /** Subscriptions (newHeads, logs). Undefined when no WS URL is configured. */
  ws?: PublicClient;
  /** Reads: own node first, paid/public fallback second. */
  http: PublicClient;
  /** Human label for each transport, no credentials. */
  endpoints: { ws?: string; http: string[] };
  close(): Promise<void>;
};

/** Strip userinfo, query and path (API keys often live there). */
export function redactUrl(url: string): string {
  try {
    const u = new URL(url);
    return `${u.protocol}//${u.host}`;
  } catch {
    return '<invalid url>';
  }
}

export function createChainClients(cfg: Config): ChainClients {
  const chain = CHAINS[cfg.CHAIN_ID];
  if (!chain) throw new Error(`Unsupported CHAIN_ID ${cfg.CHAIN_ID}`);

  const httpUrls = [cfg.NODE_HTTP_URL, cfg.FALLBACK_RPC_URL].filter((u): u is string => !!u);
  const httpTransport =
    httpUrls.length > 0
      ? fallback(
          httpUrls.map((u) => http(u, { timeout: cfg.RPC_TIMEOUT_MS, retryCount: 1, batch: { wait: 0 } })),
          { rank: false },
        )
      : webSocket(cfg.NODE_WS_URL!, { reconnect: { attempts: Infinity, delay: 500 }, keepAlive: { interval: 10_000 } });

  const http_ = createPublicClient({ chain, transport: httpTransport, pollingInterval: 200 }) as PublicClient;

  const ws = cfg.NODE_WS_URL
    ? (createPublicClient({
        chain,
        transport: webSocket(cfg.NODE_WS_URL, {
          reconnect: { attempts: Infinity, delay: 500 },
          keepAlive: { interval: 10_000 },
          timeout: cfg.RPC_TIMEOUT_MS,
        }),
      }) as PublicClient)
    : undefined;

  return {
    chain,
    ws,
    http: http_,
    endpoints: {
      ...(cfg.NODE_WS_URL ? { ws: redactUrl(cfg.NODE_WS_URL) } : {}),
      http: httpUrls.map(redactUrl),
    },
    async close() {
      if (ws) {
        const t = ws.transport as { getRpcClient?: () => Promise<{ close(): void }> };
        if (t.getRpcClient) (await t.getRpcClient()).close();
      }
    },
  };
}
