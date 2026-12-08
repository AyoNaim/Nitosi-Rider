import { getStoredRiderToken } from '../lib/authClient';

const WS_BASE_URL =
  process.env.EXPO_PUBLIC_WS_URL?.replace(/\/$/, '') || 'ws://10.0.2.2:3000/ws/realtime';

export interface RealtimeMessage {
  channel: string;
  event: string;
  data: Record<string, unknown>;
  timestamp: string;
}

export class RiderRealtimeClient {
  private ws: WebSocket | null = null;
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;

  constructor(
    private readonly onEvent: (msg: RealtimeMessage) => void,
    private readonly onConnectionChange: (connected: boolean) => void,
  ) {}

  async connect(): Promise<void> {
    this.stopped = false;
    const token = await getStoredRiderToken();
    if (!token) {
      this.onConnectionChange(false);
      return;
    }

    const socket = new WebSocket(`${WS_BASE_URL}?token=${encodeURIComponent(token)}`);
    this.ws = socket;

    socket.onopen = () => {
      this.reconnectAttempt = 0;
      this.onConnectionChange(true);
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
      this.onConnectionChange(false);
      if (!this.stopped) {
        const delay = Math.min(20_000, 1500 * Math.pow(2, this.reconnectAttempt));
        this.reconnectAttempt += 1;
        this.reconnectTimer = setTimeout(() => {
          this.connect().catch(() => {});
        }, delay);
      }
    };

    socket.onerror = () => {
      socket.close();
    };
  }

  disconnect(): void {
    this.stopped = true;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
    this.onConnectionChange(false);
  }
}
