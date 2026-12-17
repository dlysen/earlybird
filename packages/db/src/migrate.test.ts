import { describe, expect, it } from 'vitest';
import { listMigrations } from './migrate';

describe('migrations', () => {
  it('are numbered, ordered and idempotent DDL', async () => {
    const ms = await listMigrations();
    expect(ms.length).toBeGreaterThan(0);
    expect(ms.map((m) => m.name)).toEqual([...ms.map((m) => m.name)].sort());
    for (const m of ms) {
      const creates = m.sql.match(/CREATE TABLE(?! IF NOT EXISTS)/g);
      expect(creates, `${m.name} must use CREATE TABLE IF NOT EXISTS`).toBeNull();
    }
  });
});
