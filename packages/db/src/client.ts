import type { DbConfig } from '@lh/shared';
import { drizzle } from 'drizzle-orm/mysql2';
import mysql from 'mysql2/promise';
import * as schema from './schema';

export function createPool(cfg: DbConfig, opts: { multipleStatements?: boolean } = {}) {
  return mysql.createPool({
    host: cfg.DEV_DB_HOST,
    port: cfg.DEV_DB_PORT,
    database: cfg.DEV_DB_NAME,
    user: cfg.DEV_DB_USER,
    password: cfg.DEV_DB_PASSWORD,
    timezone: 'Z',
    supportBigNumbers: true,
    bigNumberStrings: true,
    connectionLimit: 5,
    multipleStatements: opts.multipleStatements ?? false,
  });
}

export function createDb(pool: mysql.Pool) {
  return drizzle(pool, { schema, mode: 'default' });
}

export type Db = ReturnType<typeof createDb>;
