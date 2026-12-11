import { riderApi } from '../lib/api';
import { API_BASE_URL, getStoredRiderToken } from '../lib/authClient';
import { logMobileDiagnostic, recordMobileRealtimeStatus } from '../lib/diagnostics';
import type { RealtimeConnectionState, RiderRealtimeTokenResponse } from '../types';

export interface RealtimeMessage {
  channel: string;
  event: string;
  data: Record<string, unknown>;
  timestamp: string;
}

const EXPLICIT_WS_URL = process.env.EXPO_PUBLIC_WS_URL?.replace(/\/$/, '') || '';
const HANDSHAKE_TIMEOUT_MS = 12_000;
const AUTH_FAILURE_COOLDOWN_MS = 5 * 60_000;
const MAX_BACKOFF_MS = 30_000;

/**
 * Strips query secrets (apikey, token) before logging WebSocket URLs.
 */
export function sanitizeWsUrlForLog(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
  } catch {
    return rawUrl.split('?')[0] || rawUrl;
  }
}

/**
 * Resolves a local/self-hosted Node `/ws/realtime` URL, intentionally rejecting Vercel
 * serverless hosts because serverless functions do not support persistent sockets.
 */
export function deriveLocalWsUrl(
  explicitWsUrl = EXPLICIT_WS_URL,
  apiBaseUrl = API_BASE_URL,
): string | null {
  if (explicitWsUrl) {
    try {
      const parsed = new URL(explicitWsUrl);
      if (parsed.hostname.toLowerCase().endsWith('.vercel.app')) {
        return null;
      }
      return explicitWsUrl;
    } catch {
      return null;
    }
  }
  // Only attempt raw /ws/realtime against non-serverless local/LAN HTTP servers
  if (
    /^http:\/\/(localhost|127\.0\.0\.1|10\.0\.2\.2|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|10\.)/i.test(
      apiBaseUrl,
    )
  ) {
    return `${apiBaseUrl.replace(/^http:/i, 'ws:')}/ws/realtime`;
  }
  return null;
}

export function computeReconnectDelayMs(attempt: number, randomValue = Math.random()): number {
  const base = Math.min(MAX_BACKOFF_MS, 1_500 * Math.pow(2, Math.max(0, attempt)));
  const jitter = Math.round(Math.max(0, Math.min(1, randomValue)) * 1_000);
  return Math.min(MAX_BACKOFF_MS, base + jitter);
}

export function isJoinUnauthorizedPayload(payload: Record<string, unknown> | undefined): boolean {
  if (!payload) return false;
  const serialized = JSON.stringify(payload).toLowerCase();
  return (
    serialized.includes('unauthorized') ||
    serialized.includes('do not have permissions') ||
    serialized.includes('invalid token') ||
    serialized.includes('jwt') ||
    serialized.includes('forbidden')
  );
}

export class RiderRealtimeClient {
  private ws: WebSocket | null = null;
  private state: RealtimeConnectionState = 'DISCONNECTED';
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private handshakeTimer: ReturnType<typeof setTimeout> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private tokenRefreshTimer: ReturnType<typeof setTimeout> | null = null;
  private phxRefCounter = 0;
  private attemptCounter = 0;
  private stopped = false;
  private connected = false;
  private connecting = false;
  private activeSupabaseTopic: string | null = null;
  private consecutiveAuthFailures = 0;
  private authCooldownUntil = 0;
  private closeHandledForAuth = false;

  constructor(
    private readonly onEvent: (msg: RealtimeMessage) => void,
    private readonly onConnectionChange: (connected: boolean) => void,
    private readonly onSubscribedOrReconnected?: () => void,
    private readonly onStateChange?: (state: RealtimeConnectionState, detail?: string) => void,
  ) {}

  getConnectionState(): RealtimeConnectionState {
    return this.state;
  }

  private nextRef(): string {
    this.phxRefCounter += 1;
    return String(this.phxRefCounter);
  }

