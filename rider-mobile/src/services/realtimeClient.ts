import { riderApi } from '../lib/api';
import { API_BASE_URL, getStoredRiderToken } from '../lib/authClient';
import { logMobileDiagnostic, recordMobileRealtimeStatus } from '../lib/diagnostics';
import type { RiderRealtimeTokenResponse } from '../types';

export interface RealtimeMessage {
  channel: string;
  event: string;
  data: Record<string, unknown>;
  timestamp: string;
}

const EXPLICIT_WS_URL = process.env.EXPO_PUBLIC_WS_URL?.replace(/\/$/, '') || '';

function deriveLocalWsUrl(): string | null {
  if (EXPLICIT_WS_URL) return EXPLICIT_WS_URL;
  // Only attempt raw /ws/realtime against non-serverless local/LAN HTTP servers
  if (/^http:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|10\.)/i.test(API_BASE_URL)) {
    return `${API_BASE_URL.replace(/^http:/i, 'ws:')}/ws/realtime`;
  }
  return null;
}

export class RiderRealtimeClient {
  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private tokenRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private phxRefCounter = 0;
  private stopped = false;
  private connected = false;
  private connecting = false;
  private activeSupabaseTopic: string | null = null;

  constructor(
    private readonly onEvent: (msg: RealtimeMessage) => void,
    private readonly onConnectionChange: (connected: boolean) => void,
    private readonly onSubscribedOrReconnected?: () => void,
  ) {}

  private nextRef(): string {
    this.phxRefCounter += 1;
    return String(this.phxRefCounter);
  }

