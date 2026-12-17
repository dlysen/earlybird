/**
 * Builders & latency (spec §7.9 GET /builders, Phase 7): per-builder inclusion rate and latency from the
 * engine's hourly builder_stats windows, plus the recent LIVE sell attempts with their tx and revert reason.
 *
 * - GET /builders?hours=168          totals per builder over the window + per-hour rows
 * - GET /builders/sells?limit=50     LIVE sell attempts (orders, side = sell), newest first
 */
import { schema, type Db } from '@lh/db';
import { and, desc, eq, gte } from 'drizzle-orm';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

const bnb = (v: string | null | undefined) => (v == null ? null : Number(v) / 1e18);

export function registerBuilders(app: FastifyInstance, db: Db | undefined): void {
  const need = () => {
    if (!db) throw Object.assign(new Error('database not configured'), { statusCode: 503 });
    return db;
  };

  app.get('/builders', async (req) => {
    const { hours } = z.object({ hours: z.coerce.number().int().min(1).max(24 * 90).default(168) }).parse(req.query);
    const since = new Date(Date.now() - hours * 3_600_000);
    const t = schema.builderStats;
    const rows = await need().select().from(t).where(gte(t.windowStart, since)).orderBy(desc(t.windowStart));
    const by = new Map<string, { sent: number; included: number; p50w: number; p95w: number; latN: number; p95max: number | null }>();
    for (const r of rows) {
      const b = by.get(r.builder) ?? { sent: 0, included: 0, p50w: 0, p95w: 0, latN: 0, p95max: null };
      b.sent += r.sent;
      b.included += r.included;
      if (r.p50Ms !== null && r.p95Ms !== null) {
        // send-weighted mean of the hourly percentiles (an approximation of the overall p50 / p95)
        b.p50w += r.p50Ms * r.sent;
        b.p95w += r.p95Ms * r.sent;
        b.latN += r.sent;
        b.p95max = Math.max(b.p95max ?? 0, r.p95Ms);
      }
      by.set(r.builder, b);
    }
    return {
      hours,
      builders: [...by].map(([builder, b]) => ({
        builder,
        sent: b.sent,
        included: b.included,
        includedPct: b.sent ? Math.round((100 * b.included) / b.sent) : null,
        p50Ms: b.latN ? Math.round(b.p50w / b.latN) : null,
        p95Ms: b.latN ? Math.round(b.p95w / b.latN) : null,
        worstHourP95Ms: b.p95max,
      })),
      hourly: rows.map((r) => ({ builder: r.builder, windowStart: r.windowStart.toISOString(), sent: r.sent, included: r.included, p50Ms: r.p50Ms, p95Ms: r.p95Ms })),
    };
  });

  app.get('/builders/sells', async (req) => {
    const { limit } = z.object({ limit: z.coerce.number().int().min(1).max(500).default(50) }).parse(req.query);
    const o = schema.orders;
    const rows = await need()
      .select({ order: o, symbol: schema.positions.symbol })
      .from(o)
      .leftJoin(schema.positions, and(eq(schema.positions.launchId, o.launchId), eq(schema.positions.mode, 'LIVE')))
      .where(and(eq(o.mode, 'LIVE'), eq(o.side, 'sell')))
      .orderBy(desc(o.sentAt))
      .limit(limit);
    return {
      sells: rows.map(({ order: r, symbol }) => {
        const meta = (r.stageNs ?? {}) as Record<string, string>;
        return {
          id: r.id,
          positionId: meta.position ?? null,
          symbol,
          token: r.token,
          attempt: meta.attempt ? Number(meta.attempt) : null,
          reason: meta.reason ?? null,
          emergency: meta.emergency === 'true',
          status: r.status,
          expectedBnb: bnb(r.sizeQuote),
          minOutBnb: bnb(r.minOut),
          gotBnb: bnb(meta.amountOut),
          txHash: r.txHash,
          block: r.includedBlock?.toString() ?? null,
          inclusionMs: r.inclusionMs,
          builder: (r.builders as string[])[0] ?? null,
          error: r.error,
          at: r.sentAt?.toISOString() ?? null,
        };
      }),
    };
  });
}
