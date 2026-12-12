import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { build, type Plugin } from 'esbuild';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';
import {
  CANONICAL_PRODUCTION_ORIGIN,
  getAllowedCorsOrigins,
  getAppBaseUrl,
  getAppEnvironment,
  isTrustedOriginHost,
  resolveBetterAuthBaseUrl,
  validateServerEnv,
} from '../src/server/config/env';
import { createApiApp } from '../src/server/app';
import { closeDb, setTestDb, type DbExecutor } from '../src/server/db/client';
import { runMigrations } from '../src/server/db/migrations';
import { signAuthToken } from '../src/server/middleware/auth';
import { getBetterAuthConfigSummary } from '../src/server/services/betterAuthBridge';
import {
  createGoogleAuthUrl,
  getGoogleRedirectUri,
  handleGoogleCallback,
} from '../src/server/services/googleAuthService';
import { attachRealtimeWebSocketServer } from '../src/server/services/realtimeService';

function createMemoryExecutor(pglite: PGlite): DbExecutor {
  const execObj: DbExecutor = {
    async query<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const res = await pglite.query<Record<string, unknown>>(sql, params);
      return { rows: res.rows as T[], rowCount: res.affectedRows ?? res.rows.length };
    },
    async queryOne<T extends Record<string, unknown> = Record<string, unknown>>(sql: string, params: unknown[] = []) {
      const res = await pglite.query<Record<string, unknown>>(sql, params);
      return res.rows[0] as T | undefined;
    },
    async execute(sql: string, params: unknown[] = []) {
      const res = await pglite.query(sql, params);
      return { rowCount: res.affectedRows ?? res.rows.length ?? 0 };
    },
    async exec(sql: string) {
      await pglite.exec(sql);
    },
    async withTransaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
      await pglite.exec('BEGIN');
      try {
        const res = await fn(execObj);
        await pglite.exec('COMMIT');
        return res;
      } catch (err) {
        await pglite.exec('ROLLBACK').catch(() => {});
        throw err;
      }
    },
    async close() {
      await pglite.close();
    },
  };
  return execObj;
}

const ENV_KEYS = [
  'VITEST',
  'NODE_ENV',
  'VERCEL',
  'VERCEL_ENV',
  'VERCEL_URL',
  'VERCEL_BRANCH_URL',
  'VERCEL_PROJECT_PRODUCTION_URL',
  'APP_URL',
  'BETTER_AUTH_URL',
  'ALLOWED_CORS_ORIGINS',
  'SESSION_SECRET',
  'DATABASE_URL',
  'GOOGLE_CLIENT_ID',
  'GOOGLE_CLIENT_SECRET',
  'GOOGLE_REDIRECT_URI',
  'ENABLE_DEMO_DATA',
] as const;

