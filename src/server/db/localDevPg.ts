import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import type { DbExecutor, DbQueryResult } from './client';

function normalizeRowValue(value: unknown): unknown {
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (typeof value === 'bigint') {
    return Number.isSafeInteger(Number(value)) ? Number(value) : value.toString();
  }
  return value;
}

function normalizeRow<T extends Record<string, unknown>>(row: Record<string, unknown>): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(row)) {
    out[k] = normalizeRowValue(v);
  }
  return out as T;
}

function sanitizeParams(params: unknown[] = []): unknown[] {
  return params.map((p) => (Buffer.isBuffer(p) ? new Uint8Array(p) : p));
}

function ensureWritablePGliteDir(dirPath: string): boolean {
  try {
    fs.mkdirSync(dirPath, { recursive: true });
    const probe = path.join(dirPath, `.write-probe-${process.pid}`);
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);

    const pgVersion = path.join(dirPath, 'PG_VERSION');
    if (fs.existsSync(pgVersion)) {
      fs.accessSync(pgVersion, fs.constants.R_OK | fs.constants.W_OK);
    }
    const baseDir = path.join(dirPath, 'base');
    if (fs.existsSync(baseDir)) {
      fs.accessSync(baseDir, fs.constants.R_OK | fs.constants.W_OK);
    }

    const pidFile = path.join(dirPath, 'postmaster.pid');
    if (fs.existsSync(pidFile)) {
      fs.unlinkSync(pidFile);
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Local development-only PostgreSQL executor powered by PGlite when DATABASE_URL
 * is not provided. Never imported or used by Vercel serverless handlers or production builds.
 */
export async function createLocalDevPgExecutor(dataDirPath?: string): Promise<DbExecutor> {
  const candidates: (string | undefined)[] = [];
  if (dataDirPath) {
    candidates.push(path.resolve(dataDirPath));
    const uid = typeof process.getuid === 'function' ? process.getuid() : 'dev';
    candidates.push(path.join(os.tmpdir(), `nitosi-pglite-${uid}`));
  }

  let pglite: PGlite | null = null;
  for (const candidate of candidates) {
    if (!candidate || !ensureWritablePGliteDir(candidate)) {
      continue;
    }
    try {
      pglite = await PGlite.create({
        dataDir: candidate,
        extensions: { pg_trgm },
      });
      break;
    } catch {
      // Local dev cluster files can be left corrupted after an abrupt dev-server restart;
      // reset the disposable local dev directory once and re-initialize cleanly.
      try {
        fs.rmSync(candidate, { recursive: true, force: true });
        if (ensureWritablePGliteDir(candidate)) {
          pglite = await PGlite.create({
            dataDir: candidate,
            extensions: { pg_trgm },
          });
          console.info(`[Nitosi Dev] Reinitialized local PGlite directory ${candidate} after unclean shutdown.`);
          break;
        }
      } catch {
        // Try next candidate or fall back to in-memory PGlite
      }
    }
  }

  if (!pglite) {
    if (dataDirPath) {
      console.info('[Nitosi Dev] Persistent local PGlite directory unavailable; using in-memory PGlite for this session.');
    }
    pglite = await PGlite.create({
      extensions: { pg_trgm },
    });
  }

  let txQueue: Promise<void> = Promise.resolve();

  const createTxExecutor = (): DbExecutor => ({
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<DbQueryResult<T>> {
      const res = await pglite.query<Record<string, unknown>>(sql, sanitizeParams(params));
      return {
        rows: res.rows.map((r) => normalizeRow<T>(r)),
        rowCount: res.affectedRows ?? res.rows.length,
      };
    },
    async queryOne<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T | undefined> {
      const res = await pglite.query<Record<string, unknown>>(sql, sanitizeParams(params));
      if (!res.rows[0]) return undefined;
      return normalizeRow<T>(res.rows[0]);
    },
    async execute(sql: string, params: unknown[] = []): Promise<{ rowCount: number }> {
      const res = await pglite.query(sql, sanitizeParams(params));
      return { rowCount: res.affectedRows ?? res.rows.length ?? 0 };
    },
    async exec(sql: string): Promise<void> {
      await pglite.exec(sql);
    },
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const sp = `sp_${Date.now()}_${Math.floor(Math.random() * 10000)}`;
      await pglite.exec(`SAVEPOINT ${sp}`);
      try {
        const result = await fn(createTxExecutor());
        await pglite.exec(`RELEASE SAVEPOINT ${sp}`);
        return result;
      } catch (err) {
        await pglite.exec(`ROLLBACK TO SAVEPOINT ${sp}`).catch(() => {});
        throw err;
      }
    },
  });

  const executor: DbExecutor = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<DbQueryResult<T>> {
      const res = await pglite.query<Record<string, unknown>>(sql, sanitizeParams(params));
      return {
        rows: res.rows.map((r) => normalizeRow<T>(r)),
        rowCount: res.affectedRows ?? res.rows.length,
      };
    },
    async queryOne<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params: unknown[] = [],
    ): Promise<T | undefined> {
      const res = await pglite.query<Record<string, unknown>>(sql, sanitizeParams(params));
      if (!res.rows[0]) return undefined;
      return normalizeRow<T>(res.rows[0]);
    },
    async execute(sql: string, params: unknown[] = []): Promise<{ rowCount: number }> {
      const res = await pglite.query(sql, sanitizeParams(params));
      return { rowCount: res.affectedRows ?? res.rows.length ?? 0 };
    },
    async exec(sql: string): Promise<void> {
      await pglite.exec(sql);
    },
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      const prevQueue = txQueue;
      let releaseLock!: () => void;
      txQueue = new Promise<void>((resolve) => {
        releaseLock = resolve;
      });
      await prevQueue;

      try {
        await pglite.exec('BEGIN');
        try {
          const result = await fn(createTxExecutor());
          await pglite.exec('COMMIT');
          return result;
        } catch (err) {
          await pglite.exec('ROLLBACK').catch(() => {});
          throw err;
        }
      } finally {
        releaseLock();
      }
    },
    async close(): Promise<void> {
      await pglite.close();
    },
  };

  return executor;
}
