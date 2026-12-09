import crypto from 'node:crypto';
import type { Server as HttpServer } from 'node:http';
import type { Response } from 'express';
import { WebSocketServer, WebSocket } from 'ws';
import { getDb } from '../db/client';
import { loadAuthUserById, verifyAuthToken } from '../middleware/auth';
import { emitStructuredLog } from '../middleware/requestLogger';
import type { AuthUser } from '../../shared/types';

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

/**
 * Publishes an authorized event to private WebSocket/SSE subscribers and optionally
 * forwards to Supabase Realtime Broadcast when SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY are configured.
 */
export function publishRealtimeEvent(
  channel: RealtimeChannel,
  event: string,
  data: Record<string, unknown>,
): void {
  const payload: RealtimeEventPayload = {
    channel,
    event,
    data,
    timestamp: new Date().toISOString(),
  };
  const serialized = JSON.stringify(payload);

  for (const client of sseClients) {
    if (client.channels.has(channel)) {
      try {
        client.res.write(`event: ${event}\ndata: ${serialized}\n\n`);
      } catch {
        sseClients.delete(client);
      }
    }
  }

  for (const client of wsClients) {
    if (client.channels.has(channel) && client.ws.readyState === WebSocket.OPEN) {
      try {
        client.ws.send(serialized);
      } catch {
        wsClients.delete(client);
      }
    }
  }

  // Forward to Supabase Realtime Broadcast REST API when configured in production
  const supabaseUrl = process.env.SUPABASE_URL?.trim();
  const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (supabaseUrl && serviceRoleKey) {
    fetch(`${supabaseUrl.replace(/\/$/, '')}/realtime/v1/api/broadcast`, {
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
    }).catch((err) => {
      emitStructuredLog('warn', 'supabase_realtime_broadcast_failed', {
        channel,
        event,
        message: err instanceof Error ? err.message : String(err),
      });
    });
  }
}

export function attachRealtimeWebSocketServer(httpServer: HttpServer): WebSocketServer {
  const wss = new WebSocketServer({ server: httpServer, path: '/ws/realtime' });

  wss.on('connection', async (ws, req) => {
    try {
      const url = new URL(req.url || '/ws/realtime', 'http://localhost');
      const token =
        url.searchParams.get('token')?.trim() ||
        (req.headers.authorization?.startsWith('Bearer ')
          ? req.headers.authorization.slice('Bearer '.length).trim()
          : '');

      if (!token) {
        ws.close(4401, 'Authentication token required');
        return;
      }

      const payload = await verifyAuthToken(token);
      if (!payload) {
        ws.close(4401, 'Invalid or expired session token');
        return;
      }

      const user = await loadAuthUserById(payload.sub);
      if (!user) {
        ws.close(4403, 'User account unavailable');
        return;
      }

      const client: WsClient = {
        ws,
        user,
        channels: new Set<RealtimeChannel>(),
      };

      // Auto-subscribe to authorized default channel
      if (user.role === 'ADMIN') {
        client.channels.add('ops:dispatch');
      } else if (user.role === 'RIDER') {
        const db = getDb();
        const rider = await db.queryOne<{ id: string }>(
          'SELECT id FROM rider_profiles WHERE user_id = $1 LIMIT 1',
          [user.id],
        );
        if (rider) {
          client.channels.add(`rider:${rider.id}`);
        }
      }

      wsClients.add(client);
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
          if (msg.action === 'subscribe' && typeof msg.channel === 'string') {
            const allowed = await canSubscribeToChannel(user, msg.channel);
            if (allowed) {
              client.channels.add(msg.channel as RealtimeChannel);
              ws.send(
                JSON.stringify({
                  channel: msg.channel,
                  event: 'subscribed',
                  data: { ok: true },
                  timestamp: new Date().toISOString(),
                }),
              );
            } else {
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

      ws.on('close', () => {
        wsClients.delete(client);
      });
    } catch {
      ws.close(1011, 'Realtime initialization error');
    }
  });

  return wss;
}
