import crypto from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { Response } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { getAllowedCorsOrigins, isTrustedOriginHost } from '../config/env';
import { getDb } from '../db/client';
import { loadAuthUserById, verifyAuthToken } from '../middleware/auth';
import { emitStructuredLog } from '../middleware/requestLogger';
import type { AuthUser, RealtimeServerDiagnostics } from '../../shared/types';

export type RealtimeChannel =
  | `rider:${string}`
  | `order:${string}`
  | 'ops:dispatch';

export interface RealtimeEventPayload {
  channel: RealtimeChannel;
  event: string;
  data: Record<string, unknown>;
  timestamp: string;
}

export interface RiderRealtimeTokenResponse {
  mode: 'supabase' | 'ws';
  channel: `rider:${string}`;
  expiresInSeconds: number;
  supabaseUrl?: string;
  supabaseAnonKey?: string;
  accessToken?: string;
}

export const REALTIME_RLS_REMEDIATION_SQL = `-- Run in Supabase Dashboard -> SQL Editor (as postgres / project owner)
DROP POLICY IF EXISTS "nitosi_rider_private_realtime_read" ON realtime.messages;
CREATE POLICY "nitosi_rider_private_realtime_read"
  ON realtime.messages
  FOR SELECT
  TO authenticated
  USING (
    realtime.topic() = ('rider:' || COALESCE(auth.jwt() ->> 'rider_id', ''))
  );`;

export function getRealtimeServerDiagnostics(): RealtimeServerDiagnostics {
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY?.trim();
  const supabaseJwtSecret = process.env.SUPABASE_JWT_SECRET?.trim();
  const supabaseServiceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();

  const missingClientTokenVars: string[] = [];
  if (!supabaseUrl) missingClientTokenVars.push('SUPABASE_URL');
  if (!supabaseAnonKey) missingClientTokenVars.push('SUPABASE_ANON_KEY');
  if (!supabaseJwtSecret) missingClientTokenVars.push('SUPABASE_JWT_SECRET');

  const missingBroadcastVars: string[] = [];
  if (!supabaseUrl) missingBroadcastVars.push('SUPABASE_URL');
  if (!supabaseServiceRoleKey) missingBroadcastVars.push('SUPABASE_SERVICE_ROLE_KEY');

  return {
    supabaseBroadcastConfigured: missingBroadcastVars.length === 0,
    supabaseClientTokenConfigured: missingClientTokenVars.length === 0,
    missingBroadcastVars,
    missingClientTokenVars,
  };
}

export async function inspectSupabaseRealtimeRls(
  executor?: Pick<ReturnType<typeof getDb>, 'query' | 'queryOne'>,
): Promise<Pick<
  RealtimeServerDiagnostics,
  | 'realtimeMessagesTableExists'
  | 'realtimeMessagesRlsEnabled'
  | 'realtimeSelectPolicyPresent'
  | 'realtimePolicyNames'
  | 'rlsStatus'
  | 'remediationSql'
