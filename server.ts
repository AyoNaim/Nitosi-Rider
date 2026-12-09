import 'dotenv/config';
import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { createServer as createViteServer } from 'vite';
import { isProductionLikeRuntime, validateServerEnv } from './src/server/config/env';
import { getDemoDataConfig } from './src/server/config/demoConfig';
import { closeDb, setTestDb } from './src/server/db/client';
import { runMigrations, ensureOptionalPostGisSpatialIndex } from './src/server/db/migrations';
import { startBackgroundScheduler, stopBackgroundScheduler } from './src/server/services/jobScheduler';
import { logGoogleOAuthStartupDiagnostics } from './src/server/services/googleAuthService';
import { attachRealtimeWebSocketServer } from './src/server/services/realtimeService';
import { createApiApp } from './src/server/app';

async function bootstrap() {
  validateServerEnv({
    requireDatabase: isProductionLikeRuntime() || Boolean(process.env.DATABASE_URL?.trim()),
  });

  if (!isProductionLikeRuntime() && !process.env.DATABASE_URL?.trim()) {
    const { createLocalDevPgExecutor } = await import('./src/server/db/localDevPg');
    const devPgDir = path.resolve(process.cwd(), '.data', 'pglite');
    const localPg = await createLocalDevPgExecutor(devPgDir);
    setTestDb(localPg);
    console.info(`[Nitosi Dev] DATABASE_URL not set; initialized local PostgreSQL (PGlite) at ${devPgDir}`);
  }

  await runMigrations();
  const postGisActive = await ensureOptionalPostGisSpatialIndex();
  console.info(`[Nitosi Geo] PostGIS spatial index active: ${postGisActive}`);
  const demoConfig = getDemoDataConfig();
  console.info(`[Nitosi Config] ENABLE_DEMO_DATA=${demoConfig.enabled} (source=${demoConfig.source})`);
  logGoogleOAuthStartupDiagnostics();
  startBackgroundScheduler();

  const app = createApiApp();
  const isProd = process.env.NODE_ENV === 'production';

  if (!isProd) {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(
      express.static(distDir, {
        maxAge: '1h',
        setHeaders: (res, filePath) => {
          if (filePath.includes('/assets/')) {
            res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');
          }
        },
      }),
    );
    app.get('*', (_req, res) => {
      const indexFile = path.join(distDir, 'index.html');
      if (fs.existsSync(indexFile)) {
        res.sendFile(indexFile);
      } else {
        res.status(404).send('Build output not found.');
      }
    });
  }

  const isCloudRunNginxProxy = Boolean(process.env.K_SERVICE) && process.env.PORT === '8080';
  const port = isCloudRunNginxProxy ? 3000 : Number(process.env.NITOSI_PORT || process.env.PORT) || 3000;
  const server = app.listen(port, '0.0.0.0', () => {
    console.log(`Nitosi server listening on http://0.0.0.0:${port}`);
  });

  const wss = attachRealtimeWebSocketServer(server);

  const shutdown = async () => {
    stopBackgroundScheduler();
    wss.close();
    await new Promise<void>((resolve) => {
      server.close(() => resolve());
    });
    await closeDb();
    process.exit(0);
  };

  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

bootstrap().catch((err) => {
  console.error('Failed to start Nitosi server:', err);
  process.exit(1);
});
