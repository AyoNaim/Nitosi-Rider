import { Pool, types, type PoolClient, type QueryResultRow } from 'pg';
import { getDatabaseConnectionConfig } from '../config/env';
import { emitStructuredLog } from '../middleware/requestLogger';

// Normalize PostgreSQL TIMESTAMPTZ (1184), TIMESTAMP (1114), and INT8 (20) consistently
types.setTypeParser(1184, (val: string) => new Date(val).toISOString());
types.setTypeParser(1114, (val: string) => new Date(val + 'Z').toISOString());
types.setTypeParser(20, (val: string) => {
  const parsed = Number(val);
  return Number.isSafeInteger(parsed) ? parsed : val;
});

export interface DbQueryResult<T extends Record<string, unknown> = Record<string, unknown>> {
  rows: T[];
  rowCount: number;
}

export interface DbExecutor {
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<DbQueryResult<T>>;
  queryOne<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: unknown[],
  ): Promise<T | undefined>;
  execute(sql: string, params?: unknown[]): Promise<{ rowCount: number }>;
  exec(sql: string): Promise<void>;
  withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T>;
  close?: () => Promise<void>;
}

function wrapPoolClient(client: PoolClient): DbExecutor {
  const executor: DbExecutor = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const res = await client.query<T & QueryResultRow>(sql, params);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
    },
    async queryOne<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const res = await client.query<T & QueryResultRow>(sql, params);
      return (res.rows[0] as T | undefined) ?? undefined;
    },
    async execute(sql: string, params: unknown[] = []) {
      const res = await client.query(sql, params);
      return { rowCount: res.rowCount ?? 0 };
    },
    async exec(sql: string) {
      await client.query(sql);
    },
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      // Nested transaction via savepoint when already on a dedicated client
      const savepoint = `sp_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      await client.query(`SAVEPOINT ${savepoint}`);
      try {
        const result = await fn(executor);
        await client.query(`RELEASE SAVEPOINT ${savepoint}`);
        return result;
      } catch (err) {
        await client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`).catch(() => {});
        throw err;
      }
    },
  };
  return executor;
}

function createPgPoolExecutor(connectionString?: string): DbExecutor {
  const config = getDatabaseConnectionConfig(connectionString);
  const pool = new Pool({
    connectionString: config.connectionString,
    ssl: config.ssl,
    max: config.maxPoolSize,
    idleTimeoutMillis: config.idleTimeoutMillis,
    connectionTimeoutMillis: config.connectionTimeoutMillis,
    allowExitOnIdle: true,
  });

  pool.on('error', (err) => {
    emitStructuredLog('error', 'postgres_pool_error', {
      errorCategory: 'DATABASE_POOL_ERROR',
      message: err.message,
    });
  });

  return {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const res = await pool.query<T & QueryResultRow>(sql, params);
      return { rows: res.rows as T[], rowCount: res.rowCount ?? res.rows.length };
    },
    async queryOne<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const res = await pool.query<T & QueryResultRow>(sql, params);
      return (res.rows[0] as T | undefined) ?? undefined;
    },
    async execute(sql: string, params: unknown[] = []) {
      const res = await pool.query(sql, params);
      return { rowCount: res.rowCount ?? 0 };
    },
    async exec(sql: string) {
      await pool.query(sql);
    },
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const tx = wrapPoolClient(client);
        const result = await fn(tx);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    },
    async close() {
      await pool.end();
    },
  };
}

let dbInstance: DbExecutor | null = null;
let directDbInstance: DbExecutor | null = null;

export function hasDbInstance(): boolean {
  return Boolean(dbInstance);
}

export function getDb(): DbExecutor {
  if (!dbInstance) {
    dbInstance = createPgPoolExecutor();
  }
  return dbInstance;
}

/**
 * Returns a direct (non-Supavisor-transaction-pool) PostgreSQL executor when
 * DIRECT_DATABASE_URL is configured, falling back to getDb() otherwise.
 * Preferred for DDL schema migrations and session-level advisory locks.
 */
export function getDirectDb(): DbExecutor {
  if (dbInstance && isTestDbActive) {
    return dbInstance;
  }
  const directUrl = process.env.DIRECT_DATABASE_URL?.trim();
  if (!directUrl) {
    return getDb();
  }
  if (!directDbInstance) {
    directDbInstance = createPgPoolExecutor(directUrl);
  }
  return directDbInstance;
}

let isTestDbActive = false;

export function setTestDb(executor: DbExecutor): void {
  isTestDbActive = true;
  dbInstance = executor;
}

export async function closeDb(): Promise<void> {
  if (directDbInstance && directDbInstance.close) {
    await directDbInstance.close().catch(() => {});
  }
  directDbInstance = null;

  if (dbInstance && dbInstance.close) {
    await dbInstance.close().catch(() => {});
  }
  dbInstance = null;
  isTestDbActive = false;
}

export async function withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
  return getDb().withTransaction(fn);
}

export async function checkDatabaseHealth(): Promise<{ ok: boolean; latencyMs: number }> {
  const started = Date.now();
  await getDb().queryOne<{ ok: number }>('SELECT 1 AS ok');
  return {
    ok: true,
    latencyMs: Date.now() - started,
  };
}

export function toIso(value: unknown): string {
  if (!value) return new Date().toISOString();
  if (value instanceof Date) return value.toISOString();
  const str = String(value);
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? str : new Date(parsed).toISOString();
}

export function toIsoOrNull(value: unknown): string | null {
  if (value === null || value === undefined || value === '') return null;
  if (value instanceof Date) return value.toISOString();
  const str = String(value);
  const parsed = Date.parse(str);
  return Number.isNaN(parsed) ? str : new Date(parsed).toISOString();
}

export function toBool(value: unknown): boolean {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  if (typeof value === 'string') {
    const normalized = value.trim().toLowerCase();
    return normalized === 'true' || normalized === 't' || normalized === '1';
  }
  return false;
}

export function toInt(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return Math.trunc(value);
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return Math.trunc(parsed);
  }
  return fallback;
}

export function toNum(value: unknown, fallback = 0): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return fallback;
}

export function parseJsonColumn<T>(value: unknown, fallback: T): T {
  if (value === null || value === undefined) return fallback;
  if (typeof value === 'object') return value as T;
  if (typeof value === 'string') {
    try {
      return JSON.parse(value) as T;
    } catch {
      return fallback;
    }
  }
  return fallback;
}
