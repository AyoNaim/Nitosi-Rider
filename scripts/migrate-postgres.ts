import 'dotenv/config';
import { validateServerEnv } from '../src/server/config/env';
import { closeDb, checkDatabaseHealth } from '../src/server/db/client';
import { runMigrations } from '../src/server/db/migrations';
import { seedInitialData } from '../src/server/db/seed';

async function main() {
  validateServerEnv({ requireDatabase: true });
  const health = await checkDatabaseHealth();
  console.log(`[migrate-postgres] Connected to PostgreSQL (${health.latencyMs}ms). Running migrations...`);

  const result = await runMigrations();
  console.log(`[migrate-postgres] Applied: ${result.applied.join(', ') || 'none'} | Skipped: ${result.skipped.join(', ') || 'none'}`);

  if (process.argv.includes('--seed')) {
    await seedInitialData();
    console.log('[migrate-postgres] Seed check completed.');
  }

  await closeDb();
}

main().catch(async (err) => {
  console.error('[migrate-postgres] Failed:', err instanceof Error ? err.message : err);
  await closeDb().catch(() => {});
  process.exit(1);
});