>> {
  try {
    const db = executor ?? getDb();
    const tbl = await db.queryOne<{ relrowsecurity: boolean }>(
      `SELECT c.relrowsecurity
       FROM pg_class c
       JOIN pg_namespace n ON n.oid = c.relnamespace
       WHERE n.nspname = 'realtime'
         AND c.relname = 'messages'
       LIMIT 1`,
    );

    if (!tbl) {
      return {
        realtimeMessagesTableExists: false,
        realtimeMessagesRlsEnabled: null,
        realtimeSelectPolicyPresent: false,
        realtimePolicyNames: [],
        rlsStatus: 'NOT_APPLICABLE',
        remediationSql: null,
      };
    }

    const rlsEnabled = Boolean(tbl.relrowsecurity);
    const policiesRes = await db.query<{
      policyname: string;
      cmd: string;
      roles: string[] | string;
    }>(
      `SELECT policyname, cmd, roles
       FROM pg_policies
       WHERE schemaname = 'realtime'
         AND tablename = 'messages'`,
    );

    const matchingPolicies = policiesRes.rows.filter((p) => {
      const cmd = String(p.cmd || '').toUpperCase();
      if (cmd !== 'SELECT' && cmd !== 'ALL') return false;
      const rolesList = Array.isArray(p.roles)
        ? p.roles.map((r) => String(r).toLowerCase())
        : String(p.roles || '')
            .replace(/^\{|\}$/g, '')
            .split(',')
            .map((r) => r.trim().toLowerCase())
            .filter(Boolean);
      return rolesList.includes('authenticated') || rolesList.includes('public');
    });

    const policyNames = matchingPolicies.map((p) => String(p.policyname));
    const selectPolicyPresent = policyNames.length > 0;

    if (!rlsEnabled) {
      return {
        realtimeMessagesTableExists: true,
        realtimeMessagesRlsEnabled: false,
        realtimeSelectPolicyPresent: selectPolicyPresent,
        realtimePolicyNames: policyNames,
        rlsStatus: 'RLS_DISABLED',
        remediationSql: `ALTER TABLE realtime.messages ENABLE ROW LEVEL SECURITY;\n${REALTIME_RLS_REMEDIATION_SQL}`,
      };
    }

    if (!selectPolicyPresent) {
      return {
        realtimeMessagesTableExists: true,
        realtimeMessagesRlsEnabled: true,
        realtimeSelectPolicyPresent: false,
        realtimePolicyNames: [],
        rlsStatus: 'POLICY_MISSING',
        remediationSql: REALTIME_RLS_REMEDIATION_SQL,
      };
    }

    return {
      realtimeMessagesTableExists: true,
      realtimeMessagesRlsEnabled: true,
      realtimeSelectPolicyPresent: true,
      realtimePolicyNames: policyNames,
      rlsStatus: 'READY',
      remediationSql: null,
    };
  } catch {
    return {
      realtimeMessagesTableExists: false,
      realtimeMessagesRlsEnabled: null,
      realtimeSelectPolicyPresent: false,
      realtimePolicyNames: [],
      rlsStatus: 'UNVERIFIED',
      remediationSql: null,
    };
  }
}

export async function getRealtimeServerDiagnosticsWithRls(
  executor?: Pick<ReturnType<typeof getDb>, 'query' | 'queryOne'>,
): Promise<RealtimeServerDiagnostics> {
  const base = getRealtimeServerDiagnostics();
  const rls = await inspectSupabaseRealtimeRls(executor);
  return {
    ...base,
    ...rls,
  };
}

/**
 * Mints a short-lived HS256 JWT scoped strictly to an approved rider's private channel
 * (`rider:{riderId}`) when Supabase Realtime credentials are configured, or returns a
 * signed-session WebSocket fallback descriptor for local/self-hosted development.
 */
