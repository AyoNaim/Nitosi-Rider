import fs from 'node:fs';
import path from 'node:path';

const root = process.cwd();
const entryPoint = path.join(root, 'src', 'server', 'vercelHandler.ts');
const outFile = path.join(root, 'api', 'index.mjs');

async function buildApi() {
  let esbuildModule;
  try {
    esbuildModule = await import('esbuild');
  } catch {
    if (fs.existsSync(outFile)) {
      console.info('[build-vercel-api] esbuild not installed; reusing prebuilt api/index.mjs');
      return;
    }
    throw new Error('esbuild is required to generate api/index.mjs when prebuilt bundle is absent.');
  }

  fs.mkdirSync(path.dirname(outFile), { recursive: true });

  await esbuildModule.build({
    entryPoints: [entryPoint],
    outfile: outFile,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    packages: 'external',
    sourcemap: false,
    logLevel: 'info',
  });
}

buildApi().catch((err) => {
  console.error('[build-vercel-api] Failed:', err);
  process.exit(1);
});
