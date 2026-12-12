import http from 'node:http';
import path from 'node:path';
import { build, type Plugin } from 'esbuild';
import { PGlite } from '@electric-sql/pglite';
import { pg_trgm } from '@electric-sql/pglite/contrib/pg_trgm';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket as NodeWebSocket } from 'ws';
import { closeDb, setTestDb, type DbExecutor } from '../src/server/db/client';
import { runMigrations } from '../src/server/db/migrations';
import { signAuthToken } from '../src/server/middleware/auth';
import {
  attachRealtimeWebSocketServer,
  getRealtimeServerDiagnosticsWithRls,
  publishRealtimeEvent,
} from '../src/server/services/realtimeService';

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

describe('Server WebSocket / Realtime Diagnostics & Auth', () => {
  const envBackup: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const key of [
      'SUPABASE_URL',
      'SUPABASE_ANON_KEY',
      'SUPABASE_JWT_SECRET',
      'SUPABASE_SERVICE_ROLE_KEY',
    ]) {
      envBackup[key] = process.env[key];
    }
  });

  afterEach(async () => {
    for (const [key, val] of Object.entries(envBackup)) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    await closeDb();
  });

  it('authenticates valid rider WebSocket connections, responds to ping, authorizes channels, and emits sanitized [WS] logs', async () => {
    const pglite = await PGlite.create({ extensions: { pg_trgm } });
    const db = createMemoryExecutor(pglite);
    setTestDb(db);
    await runMigrations(db);

    await db.execute(
      `INSERT INTO users (id, email, full_name, phone, role, is_suspended, is_demo)
       VALUES ($1, $2, $3, $4, 'RIDER', FALSE, FALSE)`,
      ['usr-ws-1', 'wsrider@osogbo.ng', 'WS Rider', '+2348012345678'],
    );
    await db.execute(
      `INSERT INTO rider_profiles (id, user_id, full_name, phone, verification_status, availability_status, operational_state)
       VALUES ($1, $2, $3, $4, 'APPROVED', 'ONLINE', 'ONLINE_AVAILABLE')`,
      ['rider-ws-1', 'usr-ws-1', 'WS Rider', '+2348012345678'],
    );

    const server = http.createServer((_req, res) => {
      res.statusCode = 200;
      res.end('ok');
    });
    const wss = attachRealtimeWebSocketServer(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address() as { port: number };
    const wsBase = `ws://127.0.0.1:${addr.port}/ws/realtime`;

    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});

    try {
      // 1. Missing token -> closed with 4401
      const unauthCode = await new Promise<number>((resolve) => {
        const client = new NodeWebSocket(wsBase);
        client.on('close', (code) => resolve(code));
      });
      expect(unauthCode).toBe(4401);

      // 2. Valid token -> connects, auto-subscribes to rider:rider-ws-1, answers ping & enforces subscribe permissions
      const token = await signAuthToken('usr-ws-1', 'RIDER', db);

      const client = new NodeWebSocket(`${wsBase}?token=${encodeURIComponent(token)}`);
      const received: Array<{ channel: string; event: string; data: Record<string, unknown> }> = [];
      await new Promise<void>((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Timed out waiting for WS messages')), 5000);
        client.on('message', (raw) => {
          const parsed = JSON.parse(raw.toString('utf8')) as {
            channel: string;
            event: string;
            data: Record<string, unknown>;
          };
          received.push(parsed);
          if (parsed.event === 'connected') {
            client.send(JSON.stringify({ action: 'ping' }));
            client.send(JSON.stringify({ action: 'subscribe', channel: 'ops:dispatch' }));
            client.send(JSON.stringify({ action: 'subscribe', channel: 'rider:rider-ws-1' }));
          }
          if (
            received.some((m) => m.event === 'pong') &&
            received.some((m) => m.event === 'subscription_denied') &&
            received.some((m) => m.event === 'subscribed')
          ) {
            clearTimeout(timeout);
            resolve();
          }
        });
        client.on('error', reject);
      });

      expect(received[0]).toMatchObject({
        channel: 'system',
        event: 'connected',
        data: { subscribedChannels: ['rider:rider-ws-1'] },
      });
      expect(received.some((m) => m.event === 'pong')).toBe(true);
      expect(received.some((m) => m.channel === 'ops:dispatch' && m.event === 'subscription_denied')).toBe(true);
      expect(received.some((m) => m.channel === 'rider:rider-ws-1' && m.event === 'subscribed')).toBe(true);

      // 3. Published event reaches subscribed rider socket
      const offerPromise = new Promise<{ event: string; data: Record<string, unknown> }>((resolve) => {
        client.once('message', (raw) => resolve(JSON.parse(raw.toString('utf8'))));
      });
      await publishRealtimeEvent('rider:rider-ws-1', 'offer:new', { orderId: 'ord-ws-1' });
      const offerMsg = await offerPromise;
      expect(offerMsg.event).toBe('offer:new');
      expect(offerMsg.data).toEqual({ orderId: 'ord-ws-1' });

      await new Promise<void>((resolve) => {
        client.once('close', () => resolve());
        client.close(1000, 'test done');
      });

      // Logs should include [WS] tag and never leak raw JWT token
      const combinedLogs = [...logSpy.mock.calls, ...warnSpy.mock.calls]
        .map((args) => args.join(' '))
        .join('\n');
      expect(combinedLogs).toContain('[WS]');
      expect(combinedLogs).not.toContain(token);
    } finally {
      logSpy.mockRestore();
      warnSpy.mockRestore();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await pglite.close();
    }
  }, 30_000);

  it('getRealtimeServerDiagnosticsWithRls flags POLICY_MISSING even when all SUPABASE_* env vars are set', async () => {
    const pglite = await PGlite.create({ extensions: { pg_trgm } });
    const db = createMemoryExecutor(pglite);
    try {
      process.env.SUPABASE_URL = 'https://example.supabase.co';
      process.env.SUPABASE_ANON_KEY = 'anon-key';
      process.env.SUPABASE_JWT_SECRET = 'jwt-secret';
      process.env.SUPABASE_SERVICE_ROLE_KEY = 'service-role';

      await pglite.exec(`
        CREATE SCHEMA IF NOT EXISTS realtime;
        CREATE TABLE realtime.messages (id TEXT PRIMARY KEY, topic TEXT NOT NULL);
        ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;
      `);

      const diag = await getRealtimeServerDiagnosticsWithRls(db);
      expect(diag.supabaseBroadcastConfigured).toBe(true);
      expect(diag.supabaseClientTokenConfigured).toBe(true);
      expect(diag.rlsStatus).toBe('POLICY_MISSING');
      expect(diag.realtimeSelectPolicyPresent).toBe(false);
      expect(diag.remediationSql).toContain('CREATE POLICY "nitosi_rider_private_realtime_read"');
    } finally {
      await pglite.close();
    }
  });
});