export function issueRiderSupabaseRealtimeToken(
  userId: string,
  riderId: string,
): RiderRealtimeTokenResponse {
  const channel: `rider:${string}` = `rider:${riderId}`;
  const expiresInSeconds = 3600;
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const supabaseAnonKey = process.env.SUPABASE_ANON_KEY?.trim();
  const supabaseJwtSecret = process.env.SUPABASE_JWT_SECRET?.trim();

  if (!supabaseUrl || !supabaseAnonKey || !supabaseJwtSecret) {
    return {
      mode: 'ws',
      channel,
      expiresInSeconds,
    };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  const headerB64 = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString('base64url');
  const payloadB64 = Buffer.from(
    JSON.stringify({
      sub: userId,
      role: 'authenticated',
      aud: 'authenticated',
      rider_id: riderId,
      nitosi_role: 'RIDER',
      iat: nowSec,
      exp: nowSec + expiresInSeconds,
    }),
    'utf8',
  ).toString('base64url');

  const sig = crypto
    .createHmac('sha256', supabaseJwtSecret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64url');

  return {
    mode: 'supabase',
    channel,
    expiresInSeconds,
    supabaseUrl: supabaseUrl.replace(/\/+$/, ''),
    supabaseAnonKey,
    accessToken: `${headerB64}.${payloadB64}.${sig}`,
  };
}

interface SseClient {
  id: string;
  channels: Set<RealtimeChannel>;
  res: Response;
}

interface WsClient {
  ws: WebSocket;
  user: AuthUser;
  channels: Set<RealtimeChannel>;
}

const sseClients = new Set<SseClient>();
const wsClients = new Set<WsClient>();

/**
 * Verifies channel authorization strictly on the server:
 * - `ops:dispatch`: ADMIN only
 * - `rider:{riderId}`: ADMIN or the authenticated rider owning that riderId
 * - `order:{orderId}`: ADMIN, owning customer, owning merchant org, or currently assigned rider
 */
export async function canSubscribeToChannel(user: AuthUser, channel: string): Promise<boolean> {
  if (channel === 'ops:dispatch') {
    return user.role === 'ADMIN';
  }
  if (channel.startsWith('rider:')) {
    if (user.role === 'ADMIN') return true;
    if (user.role !== 'RIDER') return false;
    const targetRiderId = channel.slice('rider:'.length);
    const db = getDb();
    const row = await db.queryOne<{ id: string }>(
      'SELECT id FROM rider_profiles WHERE id = $1 AND user_id = $2 LIMIT 1',
      [targetRiderId, user.id],
    );
    return Boolean(row);
  }
  if (channel.startsWith('order:')) {
    if (user.role === 'ADMIN') return true;
    const orderId = channel.slice('order:'.length);
    const db = getDb();
    const row = await db.queryOne<{
      customer_id: string;
      organisation_id: string;
      rider_user_id: string | null;
    }>(
      `SELECT o.customer_id, b.organisation_id, rp.user_id AS rider_user_id
       FROM orders o
       JOIN businesses b ON b.id = o.business_id
       LEFT JOIN delivery_requests dr ON dr.order_id = o.id
       LEFT JOIN rider_profiles rp ON rp.id = dr.rider_id
       WHERE o.id = $1
       LIMIT 1`,
      [orderId],
    );
    if (!row) return false;
    if (user.role === 'CUSTOMER') return row.customer_id === user.id;
    if (user.role === 'MERCHANT_OWNER' || user.role === 'MERCHANT_STAFF') {
      return Boolean(user.organisationId && row.organisation_id === user.organisationId);
    }
    if (user.role === 'RIDER') {
      return row.rider_user_id === user.id;
    }
    return false;
  }
  return false;
}

export function registerSseClient(client: SseClient): () => void {
  sseClients.add(client);
  return () => {
    sseClients.delete(client);
  };
}

const inFlightBroadcasts = new Set<Promise<boolean>>();

/**
 * Waits for any pending Supabase Realtime Broadcast HTTP dispatches to complete before
 * serverless functions freeze or exit.
 */
export async function flushRealtimeBroadcasts(timeoutMs = 2_500): Promise<void> {
  if (inFlightBroadcasts.size === 0) return;
  const pending = Array.from(inFlightBroadcasts);
  await Promise.race([
    Promise.allSettled(pending),
    new Promise<void>((resolve) => setTimeout(resolve, timeoutMs)),
  ]);
}

/**
 * Publishes an authorized event to private WebSocket/SSE subscribers and forwards
 * to Supabase Realtime Broadcast when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are configured.
 * Returns true if local or remote realtime delivery succeeded without transport error.
 */
export function publishRealtimeEvent(
  channel: RealtimeChannel,
  event: string,
  data: Record<string, unknown>,
): Promise<boolean> {
  const payload: RealtimeEventPayload = {
    channel,
    event,
    data,
    timestamp: new Date().toISOString(),
  };
  const serialized = JSON.stringify(payload);
  let localSubscribersReached = 0;

  for (const client of sseClients) {
    if (client.channels.has(channel)) {
      try {
        client.res.write(`event: ${event}\ndata: ${serialized}\n\n`);
        localSubscribersReached += 1;
      } catch {
        sseClients.delete(client);
      }
    }
  }

  for (const client of wsClients) {
    if (client.channels.has(channel) && client.ws.readyState === WebSocket.OPEN) {
      try {
        client.ws.send(serialized);
        localSubscribersReached += 1;
      } catch {
        wsClients.delete(client);
      }
    }
  }

  const isDispatchEvent =
    event.startsWith('offer:') || event.startsWith('dispatch:') || event.startsWith('delivery:');

  // Forward to Supabase Realtime Broadcast REST API when configured in production
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (supabaseUrl && serviceRoleKey) {
    const reqPromise = (async (): Promise<boolean> => {
      try {
        const res = await fetch(`${supabaseUrl.replace(/\/$/, '')}/realtime/v1/api/broadcast`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            apikey: serviceRoleKey,
            Authorization: `Bearer ${serviceRoleKey}`,
          },
          body: JSON.stringify({
            messages: [
              {
                topic: channel,
                event,
                payload,
                private: true,
              },
            ],
          }),
        });

        if (!res.ok) {
          const responseSnippet = (await res.text().catch(() => '')).slice(0, 200);
          emitStructuredLog('warn', 'dispatch_realtime_broadcast_http_error', {
            tag: '[DISPATCH]',
            message: `[DISPATCH] Realtime event publish failed for ${channel} (${event})`,
            channel,
            event,
            httpStatus: res.status,
            responseSnippet,
            localSubscribersReached,
          });
          return localSubscribersReached > 0;
        }

        if (isDispatchEvent) {
          emitStructuredLog('info', 'dispatch_realtime_event_published', {
            tag: '[DISPATCH]',
            message: `[DISPATCH] Realtime event published to ${channel} (${event})`,
            channel,
            event,
            transport: 'supabase_broadcast',
            localSubscribersReached,
            orderId: typeof data.orderId === 'string' ? data.orderId : (data.offer as { orderId?: string } | undefined)?.orderId,
            offerId: typeof data.offerId === 'string' ? data.offerId : (data.offer as { id?: string } | undefined)?.id,
          });
        }
        return true;
      } catch (err) {
        emitStructuredLog('warn', 'supabase_realtime_broadcast_failed', {
          tag: '[DISPATCH]',
          message: `[DISPATCH] Realtime event publish error for ${channel} (${event})`,
          channel,
          event,
          errorMessage: err instanceof Error ? err.message : String(err),
          localSubscribersReached,
        });
        return localSubscribersReached > 0;
      }
    })();

    inFlightBroadcasts.add(reqPromise);
    reqPromise.finally(() => {
      inFlightBroadcasts.delete(reqPromise);
    });
    return reqPromise;
  }

  if (isDispatchEvent) {
    emitStructuredLog('info', 'dispatch_realtime_event_published', {
      tag: '[DISPATCH]',
      message: `[DISPATCH] Realtime event published locally on ${channel} (${event})`,
      channel,
      event,
      transport: localSubscribersReached > 0 ? 'local_ws_sse' : 'no_active_local_socket_api_poll_fallback',
      localSubscribersReached,
      orderId: typeof data.orderId === 'string' ? data.orderId : (data.offer as { orderId?: string } | undefined)?.orderId,
      offerId: typeof data.offerId === 'string' ? data.offerId : (data.offer as { id?: string } | undefined)?.id,
    });
  }

  return Promise.resolve(true);
}