describe('Canonical Production Domain Migration (rider.nitosi.ng)', () => {
  const backup: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of ENV_KEYS) {
      backup[key] = process.env[key];
    }
  });

  afterEach(async () => {
    for (const key of ENV_KEYS) {
      const prev = backup[key];
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }
    vi.restoreAllMocks();
    await closeDb().catch(() => {});
  });

  function setProductionEnv(overrides: Record<string, string | undefined> = {}) {
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'production';
    process.env.SESSION_SECRET = '0123456789abcdef0123456789abcdef0123456789abcdef';
    process.env.DATABASE_URL = 'postgresql://user:pass@db.example.supabase.co:5432/postgres';
    process.env.ENABLE_DEMO_DATA = 'false';
    for (const [key, val] of Object.entries(overrides)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
  }

  it('resolves canonical https://rider.nitosi.ng in production regardless of VERCEL_PROJECT_PRODUCTION_URL or stale .vercel.app vars', () => {
    setProductionEnv({
      APP_URL: undefined,
      BETTER_AUTH_URL: undefined,
      VERCEL_PROJECT_PRODUCTION_URL: 'nitosi-rider.vercel.app',
      VERCEL_URL: 'nitosi-rider-git-main.vercel.app',
    });

    expect(getAppEnvironment()).toBe('production');
    expect(getAppBaseUrl()).toBe(CANONICAL_PRODUCTION_ORIGIN);
    expect(resolveBetterAuthBaseUrl()).toBe(CANONICAL_PRODUCTION_ORIGIN);

    const cors = getAllowedCorsOrigins();
    expect(cors).toContain('https://rider.nitosi.ng');
    expect(cors.some((o) => o.includes('vercel.app'))).toBe(false);

    const summary = getBetterAuthConfigSummary();
    expect(summary.baseURL).toBe('https://rider.nitosi.ng');
    expect(summary.trustedOrigins).toContain('https://rider.nitosi.ng');
    expect(summary.trustedOrigins).toContain('nitosi-rider://');
    expect(summary.trustedOrigins.some((o) => o.includes('vercel.app'))).toBe(false);

    // Even if stale APP_URL / BETTER_AUTH_URL / GOOGLE_REDIRECT_URI still contain nitosi-rider.vercel.app,
    // production warns and still resolves to https://rider.nitosi.ng.
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    setProductionEnv({
      APP_URL: 'https://nitosi-rider.vercel.app',
      BETTER_AUTH_URL: 'https://nitosi-rider.vercel.app',
      GOOGLE_REDIRECT_URI: 'https://nitosi-rider.vercel.app/api/auth/google/callback',
      VERCEL_PROJECT_PRODUCTION_URL: 'nitosi-rider.vercel.app',
    });

    const validation = validateServerEnv({ requireDatabase: true });
    expect(validation.appBaseUrl).toBe('https://rider.nitosi.ng');
    expect(validation.allowedOrigins).toContain('https://rider.nitosi.ng');
    expect(resolveBetterAuthBaseUrl()).toBe('https://rider.nitosi.ng');
    expect(warnSpy).toHaveBeenCalled();

    expect(isTrustedOriginHost('rider.nitosi.ng')).toBe(true);
    expect(isTrustedOriginHost('nitosi-rider.vercel.app')).toBe(false);
    expect(isTrustedOriginHost('evil.example.com')).toBe(false);
  });

  it('preserves preview (*.vercel.app) and local development (localhost) origins outside production', () => {
    delete process.env.VITEST;
    process.env.NODE_ENV = 'production';
    process.env.VERCEL = '1';
    process.env.VERCEL_ENV = 'preview';
    process.env.VERCEL_URL = 'nitosi-rider-pr-42.vercel.app';
    delete process.env.APP_URL;
    delete process.env.BETTER_AUTH_URL;

    expect(getAppEnvironment()).toBe('preview');
    expect(getAppBaseUrl()).toBe('https://nitosi-rider-pr-42.vercel.app');
    expect(isTrustedOriginHost('nitosi-rider-pr-42.vercel.app')).toBe(true);
    expect(getAllowedCorsOrigins()).toContain('https://nitosi-rider-pr-42.vercel.app');

    // Local development
    delete process.env.VERCEL;
    delete process.env.VERCEL_ENV;
    delete process.env.VERCEL_URL;
    process.env.NODE_ENV = 'development';
    expect(getAppEnvironment()).toBe('development');
    expect(getAppBaseUrl()).toBe('http://localhost:3000');
    expect(isTrustedOriginHost('localhost:3000')).toBe(true);
    expect(getAllowedCorsOrigins()).toContain('http://localhost:3000');
  });

  it('anchors getGoogleRedirectUri to https://rider.nitosi.ng/api/auth/google/callback in production even with stale headers/env', () => {
    setProductionEnv({
      APP_URL: undefined,
      BETTER_AUTH_URL: undefined,
      GOOGLE_REDIRECT_URI: 'https://nitosi-rider.vercel.app/api/auth/google/callback',
      VERCEL_PROJECT_PRODUCTION_URL: 'nitosi-rider.vercel.app',
    });

    const fakeReq = {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'nitosi-rider.vercel.app',
      },
      protocol: 'https',
      get(name: string) {
        return name.toLowerCase() === 'host' ? 'nitosi-rider.vercel.app' : undefined;
      },
    } as unknown as Parameters<typeof getGoogleRedirectUri>[0];

    expect(getGoogleRedirectUri(fakeReq)).toBe('https://rider.nitosi.ng/api/auth/google/callback');

    // Preview request should use preview host
    process.env.VERCEL_ENV = 'preview';
    delete process.env.GOOGLE_REDIRECT_URI;
    const previewReq = {
      headers: {
        'x-forwarded-proto': 'https',
        'x-forwarded-host': 'nitosi-rider-preview.vercel.app',
      },
      protocol: 'https',
      get(name: string) {
        return name.toLowerCase() === 'host' ? 'nitosi-rider-preview.vercel.app' : undefined;
      },
    } as unknown as Parameters<typeof getGoogleRedirectUri>[0];
    expect(getGoogleRedirectUri(previewReq)).toBe(
      'https://nitosi-rider-preview.vercel.app/api/auth/google/callback',
    );
  });

  it('completes Google OAuth initiation, callback, handoff exchange, host-only cookies, CORS, SEO, and error handling on rider.nitosi.ng', async () => {
    const pglite = await PGlite.create({ extensions: { pg_trgm } });
    const db = createMemoryExecutor(pglite);
    setTestDb(db);
    await runMigrations(db);

    setProductionEnv({
      APP_URL: 'https://rider.nitosi.ng',
      BETTER_AUTH_URL: 'https://rider.nitosi.ng',
      GOOGLE_CLIENT_ID: '1234567890-test.apps.googleusercontent.com',
      GOOGLE_CLIENT_SECRET: 'test-client-secret-not-real',
      GOOGLE_REDIRECT_URI: undefined,
    });

    const app = createApiApp();
    const server = http.createServer(app);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const localHttp = `http://127.0.0.1:${addr.port}`;

    try {
      // 1. CORS enforcement under strict production
      const allowedCorsRes = await fetch(`${localHttp}/api/auth/session`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://rider.nitosi.ng',
          'Access-Control-Request-Method': 'POST',
        },
      });
      expect(allowedCorsRes.status).toBe(204);
      expect(allowedCorsRes.headers.get('access-control-allow-origin')).toBe('https://rider.nitosi.ng');
      expect(allowedCorsRes.headers.get('access-control-allow-credentials')).toBe('true');

      const rejectedVercelCorsRes = await fetch(`${localHttp}/api/auth/session`, {
        method: 'OPTIONS',
        headers: {
          Origin: 'https://nitosi-rider.vercel.app',
          'Access-Control-Request-Method': 'POST',
        },
      });
      expect(rejectedVercelCorsRes.status).toBe(403);
      expect(rejectedVercelCorsRes.headers.get('access-control-allow-origin')).toBeNull();

      // 2. OAuth initiation URL uses rider.nitosi.ng callback even if proxied via old host header
      const urlRes = await fetch(
        `${localHttp}/api/auth/google/url?flowMode=redirect&appRedirect=${encodeURIComponent('nitosi-rider://auth')}`,
        {
          headers: {
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'nitosi-rider.vercel.app',
          },
        },
      );
      expect(urlRes.status).toBe(200);
      const urlBody = (await urlRes.json()) as { url: string; state: string };
      const authUrl = new URL(urlBody.url);
      expect(authUrl.searchParams.get('client_id')).toBe('1234567890-test.apps.googleusercontent.com');
      expect(authUrl.searchParams.get('redirect_uri')).toBe('https://rider.nitosi.ng/api/auth/google/callback');
      expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
      expect(urlBody.url).not.toContain('nitosi-rider.vercel.app');

      // 3. OAuth callback validates redirect_uri_mismatch & missing/invalid state cleanly
      const mismatchFlow = await createGoogleAuthUrl({
        redirectUri: 'https://rider.nitosi.ng/api/auth/google/callback',
        flowMode: 'redirect',
        appRedirect: 'nitosi-rider://auth',
      });
      const mismatchOutcome = await handleGoogleCallback(
        { code: 'bad-code', state: mismatchFlow.state },
        {
          fetchFn: async () =>
            new Response(JSON.stringify({ error: 'redirect_uri_mismatch' }), {
              status: 400,
              headers: { 'Content-Type': 'application/json' },
            }),
        },
      );
      expect(mismatchOutcome.status).toBe('ERROR');
      if (mismatchOutcome.status === 'ERROR') {
        expect(mismatchOutcome.message).toContain('https://rider.nitosi.ng/api/auth/google/callback');
      }

      // 4. Web Google OAuth callback & exchange sets host-only Secure SameSite=Lax cookie on rider.nitosi.ng
      const webAuth = await createGoogleAuthUrl({
        redirectUri: 'https://rider.nitosi.ng/api/auth/google/callback',
        returnRoute: 'account',
        flowMode: 'popup',
      });
      const stateRow = await db.queryOne<{ nonce: string }>('SELECT nonce FROM oauth_states WHERE state = $1', [
        webAuth.state,
      ]);
      const originalFetch = globalThis.fetch;
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, init) => {
        const target = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
        if (target === 'https://oauth2.googleapis.com/token') {
          const bodyStr = String(init?.body || '');
          const params = new URLSearchParams(bodyStr);
          expect(params.get('redirect_uri')).toBe('https://rider.nitosi.ng/api/auth/google/callback');
          const header = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'test-kid' })).toString('base64url');
          const payload = Buffer.from(
            JSON.stringify({
              iss: 'https://accounts.google.com',
              aud: '1234567890-test.apps.googleusercontent.com',
              exp: Math.floor(Date.now() / 1000) + 3600,
              nonce: stateRow!.nonce,
              sub: 'google-sub-rider-1',
              email: 'rider.oauth@nitosi.ng',
              email_verified: true,
              name: 'OAuth Rider',
            }),
          ).toString('base64url');
          return new Response(JSON.stringify({ id_token: `${header}.${payload}.sig` }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return originalFetch(input, init);
      });

      // Mock crypto verify inside handleGoogleCallback isn't direct on /google/callback route, so test
      // route with invalid state HTTP handling AND test handleGoogleCallback success with verifyIdTokenFn:
      const successMobile = await createGoogleAuthUrl({
        redirectUri: 'https://rider.nitosi.ng/api/auth/google/callback',
        flowMode: 'redirect',
        appRedirect: 'nitosi-rider://auth',
      });
      const successOutcome = await handleGoogleCallback(
        { code: 'good-auth-code', state: successMobile.state },
        {
          fetchFn: async () =>
            new Response(JSON.stringify({ id_token: 'hdr.pld.sig' }), {
              status: 200,
              headers: { 'Content-Type': 'application/json' },
            }),
          verifyIdTokenFn: async () => ({
            sub: 'google-sub-rider-1',
            email: 'rider.oauth@nitosi.ng',
            emailVerified: true,
            name: 'OAuth Rider',
          }),
        },
      );
      expect(successOutcome.status).toBe('SUCCESS');
      expect(successOutcome.appRedirectUrl).toBe('nitosi-rider://auth');
      fetchSpy.mockRestore();

      if (successOutcome.status === 'SUCCESS') {
        const exchangeRes = await originalFetch(`${localHttp}/api/auth/google/exchange`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'rider.nitosi.ng',
          },
          body: JSON.stringify({ code: successOutcome.handoffCode }),
        });
        expect(exchangeRes.status).toBe(200);
        const setCookie = exchangeRes.headers.get('set-cookie') || '';
        expect(setCookie).toContain('nitosi_session=');
        expect(setCookie).toContain('HttpOnly');
        expect(setCookie).toContain('SameSite=Lax');
        expect(setCookie).toContain('Secure');
        expect(setCookie).not.toMatch(/;\s*Domain=/i);

        const cookiePair = setCookie.split(';')[0]!;
        const meRes = await originalFetch(`${localHttp}/api/auth/session`, {
          headers: {
            Cookie: cookiePair,
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'rider.nitosi.ng',
          },
        });
        expect(meRes.status).toBe(200);
        const meJson = (await meRes.json()) as { authenticated: boolean; user: { email: string } };
        expect(meJson.authenticated).toBe(true);
        expect(meJson.user.email).toBe('rider.oauth@nitosi.ng');

        const logoutRes = await originalFetch(`${localHttp}/api/auth/logout`, {
          method: 'POST',
          headers: {
            Cookie: cookiePair,
            Origin: 'https://rider.nitosi.ng',
            'x-forwarded-proto': 'https',
            'x-forwarded-host': 'rider.nitosi.ng',
            'X-Requested-With': 'fetch',
          },
        });
        expect(logoutRes.status).toBe(200);
        const clearedCookie = logoutRes.headers.get('set-cookie') || '';
        expect(clearedCookie).toContain('Max-Age=0');
        expect(clearedCookie).not.toMatch(/;\s*Domain=/i);

        const afterLogoutRes = await originalFetch(`${localHttp}/api/auth/session`, {
          headers: { Cookie: cookiePair },
        });
        const afterLogoutJson = (await afterLogoutRes.json()) as { authenticated: boolean };
        expect(afterLogoutJson.authenticated).toBe(false);
      }

      // 5. Invalid OAuth callback via HTTP does not redirect to nitosi-rider.vercel.app
      const invalidCbRes = await originalFetch(`${localHttp}/api/auth/google/callback?state=invalid-state`, {
        headers: {
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'rider.nitosi.ng',
        },
        redirect: 'manual',
      });
      expect(invalidCbRes.status).toBe(200);
      const html = await invalidCbRes.text();
      expect(html).not.toContain('nitosi-rider.vercel.app');

      // 6. SEO robots.txt & sitemap.xml use https://rider.nitosi.ng
      const robotsRes = await originalFetch(`${localHttp}/robots.txt`);
      const robotsTxt = await robotsRes.text();
      expect(robotsTxt).toContain('Sitemap: https://rider.nitosi.ng/sitemap.xml');
      expect(robotsTxt).not.toContain('nitosi-rider.vercel.app');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pglite.close();
    }
  }, 30_000);

  it('enforces Origin validation (4403) and cookie-based session authentication on WebSocket /ws/realtime', async () => {
    const pglite = await PGlite.create({ extensions: { pg_trgm } });
    const db = createMemoryExecutor(pglite);
    setTestDb(db);
    await runMigrations(db);

    setProductionEnv({
      APP_URL: 'https://rider.nitosi.ng',
      BETTER_AUTH_URL: 'https://rider.nitosi.ng',
    });

    await db.execute(
      `INSERT INTO users (id, email, full_name, phone, role, is_suspended, is_demo)
       VALUES ($1, $2, $3, $4, 'RIDER', FALSE, FALSE)`,
      ['usr-dom-ws', 'domws@nitosi.ng', 'Dom WS Rider', '+2348011112222'],
    );
    await db.execute(
      `INSERT INTO rider_profiles (id, user_id, full_name, phone, verification_status, availability_status, operational_state)
       VALUES ($1, $2, $3, $4, 'APPROVED', 'ONLINE', 'ONLINE_AVAILABLE')`,
      ['rider-dom-ws', 'usr-dom-ws', 'Dom WS Rider', '+2348011112222'],
    );

    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });
    const wss = attachRealtimeWebSocketServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const wsBase = `ws://127.0.0.1:${addr.port}/ws/realtime`;

    try {
      const token = await signAuthToken('usr-dom-ws', 'RIDER', db);

      // Legacy / untrusted browser Origin -> rejected 4403
      const rejectedOriginCode = await new Promise<number>((resolve) => {
        const ws = new NodeWebSocket(`${wsBase}?token=${encodeURIComponent(token)}`, {
          headers: { Origin: 'https://nitosi-rider.vercel.app' },
        });
        ws.on('close', (code) => resolve(code));
      });
      expect(rejectedOriginCode).toBe(4403);

      // Canonical Origin + nitosi_session cookie -> accepted
      const connectedMsg = await new Promise<{ channel: string; event: string; data: { subscribedChannels: string[] } }>(
        (resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error('WS cookie auth timed out')), 4000);
          const ws = new NodeWebSocket(wsBase, {
            headers: {
              Origin: 'https://rider.nitosi.ng',
              Cookie: `nitosi_session=${encodeURIComponent(token)}`,
            },
          });
          ws.on('message', (raw) => {
            clearTimeout(timeout);
            ws.close();
            resolve(JSON.parse(raw.toString('utf8')));
          });
          ws.on('error', (err) => {
            clearTimeout(timeout);
            reject(err);
          });
        },
      );
      expect(connectedMsg.event).toBe('connected');
      expect(connectedMsg.data.subscribedChannels).toEqual(['rider:rider-dom-ws']);
    } finally {
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pglite.close();
    }
  }, 30_000);

  it('mobile authClient defaults to https://rider.nitosi.ng in release builds even if env is unset or stale vercel.app', async () => {
    const stubPlugin: Plugin = {
      name: 'stub-mobile-deps',
      setup(b) {
        b.onResolve(
          {
            filter: /^(expo-secure-store|expo-web-browser|expo-linking|better-auth\/react|@better-auth\/expo\/client)$/,
          },
          (args) => ({ path: args.path, namespace: 'stub' }),
        );
        b.onLoad({ filter: /.*/, namespace: 'stub' }, () => ({
          contents: `
            export const maybeCompleteAuthSession = () => {};
            export const openAuthSessionAsync = async () => ({ type: 'cancel' });
            export const createURL = (p) => 'nitosi-rider://' + p;
            export const parse = () => ({ queryParams: {} });
            export const createAuthClient = (cfg) => ({ config: cfg });
            export const expoClient = (cfg) => cfg;
            export async function getItemAsync() { return null; }
            export async function setItemAsync() {}
            export async function deleteItemAsync() {}
          `,
          loader: 'js',
        }));
      },
    };

    const loadBundledAuth = async (expoApiUrl: string | undefined, isDev: boolean) => {
      const res = await build({
        entryPoints: [path.resolve(process.cwd(), 'rider-mobile/src/lib/authClient.ts')],
        bundle: true,
        write: false,
        format: 'esm',
        platform: 'neutral',
        plugins: [stubPlugin],
        define: {
          'process.env.EXPO_PUBLIC_API_URL':
            expoApiUrl === undefined ? 'undefined' : JSON.stringify(expoApiUrl),
          __DEV__: String(isDev),
        },
        tsconfigRaw: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
      });
      const url = `data:text/javascript;base64,${Buffer.from(res.outputFiles[0].text, 'utf8').toString('base64')}`;
      return (await import(url)) as {
        API_BASE_URL: string;
        resolveMobileApiBaseUrl: (raw?: string, dev?: boolean) => string;
      };
    };

    const unsetRelease = await loadBundledAuth(undefined, false);
    expect(unsetRelease.API_BASE_URL).toBe('https://rider.nitosi.ng');

    const staleVercelRelease = await loadBundledAuth('https://nitosi-rider.vercel.app', false);
    expect(staleVercelRelease.API_BASE_URL).toBe('https://rider.nitosi.ng');

    const customProdRelease = await loadBundledAuth('https://rider.nitosi.ng/', false);
    expect(customProdRelease.API_BASE_URL).toBe('https://rider.nitosi.ng');

    const devUnset = await loadBundledAuth(undefined, true);
    expect(devUnset.API_BASE_URL).toBe('http://10.0.2.2:3000');
  });

  it('audit: no active source file or mobile/CI config uses nitosi-rider.vercel.app as a production target or fallback', () => {
    const readText = (relPath: string) => fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');

    expect(readText('rider-mobile/.env.example')).toContain('EXPO_PUBLIC_API_URL=https://rider.nitosi.ng');
    expect(readText('rider-mobile/.env.example')).not.toContain('nitosi-rider.vercel.app');

    expect(readText('.github/workflows/ota-rider-update.yml')).toContain("|| 'https://rider.nitosi.ng'");
    expect(readText('.github/workflows/build-rider-apk.yml')).toContain("|| 'https://rider.nitosi.ng'");
    expect(readText('index.html')).toContain('https://rider.nitosi.ng/');
    expect(readText('src/client/components/ArchitectureApkTab.tsx')).not.toContain('nitosi-rider.vercel.app');
    expect(readText('README.md')).not.toContain('nitosi-rider.vercel.app');

    // No server source file contains nitosi-rider.vercel.app anywhere
    const walkTs = (dir: string): string[] => {
      const entries = fs.readdirSync(dir, { withFileTypes: true });
      const files: string[] = [];
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...walkTs(full));
        else if (/\.(ts|tsx|js|mjs|json)$/.test(entry.name)) files.push(full);
      }
      return files;
    };

    for (const file of walkTs(path.resolve(process.cwd(), 'src'))) {
      const content = fs.readFileSync(file, 'utf8');
      expect(content, `Unexpected legacy host in ${file}`).not.toContain('nitosi-rider.vercel.app');
    }
  });
});
