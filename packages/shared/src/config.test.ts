import { describe, expect, it } from 'vitest';
import { loadConfig, loadDbConfig } from './config';

describe('loadConfig', () => {
  it('defaults to PAPER mode and BSC', () => {
    const c = loadConfig({ NODE_HTTP_URL: 'https://bsc-dataseed.bnbchain.org' });
    expect(c.MODE).toBe('PAPER');
    expect(c.CHAIN_ID).toBe(56);
    expect(c.MAX_NODE_LAG_BLOCKS).toBe(2);
  });

  it('enforces red flags and probes sells every 5 s by default', () => {
    const c = loadConfig({ NODE_HTTP_URL: 'https://bsc-dataseed.bnbchain.org' });
    expect(c.RED_FLAGS_ENFORCE).toBe(true);
    expect(c.SELL_PROBE_MS).toBe(5000);
    expect(loadConfig({ NODE_HTTP_URL: 'https://x.y', RED_FLAGS_ENFORCE: 'false' }).RED_FLAGS_ENFORCE).toBe(false);
  });

  it('treats .env.example placeholders as unset', () => {
    expect(() => loadConfig({ NODE_WS_URL: 'ws://', NODE_HTTP_URL: 'http://...' })).toThrow(/at least one/);
  });

  it('rejects an unknown mode', () => {
    expect(() => loadConfig({ MODE: 'YOLO', NODE_HTTP_URL: 'https://x.y' })).toThrow(/MODE/);
  });

  it('never echoes values in errors', () => {
    const secret = 'sekret-value-123';
    expect(() => loadDbConfig({ DEV_DB_HOST: 'h', DEV_DB_NAME: 'n', DEV_DB_USER: secret, DEV_DB_PASSWORD: '' })).toThrow(
      /DEV_DB_PASSWORD/,
    );
    try {
      loadConfig({ MODE: secret, NODE_HTTP_URL: 'https://x.y' });
    } catch (e) {
      expect(String(e)).not.toContain(secret);
    }
  });
});