interface FakeSocketInstance {
  url: string;
  readyState: number;
  sent: string[];
  onopen: (() => void) | null;
  onmessage: ((ev: { data: string }) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  closeCalls: Array<{ code?: number; reason?: string }>;
  close: (code?: number, reason?: string) => void;
  send: (data: string) => void;
  triggerOpen: () => void;
  triggerMessage: (payload: unknown) => void;
  triggerClose: (code?: number, reason?: string) => void;
}

describe('Mobile RiderRealtimeClient & Honest OTA Diagnostics', () => {
  type RealtimeClientMod = typeof import('../rider-mobile/src/services/realtimeClient');
  type DiagnosticsMod = typeof import('../rider-mobile/src/lib/diagnostics');

  let realtimeMod: RealtimeClientMod;
  let diagnosticsMod: DiagnosticsMod;
  let sockets: FakeSocketInstance[] = [];
  let mockTokenResponse: Record<string, unknown>;
  let mockAuthToken: string | null = 'rider-session-jwt';

  beforeAll(async () => {
    const stubNativePlugin: Plugin = {
      name: 'stub-rn-expo',
      setup(build) {
        build.onResolve({ filter: /^(react-native|expo-secure-store|expo-web-browser|expo-linking|expo-file-system|expo-updates|better-auth\/react|@better-auth\/expo\/client)$/ }, (args) => ({
          path: args.path,
          namespace: 'stub-native',
        }));

        build.onResolve({ filter: /\/lib\/api$/ }, () => ({
          path: 'stub-api',
          namespace: 'stub-app',
        }));
        build.onResolve({ filter: /\/lib\/authClient$/ }, () => ({
          path: 'stub-auth',
          namespace: 'stub-app',
        }));

        build.onLoad({ filter: /.*/, namespace: 'stub-native' }, (args) => {
          if (args.path === 'expo-updates') {
            return {
              contents: `
                export const isEnabled = true;
                export const isEmbeddedLaunch = true;
                export const isEmergencyLaunch = false;
                export const emergencyLaunchReason = null;
                export const updateId = null;
                export const channel = null;
                export const runtimeVersion = '1.0.0';
                export const checkAutomatically = 'ON_LOAD';
                export const createdAt = null;
              `,
              loader: 'js',
            };
          }
          if (args.path === 'expo-secure-store') {
            return {
              contents: `
                export async function getItemAsync() { return null; }
                export async function setItemAsync() {}
                export async function deleteItemAsync() {}
              `,
              loader: 'js',
            };
          }
          return {
            contents: `
              export const Platform = { OS: 'android' };
              export const maybeCompleteAuthSession = () => {};
              export const createAuthClient = () => ({});
              export const expoClient = () => ({});
              export default {};
            `,
            loader: 'js',
          };
        });

        build.onLoad({ filter: /stub-api/, namespace: 'stub-app' }, () => ({
          contents: `
            export const riderApi = {
              async getRealtimeToken() {
                return await globalThis.__NITOSI_TEST_GET_REALTIME_TOKEN__();
              }
            };
          `,
          loader: 'js',
        }));

        build.onLoad({ filter: /stub-auth/, namespace: 'stub-app' }, () => ({
          contents: `
            export const API_BASE_URL = 'https://rider.nitosi.ng';
            export async function getStoredRiderToken() {
              return await globalThis.__NITOSI_TEST_GET_AUTH_TOKEN__();
            }
          `,
          loader: 'js',
        }));
      },
    };

    const rtBuild = await build({
      entryPoints: [path.resolve(process.cwd(), 'rider-mobile/src/services/realtimeClient.ts')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      plugins: [stubNativePlugin],
      define: {
        'process.env.EXPO_PUBLIC_WS_URL': '""',
        __DEV__: 'false',
      },
      tsconfigRaw: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    });
    const rtUrl = `data:text/javascript;base64,${Buffer.from(rtBuild.outputFiles[0].text, 'utf8').toString('base64')}`;
    realtimeMod = (await import(rtUrl)) as RealtimeClientMod;

    const diagBuild = await build({
      entryPoints: [path.resolve(process.cwd(), 'rider-mobile/src/lib/diagnostics.ts')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'neutral',
      plugins: [stubNativePlugin],
      define: {
        __DEV__: 'false',
      },
      tsconfigRaw: JSON.stringify({ compilerOptions: { strict: true, target: 'ES2022' } }),
    });
    const diagUrl = `data:text/javascript;base64,${Buffer.from(diagBuild.outputFiles[0].text, 'utf8').toString('base64')}`;
    diagnosticsMod = (await import(diagUrl)) as DiagnosticsMod;
  });

  const origWs = globalThis.WebSocket;

  beforeEach(() => {
    sockets = [];
    mockAuthToken = 'rider-session-jwt';
    mockTokenResponse = {
      mode: 'supabase',
      channel: 'rider:rider-1',
      expiresInSeconds: 3600,
      supabaseUrl: 'https://proj.supabase.co',
      supabaseAnonKey: 'anon-secret-key',
      accessToken: 'hs256-jwt-token',
    };

    const g = globalThis as Record<string, unknown>;
    g.__NITOSI_TEST_GET_REALTIME_TOKEN__ = vi.fn(async () => mockTokenResponse);
    g.__NITOSI_TEST_GET_AUTH_TOKEN__ = vi.fn(async () => mockAuthToken);

    class FakeWebSocket {
      static CONNECTING = 0;
      static OPEN = 1;
      static CLOSING = 2;
      static CLOSED = 3;

      url: string;
      readyState = 0;
      sent: string[] = [];
      onopen: (() => void) | null = null;
      onmessage: ((ev: { data: string }) => void) | null = null;
      onclose: ((ev: { code?: number; reason?: string }) => void) | null = null;
      onerror: ((ev: unknown) => void) | null = null;
      closeCalls: Array<{ code?: number; reason?: string }> = [];

      constructor(url: string) {
        this.url = url;
        sockets.push(this);
      }
      send(data: string) {
        this.sent.push(data);
      }
      close(code?: number, reason?: string) {
        this.closeCalls.push({ code, reason });
        this.readyState = 3;
        this.onclose?.({ code: code ?? 1000, reason: reason ?? '' });
      }
      triggerOpen() {
        this.readyState = 1;
        this.onopen?.();
      }
      triggerMessage(payload: unknown) {
        this.onmessage?.({ data: JSON.stringify(payload) });
      }
      triggerClose(code = 1000, reason = '') {
        this.readyState = 3;
        this.onclose?.({ code, reason });
      }
    }

    globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
  });

  afterEach(() => {
    vi.useRealTimers();
    globalThis.WebSocket = origWs;
  });

  it('rejects Vercel URLs in deriveLocalWsUrl, strips secrets in sanitizeWsUrlForLog, and caps exponential backoff', () => {
    expect(
      realtimeMod.deriveLocalWsUrl(
        'wss://nitosi-rider.vercel.app/ws/realtime',
        'https://nitosi-rider.vercel.app',
      ),
    ).toBeNull();
    expect(realtimeMod.deriveLocalWsUrl('', 'https://nitosi-rider.vercel.app')).toBeNull();
    expect(realtimeMod.deriveLocalWsUrl('', 'https://rider.nitosi.ng')).toBeNull();
    expect(
      realtimeMod.deriveLocalWsUrl('wss://rider.nitosi.ng/ws/realtime', 'https://rider.nitosi.ng'),
    ).toBe('wss://rider.nitosi.ng/ws/realtime');
    expect(realtimeMod.deriveLocalWsUrl('', 'http://192.168.1.42:3000')).toBe(
      'ws://192.168.1.42:3000/ws/realtime',
    );
    expect(
      realtimeMod.sanitizeWsUrlForLog(
        'wss://abc.supabase.co/realtime/v1/websocket?apikey=supersecret&vsn=1.0.0',
      ),
    ).toBe('wss://abc.supabase.co/realtime/v1/websocket');
    expect(realtimeMod.computeReconnectDelayMs(0, 0)).toBe(1500);
    expect(realtimeMod.computeReconnectDelayMs(10, 1)).toBe(30_000);
  });

  it('joins private Supabase channel cleanly, forwards broadcast events, and ignores stale replaced sockets', async () => {
    const states: string[] = [];
    const events: Array<{ event: string }> = [];
    const onSubscribed = vi.fn();

    const client = new realtimeMod.RiderRealtimeClient(
      (msg) => events.push(msg),
      () => {},
      onSubscribed,
      (st) => states.push(st),
    );

    await client.connect();
    expect(sockets).toHaveLength(1);
    const s1 = sockets[0]!;
    s1.triggerOpen();
    const joinFrame = JSON.parse(s1.sent[0]!);
    expect(joinFrame).toMatchObject({
      topic: 'realtime:rider:rider-1',
      event: 'phx_join',
      payload: {
        config: { private: true },
        access_token: 'hs256-jwt-token',
      },
    });

    s1.triggerMessage({
      topic: 'realtime:rider:rider-1',
      event: 'phx_reply',
      ref: joinFrame.ref,
      payload: { status: 'ok', response: {} },
    });

    expect(client.getConnectionState()).toBe('CONNECTED');
    expect(states).toContain('CONNECTED');
    expect(onSubscribed).toHaveBeenCalledTimes(1);

    // Broadcast delivery
    s1.triggerMessage({
      topic: 'realtime:rider:rider-1',
      event: 'broadcast',
      payload: {
        payload: {
          channel: 'rider:rider-1',
          event: 'offer:new',
          data: { orderId: 'ord-99' },
          timestamp: '2026-12-11T00:00:00.000Z',
        },
      },
    });
    expect(events).toHaveLength(1);
    expect(events[0]?.event).toBe('offer:new');

    client.disconnect();
    expect(client.getConnectionState()).toBe('DISCONNECTED');
  });

  it('breaks infinite Unauthorized reconnect loops after 1 refresh retry and respects 5m cooldown until manual reset', async () => {
    vi.useFakeTimers();
    const states: string[] = [];
    const client = new realtimeMod.RiderRealtimeClient(
      () => {},
      () => {},
      undefined,
      (st) => states.push(st),
    );

    // Attempt 1 -> Unauthorized -> single retry at 2000ms
    await client.connect();
    expect(sockets).toHaveLength(1);
    const s1 = sockets[0]!;
    s1.triggerOpen();
    const ref1 = JSON.parse(s1.sent[0]!).ref;
    s1.triggerMessage({
      topic: 'realtime:rider:rider-1',
      event: 'phx_reply',
      ref: ref1,
      payload: {
        status: 'error',
        response: { reason: 'Unauthorized: You do not have permissions to read from this Channel topic: rider:rider-1' },
      },
    });
    expect(client.getConnectionState()).toBe('AUTHENTICATION_FAILED');

    // Advancing 1000ms should NOT reconnect yet
    await vi.advanceTimersByTimeAsync(1000);
    expect(sockets).toHaveLength(1);

    // Advancing past 2000ms triggers the 1 allowed retry
    await vi.advanceTimersByTimeAsync(1200);
    expect(sockets).toHaveLength(2);
    const s2 = sockets[1]!;
    s2.triggerOpen();
    const ref2 = JSON.parse(s2.sent[0]!).ref;
    s2.triggerMessage({
      topic: 'realtime:rider:rider-1',
      event: 'phx_reply',
      ref: ref2,
      payload: {
        status: 'error',
        response: { reason: 'Unauthorized: You do not have permissions to read from this Channel topic: rider:rider-1' },
      },
    });
    expect(client.getConnectionState()).toBe('AUTHENTICATION_FAILED');

    // Auto reconnectIfNeeded() during cooldown MUST NOT open new sockets; advancing 30s must NOT reconnect
    client.reconnectIfNeeded();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(sockets).toHaveLength(2);

    // Explicit manual reconnect resets cooldown and opens socket #3
    client.reconnectIfNeeded({ manual: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(sockets).toHaveLength(3);

    // Stale closed socket #1 firing onclose late must NOT alter socket #3
    s3ConnectOk(sockets[2]!, client);
    s1.onclose?.({ code: 1000, reason: 'late close' });
    expect(client.getConnectionState()).toBe('CONNECTED');

    client.disconnect();
  });

  function s3ConnectOk(socket: FakeSocketInstance, client: { getConnectionState: () => string }) {
    socket.triggerOpen();
    const ref = JSON.parse(socket.sent[0]!).ref;
    socket.triggerMessage({
      topic: 'realtime:rider:rider-1',
      event: 'phx_reply',
      ref,
      payload: { status: 'ok', response: {} },
    });
    expect(client.getConnectionState()).toBe('CONNECTED');
  }

  it('diagnostics.ts reads honest null channel/updateId for embedded APKs instead of faking production OTA status', () => {
    const snap = diagnosticsMod.getMobileRuntimeSnapshot();
    expect(snap.otaEnabled).toBe(true);
    expect(snap.isEmbeddedLaunch).toBe(true);
    expect(snap.updateChannel).toBeNull();
    expect(snap.updateId).toBeNull();
    expect(snap.runtimeVersion).toBe('1.0.0');
    expect(snap.otaCheckStatus).toBe('idle');
  });
});