  private clearSocketTimers(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.tokenRefreshTimer) {
      clearTimeout(this.tokenRefreshTimer);
      this.tokenRefreshTimer = null;
    }
  }

  private setConnected(value: boolean): void {
    if (this.connected !== value) {
      this.connected = value;
    }
    this.onConnectionChange(value);
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(20_000, 1_500 * Math.pow(2, this.reconnectAttempt));
    this.reconnectAttempt += 1;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {});
    }, delay);
  }

  reconnectIfNeeded(): void {
    if (this.stopped || this.connected || this.connecting) return;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.reconnectAttempt = 0;
    this.connect().catch(() => {});
  }

  async connect(): Promise<void> {
    if (this.stopped || this.connecting) return;
    this.connecting = true;

    try {
      const authToken = await getStoredRiderToken();
      if (!authToken) {
        this.setConnected(false);
        return;
      }

      if (this.ws) {
        try {
          this.ws.close();
        } catch {
          // ignore
        }
        this.ws = null;
      }
      this.clearSocketTimers();
      this.activeSupabaseTopic = null;

      let tokenInfo: RiderRealtimeTokenResponse;
      try {
        recordMobileRealtimeStatus('negotiating', 'fetching_token');
        tokenInfo = await riderApi.getRealtimeToken();
      } catch (err) {
        recordMobileRealtimeStatus('unknown', 'token_error');
        logMobileDiagnostic({
          level: 'warn',
          category: 'REALTIME',
          event: 'realtime_token_failed',
          message: err instanceof Error ? `Realtime token fetch failed: ${err.message}` : 'Realtime token fetch failed.',
        });
        this.setConnected(false);
        this.scheduleReconnect();
        return;
      }

      if (this.stopped) return;

      if (
        tokenInfo.mode === 'supabase' &&
        tokenInfo.supabaseUrl &&
        tokenInfo.supabaseAnonKey &&
        tokenInfo.accessToken
      ) {
        recordMobileRealtimeStatus('supabase', 'connecting');
        logMobileDiagnostic({
          level: 'info',
          category: 'REALTIME',
          event: 'realtime_connecting_supabase',
          message: `Connecting to Supabase Realtime channel ${tokenInfo.channel}`,
          skipRemote: true,
        });
        this.connectSupabasePhoenix(tokenInfo);
        return;
      }

      // Development / self-hosted Node WebSocket fallback
      const localWsUrl = deriveLocalWsUrl();
      if (!localWsUrl) {
        // Serverless deployment without Supabase Realtime credentials -> fast polling handles updates cleanly
        recordMobileRealtimeStatus('polling', 'polling_fallback');
        logMobileDiagnostic({
          level: 'warn',
          category: 'REALTIME',
          event: 'realtime_polling_fallback',
          message: `Realtime token mode=${tokenInfo.mode} — WebSocket disabled, using 6s HTTP polling`,
          details: { mode: tokenInfo.mode },
        });
        this.setConnected(false);
        return;
      }
      recordMobileRealtimeStatus('local_ws', 'connecting');
      this.connectLocalWebSocket(localWsUrl, authToken);
    } finally {
      this.connecting = false;
    }
  }

  private connectSupabasePhoenix(tokenInfo: RiderRealtimeTokenResponse): void {
    const wsBase = tokenInfo.supabaseUrl!.replace(/^http/i, 'ws').replace(/\/+$/, '');
    const wsUrl = `${wsBase}/realtime/v1/websocket?apikey=${encodeURIComponent(
      tokenInfo.supabaseAnonKey!,
    )}&vsn=1.0.0`;
    const phoenixTopic = tokenInfo.channel.startsWith('realtime:')
      ? tokenInfo.channel
      : `realtime:${tokenInfo.channel}`;
    const joinRef = this.nextRef();

    const socket = new WebSocket(wsUrl);
    this.ws = socket;
    this.activeSupabaseTopic = phoenixTopic;

    socket.onopen = () => {
      if (this.stopped || this.ws !== socket) return;
      // Join the rider's private RLS-protected channel using the minted rider_id JWT
      socket.send(
        JSON.stringify({
          topic: phoenixTopic,
          event: 'phx_join',
          payload: {
            config: {
              broadcast: { ack: false, self: false },
              presence: { key: '' },
              private: true,
            },
            access_token: tokenInfo.accessToken,
          },
          ref: joinRef,
        }),
      );

      // Phoenix requires a periodic heartbeat every ~25s to keep the socket open
      this.heartbeatTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.send(
            JSON.stringify({
              topic: 'phoenix',
              event: 'heartbeat',
              payload: {},
              ref: this.nextRef(),
            }),
          );
        }
      }, 25_000);

      // Refresh JWT before expiry
      const refreshAfterMs = Math.max(300, (tokenInfo.expiresInSeconds || 3600) - 300) * 1000;
      this.tokenRefreshTimer = setTimeout(async () => {
        if (this.stopped || this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        try {
          const fresh = await riderApi.getRealtimeToken();
          if (fresh.accessToken && socket.readyState === WebSocket.OPEN && this.activeSupabaseTopic) {
            socket.send(
              JSON.stringify({
                topic: this.activeSupabaseTopic,
                event: 'access_token',
                payload: { access_token: fresh.accessToken },
                ref: this.nextRef(),
              }),
            );
          }
        } catch {
          // Socket close/reconnect will recover cleanly
        }
      }, refreshAfterMs);
    };

    socket.onmessage = (event) => {
      try {
        const frame = JSON.parse(String(event.data)) as {
          topic?: string;
          event?: string;
          ref?: string;
          payload?: Record<string, unknown>;
        };

        if (frame.event === 'phx_reply' && frame.ref === joinRef) {
          const status = frame.payload?.status;
          if (status === 'ok') {
            this.reconnectAttempt = 0;
            this.setConnected(true);
            recordMobileRealtimeStatus('supabase', 'connected');
            logMobileDiagnostic({
              level: 'info',
              category: 'REALTIME',
              event: 'realtime_supabase_joined',
              message: `Joined private Supabase channel ${phoenixTopic}`,
            });
            // Mandatory reconciliation fetch on subscribe / reconnect so missed offers are never lost
            this.onSubscribedOrReconnected?.();
          } else {
            recordMobileRealtimeStatus('supabase', 'join_rejected');
            logMobileDiagnostic({
              level: 'error',
              category: 'REALTIME',
              event: 'realtime_join_rejected',
              message: `Supabase Realtime channel join rejected: ${JSON.stringify(frame.payload ?? {})}`,
              details: { phoenixTopic, payload: frame.payload },
            });
            this.setConnected(false);
            socket.close();
          }
          return;
        }

        if (frame.event === 'broadcast' && frame.payload) {
          const outerPayload = frame.payload;
          const nestedPayload = outerPayload.payload;
          if (
            nestedPayload &&
            typeof nestedPayload === 'object' &&
            'event' in nestedPayload &&
            'data' in nestedPayload
          ) {
            const msg = nestedPayload as RealtimeMessage;
            logMobileDiagnostic({
              level: 'info',
              category: 'REALTIME',
              event: `realtime_rx_${msg.event}`,
              message: `Received realtime broadcast: ${msg.event}`,
            });
            this.onEvent(msg);
          } else if (typeof outerPayload.event === 'string') {
            logMobileDiagnostic({
              level: 'info',
              category: 'REALTIME',
              event: `realtime_rx_${outerPayload.event}`,
              message: `Received realtime broadcast: ${outerPayload.event}`,
            });
            this.onEvent({
              channel: tokenInfo.channel,
              event: outerPayload.event,
              data: (nestedPayload && typeof nestedPayload === 'object' ? nestedPayload : {}) as Record<
                string,
                unknown
              >,
              timestamp: new Date().toISOString(),
            });
          }
        }
      } catch {
        // Ignore malformed frames
      }
    };

    socket.onclose = (evt) => {
      this.clearSocketTimers();
      this.setConnected(false);
      recordMobileRealtimeStatus('supabase', 'disconnected');
      logMobileDiagnostic({
        level: 'warn',
        category: 'REALTIME',
        event: 'realtime_socket_closed',
        message: `Supabase WebSocket closed (code ${evt?.code ?? '?'})`,
      });
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      recordMobileRealtimeStatus('supabase', 'socket_error');
      logMobileDiagnostic({
        level: 'error',
        category: 'REALTIME',
        event: 'realtime_socket_error',
        message: 'Supabase WebSocket connection error — falling back to polling & reconnecting',
      });
      try {
        socket.close();
      } catch {
        // ignore
      }
    };
  }

  private connectLocalWebSocket(wsBaseUrl: string, token: string): void {
    const socket = new WebSocket(`${wsBaseUrl}?token=${encodeURIComponent(token)}`);
    this.ws = socket;

    socket.onopen = () => {
      if (this.stopped || this.ws !== socket) return;
      this.reconnectAttempt = 0;
      this.setConnected(true);
      this.onSubscribedOrReconnected?.();
    };

    socket.onmessage = (event) => {
      try {
        const parsed = JSON.parse(String(event.data)) as RealtimeMessage;
        this.onEvent(parsed);
      } catch {
        // Ignore non-JSON frames
      }
    };

    socket.onclose = () => {
      this.setConnected(false);
      this.scheduleReconnect();
    };

    socket.onerror = () => {
      try {
        socket.close();
      } catch {
        // ignore
      }
    };
  }

  disconnect(): void {
    this.stopped = true;
    this.clearSocketTimers();
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setConnected(false);
  }
}