  private clearSocketTimers(): void {
    if (this.handshakeTimer) {
      clearTimeout(this.handshakeTimer);
      this.handshakeTimer = null;
    }
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.tokenRefreshTimer) {
      clearTimeout(this.tokenRefreshTimer);
      this.tokenRefreshTimer = null;
    }
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private setState(nextState: RealtimeConnectionState, mode: string, detail?: string): void {
    this.state = nextState;
    const isConn = nextState === 'CONNECTED';
    if (this.connected !== isConn) {
      this.connected = isConn;
    }
    this.onConnectionChange(isConn);
    this.onStateChange?.(nextState, detail);
    recordMobileRealtimeStatus(mode, nextState, detail ?? null);
  }

  private scheduleReconnect(mode: string, overrideDelayMs?: number, reason?: string): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay =
      typeof overrideDelayMs === 'number'
        ? overrideDelayMs
        : computeReconnectDelayMs(this.reconnectAttempt);
    this.reconnectAttempt += 1;
    if (this.state !== 'AUTHENTICATION_FAILED') {
      this.setState('RECONNECTING', mode, reason ?? `Reconnecting in ${Math.round(delay / 1000)}s`);
    }
    logMobileDiagnostic({
      level: 'info',
      category: 'REALTIME',
      event: 'ws_reconnect_scheduled',
      message: `[WS] Scheduling reconnect attempt #${this.reconnectAttempt} in ${delay}ms`,
      details: { attempt: this.reconnectAttempt, delayMs: delay, state: this.state, reason },
      skipRemote: true,
    });
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      this.connect().catch(() => {});
    }, delay);
  }

  reconnectIfNeeded(options?: { manual?: boolean }): void {
    if (this.stopped || this.connected || this.connecting) return;
    if (options?.manual) {
      this.consecutiveAuthFailures = 0;
      this.authCooldownUntil = 0;
    } else if (this.state === 'AUTHENTICATION_FAILED' && Date.now() < this.authCooldownUntil) {
      // Remain in cooldown during repeated server-side RLS/auth denials to prevent tight reconnect loops
      return;
    }
    this.clearReconnectTimer();
    this.reconnectAttempt = 0;
    this.connect().catch(() => {});
  }

  async connect(): Promise<void> {
    if (this.stopped || this.connecting) return;
    if (this.state === 'AUTHENTICATION_FAILED' && Date.now() < this.authCooldownUntil) {
      return;
    }

    this.connecting = true;
    this.closeHandledForAuth = false;
    this.attemptCounter += 1;
    const attemptId = this.attemptCounter;

    try {
      const authToken = await getStoredRiderToken();
      if (!authToken) {
        this.setState('DISCONNECTED', 'none', 'No signed-in rider session');
        return;
      }

      // Close any previous socket cleanly before opening a new attempt
      if (this.ws) {
        const oldWs = this.ws;
        this.ws = null;
        try {
          oldWs.close();
        } catch {
          // ignore
        }
      }
      this.clearSocketTimers();
      this.activeSupabaseTopic = null;

      let tokenInfo: RiderRealtimeTokenResponse;
      try {
        this.setState('CONNECTING', 'negotiating', 'Requesting realtime token');
        tokenInfo = await riderApi.getRealtimeToken();
      } catch (err) {
        const msg = err instanceof Error ? err.message : 'Realtime token fetch failed.';
        this.setState('CONNECTION_ERROR', 'unknown', msg);
        logMobileDiagnostic({
          level: 'warn',
          category: 'REALTIME',
          event: 'realtime_token_failed',
          message: `[WS] Token fetch failed (attempt ${attemptId}): ${msg}`,
          details: { attemptId },
        });
        this.scheduleReconnect('unknown', undefined, 'Token request failed');
        return;
      }

      if (this.stopped) return;

      if (
        tokenInfo.mode === 'supabase' &&
        tokenInfo.supabaseUrl &&
        tokenInfo.supabaseAnonKey &&
        tokenInfo.accessToken
      ) {
        this.setState('CONNECTING', 'supabase', `Joining ${tokenInfo.channel}`);
        logMobileDiagnostic({
          level: 'info',
          category: 'REALTIME',
          event: 'realtime_connecting_supabase',
          message: `[WS] Connecting to Supabase Realtime channel ${tokenInfo.channel} (attempt ${attemptId})`,
          details: { attemptId, channel: tokenInfo.channel, rlsStatus: tokenInfo.rlsStatus },
          skipRemote: true,
        });
        this.connectSupabasePhoenix(tokenInfo, attemptId);
        return;
      }

      // Development / self-hosted Node WebSocket fallback
      const localWsUrl = deriveLocalWsUrl();
      if (!localWsUrl) {
        this.setState('DISCONNECTED', 'polling', '6s HTTP polling active');
        logMobileDiagnostic({
          level: 'warn',
          category: 'REALTIME',
          event: 'realtime_polling_fallback',
          message: `[WS] Realtime token mode=${tokenInfo.mode} — WebSocket disabled for serverless host, using 6s HTTP polling`,
          details: { mode: tokenInfo.mode, attemptId },
        });
        return;
      }
      this.setState('CONNECTING', 'local_ws', 'Connecting to local WebSocket');
      this.connectLocalWebSocket(localWsUrl, authToken, attemptId);
    } finally {
      this.connecting = false;
    }
  }

  private connectSupabasePhoenix(tokenInfo: RiderRealtimeTokenResponse, attemptId: number): void {
    const wsBase = tokenInfo.supabaseUrl!.replace(/^http/i, 'ws').replace(/\/+$/, '');
    const wsUrl = `${wsBase}/realtime/v1/websocket?apikey=${encodeURIComponent(
      tokenInfo.supabaseAnonKey!,
    )}&vsn=1.0.0`;
    const safeUrl = sanitizeWsUrlForLog(wsUrl);
    const phoenixTopic = tokenInfo.channel.startsWith('realtime:')
      ? tokenInfo.channel
      : `realtime:${tokenInfo.channel}`;
    const joinRef = this.nextRef();
    const openedAtMs = Date.now();

    const socket = new WebSocket(wsUrl);
    this.ws = socket;
    this.activeSupabaseTopic = phoenixTopic;

    this.handshakeTimer = setTimeout(() => {
      if (this.stopped || this.ws !== socket || this.state === 'CONNECTED') return;
      this.setState('CONNECTION_ERROR', 'supabase', 'WebSocket handshake timed out');
      logMobileDiagnostic({
        level: 'warn',
        category: 'REALTIME',
        event: 'ws_handshake_timeout',
        message: `[WS] Handshake timed out after ${HANDSHAKE_TIMEOUT_MS}ms (${safeUrl})`,
        details: { attemptId, phoenixTopic },
      });
      try {
        socket.close();
      } catch {
        // ignore
      }
    }, HANDSHAKE_TIMEOUT_MS);

    socket.onopen = () => {
      if (this.stopped || this.ws !== socket) return;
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
        if (this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        socket.send(
          JSON.stringify({
            topic: 'phoenix',
            event: 'heartbeat',
            payload: {},
            ref: this.nextRef(),
          }),
        );
      }, 25_000);

      // Refresh JWT before expiry
      const refreshAfterMs = Math.max(300, (tokenInfo.expiresInSeconds || 3600) - 300) * 1000;
      this.tokenRefreshTimer = setTimeout(async () => {
        if (this.stopped || this.ws !== socket || socket.readyState !== WebSocket.OPEN) return;
        try {
          const fresh = await riderApi.getRealtimeToken();
          if (
            this.ws === socket &&
            fresh.accessToken &&
            socket.readyState === WebSocket.OPEN &&
            this.activeSupabaseTopic
          ) {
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
      if (this.stopped || this.ws !== socket) return;
      try {
        const frame = JSON.parse(String(event.data)) as {
          topic?: string;
          event?: string;
          ref?: string;
          payload?: Record<string, unknown>;
        };

        if (frame.event === 'phx_reply' && frame.ref === joinRef) {
          if (this.handshakeTimer) {
            clearTimeout(this.handshakeTimer);
            this.handshakeTimer = null;
          }
          const status = frame.payload?.status;
          if (status === 'ok') {
            this.reconnectAttempt = 0;
            this.consecutiveAuthFailures = 0;
            this.authCooldownUntil = 0;
            this.setState('CONNECTED', 'supabase', `Live channel ${tokenInfo.channel}`);
            logMobileDiagnostic({
              level: 'info',
              category: 'REALTIME',
              event: 'realtime_supabase_joined',
              message: `[WS] Joined private Supabase channel ${phoenixTopic}`,
              details: { attemptId, url: safeUrl },
            });
            // Mandatory reconciliation fetch on subscribe / reconnect so missed offers are never lost
            this.onSubscribedOrReconnected?.();
          } else {
            const isUnauthorized = isJoinUnauthorizedPayload(frame.payload);
            logMobileDiagnostic({
              level: 'error',
              category: 'REALTIME',
              event: 'realtime_join_rejected',
              message: `[WS] Supabase Realtime channel join rejected: ${JSON.stringify(frame.payload ?? {})}`,
              details: { attemptId, phoenixTopic, payload: frame.payload, isUnauthorized },
            });

            if (isUnauthorized) {
              this.consecutiveAuthFailures += 1;
              this.closeHandledForAuth = true;

              if (this.consecutiveAuthFailures === 1) {
                // Allow a single token refresh attempt before entering cooldown
                this.setState('AUTHENTICATION_FAILED', 'supabase', 'Channel unauthorized — retrying token once');
                this.scheduleReconnect('supabase', 2_000, 'Single token refresh after 401/Unauthorized');
              } else {
                // Repeated RLS / channel authorization denial: stop rapid retry loop and stay on 6s HTTP polling
                this.authCooldownUntil = Date.now() + AUTH_FAILURE_COOLDOWN_MS;
                this.setState(
                  'AUTHENTICATION_FAILED',
                  'supabase',
                  'Channel Unauthorized (RLS policy required on realtime.messages) — 6s polling active',
                );
                logMobileDiagnostic({
                  level: 'warn',
                  category: 'REALTIME',
                  event: 'realtime_auth_cooldown',
                  message:
                    '[WS] Repeated channel Unauthorized error; pausing WebSocket retries for 5m while 6s HTTP polling continues.',
                  details: { consecutiveAuthFailures: this.consecutiveAuthFailures, cooldownMs: AUTH_FAILURE_COOLDOWN_MS },
                });
                this.scheduleReconnect('supabase', AUTH_FAILURE_COOLDOWN_MS, '5m auth cooldown');
              }
            } else {
              this.setState('CONNECTION_ERROR', 'supabase', 'Channel join rejected');
            }

            try {
              socket.close(4403, 'Channel join rejected');
            } catch {
              // ignore
            }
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
              message: `[WS] Received realtime broadcast: ${msg.event}`,
            });
            this.onEvent(msg);
          } else if (typeof outerPayload.event === 'string') {
            logMobileDiagnostic({
              level: 'info',
              category: 'REALTIME',
              event: `realtime_rx_${outerPayload.event}`,
              message: `[WS] Received realtime broadcast: ${outerPayload.event}`,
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
      if (this.ws !== socket) {
        return;
      }
      this.ws = null;
      this.clearSocketTimers();
      const durationMs = Date.now() - openedAtMs;
      const code = evt?.code ?? '?';
      const reason = evt?.reason || '';

      logMobileDiagnostic({
        level: 'warn',
        category: 'REALTIME',
        event: 'realtime_socket_closed',
        message: `[WS] Supabase WebSocket closed (code ${code}${reason ? `, reason=${reason}` : ''})`,
        details: { attemptId, code, reason, durationMs },
      });

      if (this.stopped) {
        this.setState('DISCONNECTED', 'supabase', 'Socket closed');
        return;
      }

      if (this.closeHandledForAuth) {
        // State and cooldown schedule already set cleanly in phx_reply rejection handler
        this.closeHandledForAuth = false;
        return;
      }

      this.setState('DISCONNECTED', 'supabase', `Closed (code ${code})`);
      this.scheduleReconnect('supabase', undefined, `Socket closed (${code})`);
    };

    socket.onerror = () => {
      if (this.ws !== socket || this.stopped) return;
      this.setState('CONNECTION_ERROR', 'supabase', 'WebSocket transport error');
      logMobileDiagnostic({
        level: 'error',
        category: 'REALTIME',
        event: 'realtime_socket_error',
        message: `[WS] Supabase WebSocket connection error (${safeUrl}) — falling back to polling & reconnecting`,
        details: { attemptId },
      });
      try {
        socket.close();
      } catch {
        // ignore
      }
    };
  }

  private connectLocalWebSocket(wsBaseUrl: string, token: string, attemptId: number): void {
    const safeUrl = sanitizeWsUrlForLog(wsBaseUrl);
    const socket = new WebSocket(`${wsBaseUrl}?token=${encodeURIComponent(token)}`);
    this.ws = socket;

    this.handshakeTimer = setTimeout(() => {
      if (this.stopped || this.ws !== socket || this.state === 'CONNECTED') return;
      this.setState('CONNECTION_ERROR', 'local_ws', 'Local WebSocket handshake timed out');
      try {
        socket.close();
      } catch {
        // ignore
      }
    }, HANDSHAKE_TIMEOUT_MS);

    socket.onopen = () => {
      if (this.stopped || this.ws !== socket) return;
      if (this.handshakeTimer) {
        clearTimeout(this.handshakeTimer);
        this.handshakeTimer = null;
      }
      this.reconnectAttempt = 0;
      this.setState('CONNECTED', 'local_ws', `Connected to ${safeUrl}`);
      logMobileDiagnostic({
        level: 'info',
        category: 'REALTIME',
        event: 'realtime_local_ws_connected',
        message: `[WS] Connected to ${safeUrl}`,
        details: { attemptId },
      });
      this.onSubscribedOrReconnected?.();
    };

    socket.onmessage = (event) => {
      if (this.stopped || this.ws !== socket) return;
      try {
        const parsed = JSON.parse(String(event.data)) as RealtimeMessage;
        this.onEvent(parsed);
      } catch {
        // Ignore non-JSON frames
      }
    };

    socket.onclose = (evt) => {
      if (this.ws !== socket) return;
      this.ws = null;
      this.clearSocketTimers();
      if (this.stopped) {
        this.setState('DISCONNECTED', 'local_ws', 'Disconnected');
        return;
      }
      const code = evt?.code ?? '?';
      if (code === 4401 || code === 4403) {
        this.authCooldownUntil = Date.now() + AUTH_FAILURE_COOLDOWN_MS;
        this.setState('AUTHENTICATION_FAILED', 'local_ws', `Auth rejected (${code})`);
        this.scheduleReconnect('local_ws', AUTH_FAILURE_COOLDOWN_MS, `Auth rejected (${code})`);
        return;
      }
      this.setState('DISCONNECTED', 'local_ws', `Closed (code ${code})`);
      this.scheduleReconnect('local_ws', undefined, `Closed (${code})`);
    };

    socket.onerror = () => {
      if (this.ws !== socket || this.stopped) return;
      this.setState('CONNECTION_ERROR', 'local_ws', `Transport error (${safeUrl})`);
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
    this.clearReconnectTimer();
    const current = this.ws;
    this.ws = null;
    if (current) {
      try {
        current.close();
      } catch {
        // ignore
      }
    }
    this.setState('DISCONNECTED', 'none', 'Stopped');
  }
}
