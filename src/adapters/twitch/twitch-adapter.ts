import { AppError } from '../../core/errors.js';
import type { ChatPort, CommandEnvelope, Role } from '../../core/types.js';

export interface TwitchChatAdapterOptions {
  clientId?: string;
  accessToken?: string;
  broadcasterId?: string;
  userId?: string;
  eventsubUrl?: string;
  fetchFn?: typeof fetch;
}

export interface TwitchChatMessageEvent {
  message_id: string;
  broadcaster_user_id: string;
  chatter_user_id: string;
  chatter_user_login?: string;
  message?: {
    text?: string;
  };
  badges?: Array<{ set_id?: string }>;
}

/**
 * Twitch EventSub WebSocket + Helix chat reply adapter.
 * No public webhook required for local Windows companion agent.
 */
export class TwitchChatAdapter implements ChatPort {
  private readonly clientId?: string;
  private readonly accessToken?: string;
  private readonly broadcasterId?: string;
  private readonly userId?: string;
  private readonly eventsubUrl: string;
  private readonly fetchFn: typeof fetch;
  private readonly seenMessageIds = new Set<string>();

  private socket: WebSocket | null = null;
  private onCommand?: (envelope: CommandEnvelope) => Promise<void>;
  private stopped = false;

  constructor(options: TwitchChatAdapterOptions) {
    this.clientId = options.clientId;
    this.accessToken = options.accessToken;
    this.broadcasterId = options.broadcasterId;
    this.userId = options.userId;
    this.eventsubUrl = options.eventsubUrl ?? 'wss://eventsub.wss.twitch.tv/ws';
    this.fetchFn = options.fetchFn ?? fetch;
  }

  async start(onCommand: (envelope: CommandEnvelope) => Promise<void>): Promise<void> {
    if (!this.clientId || !this.accessToken || !this.broadcasterId || !this.userId) {
      throw new AppError(
        'TWITCH_NOT_CONFIGURED',
        'Twitch EventSub requires TWITCH_CLIENT_ID, TWITCH_ACCESS_TOKEN, TWITCH_BROADCASTER_ID, and TWITCH_USER_ID.',
        { status: 400 }
      );
    }
    this.stopped = false;
    this.onCommand = onCommand;
    this.connectSocket(this.eventsubUrl);
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.socket) {
      this.socket.close();
      this.socket = null;
    }
  }

  async reply(channelId: string, message: string): Promise<void> {
    if (!this.clientId || !this.accessToken || !this.userId) {
      throw new AppError('TWITCH_NOT_CONFIGURED', 'Missing Twitch credentials for chat reply.', {
        status: 400
      });
    }
    const res = await this.fetchFn('https://api.twitch.tv/helix/chat/messages', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Client-Id': this.clientId,
        Authorization: `Bearer ${this.accessToken}`
      },
      body: JSON.stringify({
        broadcaster_id: channelId,
        sender_id: this.userId,
        message: message.slice(0, 490)
      })
    });
    if (!res.ok) {
      throw new AppError('TWITCH_API_ERROR', `Twitch Helix reply failed with HTTP ${res.status}`, {
        status: res.status
      });
    }
  }

  private connectSocket(url: string): void {
    const ws = new WebSocket(url);
    this.socket = ws;

    ws.addEventListener('message', async (event) => {
      try {
        const payload = JSON.parse(String(event.data)) as Record<string, unknown>;
        await this.handleEventSubPayload(payload);
      } catch {
        // Ignore malformed frames safely.
      }
    });

    ws.addEventListener('close', () => {
      if (!this.stopped && this.socket === ws) {
        this.socket = null;
      }
    });
  }

  async handleEventSubPayload(payload: Record<string, unknown>): Promise<void> {
    const metadata = payload.metadata as Record<string, unknown> | undefined;
    const messageType = typeof metadata?.message_type === 'string' ? metadata.message_type : '';
    const inner = payload.payload as Record<string, unknown> | undefined;

    if (messageType === 'session_welcome') {
      const session = inner?.session as Record<string, unknown> | undefined;
      const sessionId = typeof session?.id === 'string' ? session.id : null;
      if (sessionId) {
        await this.subscribeChatMessage(sessionId);
      }
      return;
    }

    if (messageType === 'session_reconnect') {
      const session = inner?.session as Record<string, unknown> | undefined;
      const reconnectUrl = typeof session?.reconnect_url === 'string' ? session.reconnect_url : null;
      if (reconnectUrl && !this.stopped) {
        this.socket?.close();
        this.connectSocket(reconnectUrl);
      }
      return;
    }

    if (messageType === 'revocation') {
      await this.stop();
      return;
    }

    if (messageType === 'notification' && inner?.event && this.onCommand) {
      const chatEvent = inner.event as TwitchChatMessageEvent;
      const envelope = mapTwitchEventToEnvelope(chatEvent);
      if (!envelope) return;
      if (this.seenMessageIds.has(envelope.eventId)) return;
      this.seenMessageIds.add(envelope.eventId);
      if (this.seenMessageIds.size > 2000) {
        const first = this.seenMessageIds.values().next().value;
        if (first) this.seenMessageIds.delete(first);
      }
      await this.onCommand(envelope);
    }
  }

  private async subscribeChatMessage(sessionId: string): Promise<void> {
    if (!this.clientId || !this.accessToken || !this.broadcasterId || !this.userId) return;
    const res = await this.fetchFn('https://api.twitch.tv/helix/eventsub/subscriptions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Client-Id': this.clientId,
        Authorization: `Bearer ${this.accessToken}`
      },
      body: JSON.stringify({
        type: 'channel.chat.message',
        version: '1',
        condition: {
          broadcaster_user_id: this.broadcasterId,
          user_id: this.userId
        },
        transport: {
          method: 'websocket',
          session_id: sessionId
        }
      })
    });
    if (!res.ok) {
      throw new AppError(
        'TWITCH_API_ERROR',
        `Twitch EventSub subscription failed with HTTP ${res.status}`,
        { status: res.status }
      );
    }
  }
}

export function mapTwitchEventToEnvelope(event: TwitchChatMessageEvent): CommandEnvelope | null {
  const text = event.message?.text?.trim();
  if (!event.message_id || !event.broadcaster_user_id || !event.chatter_user_id || !text) {
    return null;
  }
  const roles = extractTwitchRoles(event.badges);
  return {
    source: 'twitch',
    eventId: event.message_id,
    actorId: event.chatter_user_id,
    roles,
    channelId: event.broadcaster_user_id,
    receivedAt: new Date().toISOString(),
    text
  };
}

export function extractTwitchRoles(badges?: Array<{ set_id?: string }>): Role[] {
  const roles = new Set<Role>(['viewer']);
  for (const badge of badges ?? []) {
    switch (badge.set_id) {
      case 'broadcaster':
        roles.add('broadcaster');
        break;
      case 'moderator':
        roles.add('moderator');
        break;
      case 'vip':
        roles.add('vip');
        break;
      case 'subscriber':
        roles.add('subscriber');
        break;
      default:
        break;
    }
  }
  return [...roles];
}