export function attachRealtimeWebSocketServer(httpServer: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws/realtime' });
  const heartbeatInterval = setInterval(() => {
    for (const socket of wss.clients) {
      const tracked = socket as WebSocket & { __nitosiIsAlive?: boolean };
      if (tracked.__nitosiIsAlive === false) {
        emitStructuredLog('warn', 'ws_client_heartbeat_timeout', {
          tag: '[WS]',
          message: '[WS] Terminating unresponsive WebSocket client (missed pong)',
        });
        socket.terminate();
        continue;
      }
      tracked.__nitosiIsAlive = false;
      try {
        socket.ping();
      } catch {
        // ignore ping write race
      }
    }
  }, 25_000);

  const maybeUnref = (heartbeatInterval as unknown as { unref?: () => void }).unref;
  if (typeof maybeUnref === 'function') {
    maybeUnref.call(heartbeatInterval);
  }

  wss.on('close', () => {
    clearInterval(heartbeatInterval);
  });

  wss.on('connection', async (ws, req) => {
    const connectedAtMs = Date.now();
    const connectionId = crypto.randomUUID().slice(0, 8);
    const trackedWs = ws as WebSocket & { __nitosiIsAlive?: boolean };
    trackedWs.__nitosiIsAlive = true;

    ws.on('pong', () => {
      trackedWs.__nitosiIsAlive = true;
    });

    ws.on('error', (err) => {
      emitStructuredLog('warn', 'ws_socket_error', {
        tag: '[WS]',
        message: `[WS] Socket error on connection ${connectionId}: ${err.message}`,
        connectionId,
      });
    });

    try {
      const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
      if (originHeader) {
        let originAllowed = false;
        try {
          const parsedOrigin = new URL(originHeader);
          const allowed = new Set(getAllowedCorsOrigins());
          if (allowed.has(parsedOrigin.origin)) {
            originAllowed = true;
          } else {
            const reqHost = (
              (typeof req.headers['x-forwarded-host'] === 'string'
                ? req.headers['x-forwarded-host'].split(',')[0]?.trim()
                : null) ||
              req.headers.host ||
              ''
            ).toLowerCase();
            if (reqHost && parsedOrigin.host.toLowerCase() === reqHost && isTrustedOriginHost(reqHost)) {
              originAllowed = true;
            }
          }
        } catch {
          originAllowed = false;
        }
        if (!originAllowed) {
          emitStructuredLog('warn', 'ws_untrusted_origin', {
            tag: '[WS]',
            message: `[WS] Rejected connection ${connectionId}: untrusted Origin (4403)`,
            connectionId,
            origin: originHeader,
            closeCode: 4403,
          });
          ws.close(4403, 'Untrusted origin');
          return;
        }
      }

      const url = new URL(req.url || '/ws/realtime', 'http://localhost');
      let cookieToken = '';
      if (typeof req.headers.cookie === 'string' && req.headers.cookie.includes('nitosi_session=')) {
        for (const part of req.headers.cookie.split(';')) {
          const idx = part.indexOf('=');
          if (idx > 0 && part.slice(0, idx).trim() === 'nitosi_session') {
            try {
              cookieToken = decodeURIComponent(part.slice(idx + 1).trim());
            } catch {
              cookieToken = part.slice(idx + 1).trim();
            }
            break;
          }
        }
      }
      const token =
        url.searchParams.get('token')?.trim() ||
        (req.headers.authorization?.startsWith('Bearer ')
          ? req.headers.authorization.slice('Bearer '.length).trim()
          : '') ||
        cookieToken;

      emitStructuredLog('info', 'ws_connection_attempt', {
        tag: '[WS]',
        message: `[WS] Incoming /ws/realtime handshake ${connectionId}`,
        connectionId,
        hasToken: Boolean(token),
      });

      if (!token) {
        emitStructuredLog('warn', 'ws_auth_missing_token', {
          tag: '[WS]',
          message: `[WS] Rejected connection ${connectionId}: missing auth token (4401)`,
          connectionId,
          closeCode: 4401,
        });
        ws.close(4401, 'Authentication token required');
        return;
      }

      const payload = await verifyAuthToken(token);
      if (!payload) {
        emitStructuredLog('warn', 'ws_auth_invalid_token', {
          tag: '[WS]',
          message: `[WS] Rejected connection ${connectionId}: invalid or expired session token (4401)`,
          connectionId,
          closeCode: 4401,
        });
        ws.close(4401, 'Invalid or expired session token');
        return;
      }

      const user = await loadAuthUserById(payload.sub);
      if (!user) {
        emitStructuredLog('warn', 'ws_auth_user_unavailable', {
          tag: '[WS]',
          message: `[WS] Rejected connection ${connectionId}: user unavailable (4403)`,
          connectionId,
          userId: payload.sub,
          closeCode: 4403,
        });
        ws.close(4403, 'User account unavailable');
        return;
      }

      const client: WsClient = {
        ws,
        user,
        channels: new Set<RealtimeChannel>(),
      };

      // Auto-subscribe to authorized default channel
      let riderId: string | null = null;
      if (user.role === 'ADMIN') {
        client.channels.add('ops:dispatch');
      } else if (user.role === 'RIDER') {
        const db = getDb();
        const rider = await db.queryOne<{ id: string }>(
          'SELECT id FROM rider_profiles WHERE user_id = $1 LIMIT 1',
          [user.id],
        );
        if (rider) {
          riderId = rider.id;
          client.channels.add(`rider:${rider.id}`);
        }
      }

      wsClients.add(client);
      emitStructuredLog('info', 'ws_client_connected', {
        tag: '[WS]',
        message: `[WS] Authenticated ${user.role} socket ${connectionId}`,
        connectionId,
        userId: user.id,
        riderId,
        subscribedChannels: Array.from(client.channels),
      });

      ws.send(
        JSON.stringify({
          channel: 'system',
          event: 'connected',
          data: { subscribedChannels: Array.from(client.channels) },
          timestamp: new Date().toISOString(),
        }),
      );

      ws.on('message', async (raw) => {
        try {
          const msg = JSON.parse(raw.toString('utf8')) as { action?: string; channel?: string };
          if (msg.action === 'ping') {
            ws.send(
              JSON.stringify({
                channel: 'system',
                event: 'pong',
                data: {},
                timestamp: new Date().toISOString(),
              }),
            );
            return;
          }
          if (msg.action === 'subscribe' && typeof msg.channel === 'string') {
            const allowed = await canSubscribeToChannel(user, msg.channel);
            if (allowed) {
              client.channels.add(msg.channel as RealtimeChannel);
              emitStructuredLog('info', 'ws_channel_subscribed', {
                tag: '[WS]',
                message: `[WS] Subscribed ${connectionId} to ${msg.channel}`,
                connectionId,
                userId: user.id,
                channel: msg.channel,
              });
              ws.send(
                JSON.stringify({
                  channel: msg.channel,
                  event: 'subscribed',
                  data: { ok: true },
                  timestamp: new Date().toISOString(),
                }),
              );
            } else {
              emitStructuredLog('warn', 'ws_channel_denied', {
                tag: '[WS]',
                message: `[WS] Denied ${connectionId} subscription to ${msg.channel}`,
                connectionId,
                userId: user.id,
                channel: msg.channel,
              });
              ws.send(
                JSON.stringify({
                  channel: msg.channel,
                  event: 'subscription_denied',
                  data: { error: 'Not authorized for this private channel' },
                  timestamp: new Date().toISOString(),
                }),
              );
            }
          }
        } catch {
          // Ignore malformed client messages
        }
      });

      ws.on('close', (code, reasonBuf) => {
        wsClients.delete(client);
        const reason = reasonBuf ? reasonBuf.toString('utf8') : '';
        emitStructuredLog('info', 'ws_client_closed', {
          tag: '[WS]',
          message: `[WS] Closed connection ${connectionId} (code=${code})`,
          connectionId,
          userId: user.id,
          riderId,
          closeCode: code,
          closeReason: reason || undefined,
          durationMs: Date.now() - connectedAtMs,
        });
      });
    } catch (err) {
      emitStructuredLog('error', 'ws_initialization_error', {
        tag: '[WS]',
        message: `[WS] Realtime initialization error on ${connectionId}: ${err instanceof Error ? err.message : String(err)}`,
        connectionId,
      });
      ws.close(1011, 'Realtime initialization error');
    }
  });

  return wss;
}
