import 'dotenv/config';
import path from 'node:path';
import { assertSeedAllowed } from '../src/server/config/demoConfig';
import { isProductionLikeRuntime, validateServerEnv } from '../src/server/config/env';
import { checkDatabaseHealth, closeDb, setTestDb } from '../src/server/db/client';
import { ensureOptionalPostGisSpatialIndex, runMigrations } from '../src/server/db/migrations';
import { seedInitialData } from '../src/server/db/seed';

async function main() {
  const forceProduction = process.argv.includes('--force-production');
  assertSeedAllowed({ forceProduction });

  validateServerEnv({
    requireDatabase: isProductionLikeRuntime() || Boolean(process.env.DATABASE_URL?.trim()),
  });

  if (!isProductionLikeRuntime() && !process.env.DATABASE_URL?.trim()) {
    const { createLocalDevPgExecutor } = await import('../src/server/db/localDevPg');
    const devPgDir = path.resolve(process.cwd(), '.data', 'pglite');
    const localPg = await createLocalDevPgExecutor(devPgDir);
    setTestDb(localPg);
    console.info(`[seed] Initialized local PostgreSQL (PGlite) at ${devPgDir}`);
  } else {
    const health = await checkDatabaseHealth();
    console.info(`[seed] Connected to PostgreSQL (${health.latencyMs}ms).`);
  }

  await runMigrations();
  await ensureOptionalPostGisSpatialIndex();

  await seedInitialData(undefined, { forceProduction });
  console.info('[seed] Demo/seed records populated successfully.');

  await closeDb();
}

main().catch(async (err) => {
  console.error('[seed] Failed:', err instanceof Error ? err.message : err);
  await closeDb().catch(() => {});
  process.exit(1);
});
