import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const apiEntryPoint = path.join(root, 'src', 'server', 'vercelHandler.ts');
const apiOutFile = path.join(root, 'api', 'index.mjs');
const migrateEntryPoint = path.join(root, 'scripts', 'migrate-postgres.ts');
const migrateOutFile = path.join(root, 'scripts', 'dist', 'migrate-postgres.mjs');

async function buildApi() {
  let esbuildModule;
  try {
    esbuildModule = await import('esbuild');
  } catch {
    if (fs.existsSync(apiOutFile) && fs.existsSync(migrateOutFile)) {
      console.info('[build-vercel-api] esbuild not installed; reusing prebuilt api/index.mjs and scripts/dist/migrate-postgres.mjs');
      return;
    }
    throw new Error('esbuild is required to generate api/index.mjs and scripts/dist/migrate-postgres.mjs when prebuilt bundles are absent.');
  }

  fs.mkdirSync(path.dirname(apiOutFile), { recursive: true });
  fs.mkdirSync(path.dirname(migrateOutFile), { recursive: true });

  await Promise.all([
    esbuildModule.build({
      entryPoints: [apiEntryPoint],
      outfile: apiOutFile,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      packages: 'external',
      sourcemap: false,
      logLevel: 'info',
    }),
    esbuildModule.build({
      entryPoints: [migrateEntryPoint],
      outfile: migrateOutFile,
      bundle: true,
      platform: 'node',
      target: 'node22',
      format: 'esm',
      packages: 'external',
      sourcemap: false,
      logLevel: 'info',
    }),
  ]);
}

buildApi().catch((err) => {
  console.error('[build-vercel-api] Failed:', err);
  process.exit(1);
});
