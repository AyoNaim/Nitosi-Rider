import 'dotenv/config';
import { validatePostgresUrl } from '../src/server/config/env';
import { closeDb, checkDatabaseHealth } from '../src/server/db/client';
import {
  ensureOptionalPostGisSpatialIndex,
  getMigrationStatus,
  isPostGisEnabled,
  MigrationExecutionError,
  runMigrations,
  verifyDatabaseSchemaReady,
} from '../src/server/db/migrations';
import { assertSeedAllowed } from '../src/server/config/demoConfig';
import { seedInitialData } from '../src/server/db/seed';

async function main() {
  const isReleaseMode = process.argv.includes('--release');

  if (isReleaseMode) {
    if (process.env.NITOSI_SKIP_BUILD_MIGRATE === 'true') {
      console.log('[migrate-postgres] Release migration skipped (NITOSI_SKIP_BUILD_MIGRATE=true).');
      return;
    }
    if (!process.env.DATABASE_URL?.trim()) {
      console.log('[migrate-postgres] Release migration skipped (DATABASE_URL not set in build environment).');
      return;
    }
  }

  process.env.DATABASE_URL = validatePostgresUrl(process.env.DATABASE_URL, 'DATABASE_URL');
  if (process.env.DIRECT_DATABASE_URL?.trim()) {
    process.env.DIRECT_DATABASE_URL = validatePostgresUrl(
      process.env.DIRECT_DATABASE_URL,
      'DIRECT_DATABASE_URL',
    );
  }

  const health = await checkDatabaseHealth();
  console.log(`[migrate-postgres] Connected to PostgreSQL (${health.latencyMs}ms).`);

  if (process.argv.includes('--status')) {
    const history = await getMigrationStatus();
    const readiness = await verifyDatabaseSchemaReady();
    const postgis = await isPostGisEnabled();
    console.log('[migrate-postgres] Migration history:');
    for (const entry of history) {
      const extra =
        entry.status === 'FAILED'
          ? ` | code=${entry.lastErrorCode ?? 'unknown'} | msg=${entry.lastErrorMessage ?? ''}`
          : entry.appliedAt
            ? ` | appliedAt=${entry.appliedAt}`
            : '';
      console.log(`  - ${entry.id}: ${entry.status}${extra}`);
    }
    console.log(
      `[migrate-postgres] Readiness: ready=${readiness.ready} | postgis=${postgis} | missingObjects=${readiness.missingSchemaObjects.join(', ') || 'none'}`,
    );
    await closeDb();
    process.exit(readiness.ready ? 0 : 2);
  }

  if (isReleaseMode) {
    const preReadiness = await verifyDatabaseSchemaReady().catch(() => null);
    if (preReadiness?.ready) {
      console.log(
        `[migrate-postgres] Release schema already verified (${preReadiness.appliedMigrations.length} migrations applied); nothing to do.`,
      );
      await closeDb();
      return;
    }
  }

  console.log('[migrate-postgres] Running migrations...');
  const result = await runMigrations();
  console.log(
    `[migrate-postgres] Applied: ${result.applied.join(', ') || 'none'} | Skipped: ${result.skipped.join(', ') || 'none'}`,
  );

  const postGisActive = await ensureOptionalPostGisSpatialIndex();
  console.log(`[migrate-postgres] PostGIS spatial index active: ${postGisActive}`);

  const readiness = await verifyDatabaseSchemaReady();
  console.log(
    `[migrate-postgres] Schema readiness verified: ready=${readiness.ready} | missingObjects=${readiness.missingSchemaObjects.join(', ') || 'none'}`,
  );
  if (!readiness.ready) {
    throw new Error(
      `Post-migration readiness check failed (pending=${readiness.pendingMigrations.join(',')}, failed=${readiness.failedMigrations.map((f) => f.id).join(',')}, missing=${readiness.missingSchemaObjects.join(',')})`,
    );
  }

  if (process.argv.includes('--seed')) {
    const forceProduction = process.argv.includes('--force-production');
    assertSeedAllowed({ forceProduction });
    await seedInitialData(undefined, { forceProduction });
    console.log('[migrate-postgres] Seed check completed.');
  }

  await closeDb();
}

main().catch(async (err) => {
  if (err instanceof MigrationExecutionError) {
    console.error(
      `[migrate-postgres] Migration "${err.migrationId}" failed${err.statementIndex ? ` at statement #${err.statementIndex}` : ''}${err.code ? ` (${err.code})` : ''}: ${err.schemaHint || err.message}`,
    );
    if (err.failingStatement) {
      console.error(`[migrate-postgres] Failing SQL statement:\n${err.failingStatement}`);
    }
  } else {
    console.error('[migrate-postgres] Failed:', err instanceof Error ? err.message : err);
  }
  await closeDb().catch(() => {});
  process.exit(1);
});
