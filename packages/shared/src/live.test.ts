import { describe, expect, it } from 'vitest';
import { loadLiveConfig } from './live';

const base = {
  EXECUTOR_ADDRESS: '0x' + '1'.repeat(40),
  HOT_WALLET_ADDRESS: '0x' + '2'.repeat(40),
  COLD_WALLET_ADDRESS: '0x' + '3'.repeat(40),
};

describe('loadLiveConfig builders', () => {
  it('maps each builder to its documented method', () => {
    const { builders } = loadLiveConfig({
      ...base,
      BUILDER_48CLUB_URL: 'https://rpc.48.club',
      BUILDER_BLOCKRAZOR_URL: 'https://bsc.blockrazor.xyz/fullprivacy',
      BUILDER_BLOXROUTE_URL: 'https://api.blxrbdn.com',
      BLOXROUTE_AUTH: 'secret',
      BLOXROUTE_MEV_BUILDERS: 'bloxroute, 48club',
    });
    expect(builders).toEqual([
      { name: '48club', url: 'https://rpc.48.club', method: 'eth_sendRawTransaction' },
      { name: 'blockrazor', url: 'https://bsc.blockrazor.xyz/fullprivacy', method: 'eth_sendRawTransaction' },
      { name: 'bloxroute', url: 'https://api.blxrbdn.com', method: 'bsc_private_tx', headers: { authorization: 'secret' }, mevBuilders: ['bloxroute', '48club'] },
    ]);
  });

  it('uses the BlockRazor builder method when a token is set', () => {
    const { builders } = loadLiveConfig({ ...base, BUILDER_BLOCKRAZOR_URL: 'https://rpc.blockrazor.builders', BLOCKRAZOR_AUTH: 'tok' });
    expect(builders[0]).toMatchObject({ method: 'eth_sendPrivateTransaction', headers: { authorization: 'tok' } });
  });

  it('refuses bloXroute without auth or with an unknown builder, and no endpoint at all', () => {
    expect(() => loadLiveConfig({ ...base, BUILDER_BLOXROUTE_URL: 'https://api.blxrbdn.com' })).toThrow(/BLOXROUTE_AUTH/);
    expect(() => loadLiveConfig({ ...base, BUILDER_BLOXROUTE_URL: 'https://api.blxrbdn.com', BLOXROUTE_AUTH: 'x', BLOXROUTE_MEV_BUILDERS: 'evil' })).toThrow(/unknown builder/);
    expect(() => loadLiveConfig(base)).toThrow(/no builder endpoint/);
  });

  it('never puts a secret in the error', () => {
    try {
      loadLiveConfig({ ...base, BUILDER_BLOXROUTE_URL: 'not a url', BLOXROUTE_AUTH: 'topsecret' });
    } catch (e) {
      expect((e as Error).message).not.toMatch(/topsecret/);
    }
  });
});
