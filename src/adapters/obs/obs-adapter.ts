import OBSWebSocket from 'obs-websocket-js';
import { assertLocalObsUrl } from '../../core/config.js';
import { AppError } from '../../core/errors.js';
import type {
  PlaybackEndedEvent,
  PlaybackMediaState,
  PlaybackPort,
  PlaybackStatus
} from '../../core/types.js';

export interface ObsClientLike {
  connect(url: string, password?: string): Promise<unknown>;
  disconnect(): Promise<void>;
  call(requestType: string, requestData?: Record<string, unknown>): Promise<Record<string, unknown>>;
  on(event: string, listener: (data: Record<string, unknown>) => void): void;
  off(event: string, listener: (data: Record<string, unknown>) => void): void;
}

export interface ObsAdapterOptions {
  wsUrl: string;
  password?: string;
  inputName: string;
  iconSceneItemName?: string;
  overlaySceneItemName?: string;
  client?: ObsClientLike;
}

export class ObsWebSocketAdapter implements PlaybackPort {
  private readonly wsUrl: string;
  private readonly password?: string;
  private readonly inputName: string;
  private readonly iconSceneItemName?: string;
  private readonly overlaySceneItemName?: string;
  private readonly client: ObsClientLike;
  private readonly endedHandlers = new Set<(event: PlaybackEndedEvent) => void>();

  private connected = false;
  private currentJobId: string | null = null;
  private currentPath: string | null = null;
  private readonly onPlaybackEndedBound: (data: Record<string, unknown>) => void;

  constructor(options: ObsAdapterOptions) {
    assertLocalObsUrl(options.wsUrl);
    this.wsUrl = options.wsUrl;
    this.password = options.password;
    this.inputName = options.inputName;
    this.iconSceneItemName = options.iconSceneItemName;
    this.overlaySceneItemName = options.overlaySceneItemName;
    this.client = options.client ?? (new OBSWebSocket() as unknown as ObsClientLike);
    this.onPlaybackEndedBound = (data) => {
      const sourceName = typeof data.inputName === 'string' ? data.inputName : '';
      if (sourceName !== this.inputName) {
        return;
      }
      const event: PlaybackEndedEvent = {
        jobId: this.currentJobId,
        sourceName,
        endedAt: new Date().toISOString(),
        reason: 'ended'
      };
      for (const handler of this.endedHandlers) {
        handler(event);
      }
    };
  }

  async connect(): Promise<void> {
    assertLocalObsUrl(this.wsUrl);
    if (this.connected) return;
    try {
      await this.client.connect(this.wsUrl, this.password);
      this.client.on('MediaInputPlaybackEnded', this.onPlaybackEndedBound);
      this.connected = true;
    } catch (error) {
      this.connected = false;
      throw new AppError('OBS_DISCONNECTED', 'Failed to connect to local OBS WebSocket 5.', {
        status: 503,
        cause: error
      });
    }
  }

  async disconnect(): Promise<void> {
    if (!this.connected) return;
    this.client.off('MediaInputPlaybackEnded', this.onPlaybackEndedBound);
    await this.client.disconnect();
    this.connected = false;
  }

  async inspectSource(): Promise<{ exists: boolean; kind: string | null }> {
    this.assertConnected();
    const res = await this.client.call('GetInputList');
    const inputs = Array.isArray(res.inputs) ? (res.inputs as Array<Record<string, unknown>>) : [];
    const match = inputs.find((item) => item.inputName === this.inputName);
    if (!match) {
      return { exists: false, kind: null };
    }
    return {
      exists: true,
      kind: typeof match.inputKind === 'string' ? match.inputKind : null
    };
  }

  async prepare(absolutePath: string, jobId: string): Promise<void> {
    this.assertConnected();
    const source = await this.inspectSource();
    if (!source.exists) {
      throw new AppError(
        'OBS_SOURCE_NOT_FOUND',
        `OBS Media Source "${this.inputName}" not found.`,
        { status: 404 }
      );
    }
    this.currentPath = absolutePath;
    this.currentJobId = jobId;
    await this.client.call('SetInputSettings', {
      inputName: this.inputName,
      inputSettings: {
        local_file: absolutePath,
        is_local_file: true,
        looping: false,
        restart_on_activate: true,
        close_when_inactive: false
      },
      overlay: true
    });
  }

  async play(jobId: string): Promise<void> {
    this.assertConnected();
    this.currentJobId = jobId;
    await this.client.call('TriggerMediaInputAction', {
      inputName: this.inputName,
      mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_RESTART'
    });
  }

  async stop(): Promise<void> {
    if (!this.connected) return;
    await this.client.call('TriggerMediaInputAction', {
      inputName: this.inputName,
      mediaAction: 'OBS_WEBSOCKET_MEDIA_INPUT_ACTION_STOP'
    });
  }

  async setIconVisibility(visible: boolean): Promise<void> {
    if (!this.connected) return;
    const names = [this.iconSceneItemName, this.overlaySceneItemName].filter(
      (n): n is string => Boolean(n && n.trim().length > 0)
    );
    if (names.length === 0) return;

    const sceneRes = await this.client.call('GetCurrentProgramScene');
    const sceneName = typeof sceneRes.currentProgramSceneName === 'string'
      ? sceneRes.currentProgramSceneName
      : null;
    if (!sceneName) return;

    const itemsRes = await this.client.call('GetSceneItemList', { sceneName });
    const items = Array.isArray(itemsRes.sceneItems)
      ? (itemsRes.sceneItems as Array<Record<string, unknown>>)
      : [];

    for (const targetName of names) {
      const match = items.find((item) => item.sourceName === targetName);
      if (match && typeof match.sceneItemId === 'number') {
        await this.client.call('SetSceneItemEnabled', {
          sceneName,
          sceneItemId: match.sceneItemId,
          sceneItemEnabled: visible
        });
      }
    }
  }

  async getStatus(): Promise<PlaybackStatus> {
    if (!this.connected) {
      return {
        connected: false,
        sourceName: this.inputName,
        sourceExists: false,
        mediaState: 'UNKNOWN',
        cursorMs: null,
        durationMs: null,
        currentPath: this.currentPath,
        currentJobId: this.currentJobId
      };
    }

    const source = await this.inspectSource();
    if (!source.exists) {
      return {
        connected: true,
        sourceName: this.inputName,
        sourceExists: false,
        mediaState: 'UNKNOWN',
        cursorMs: null,
        durationMs: null,
        currentPath: this.currentPath,
        currentJobId: this.currentJobId
      };
    }

    const status = await this.client.call('GetMediaInputStatus', {
      inputName: this.inputName
    });

    return {
      connected: true,
      sourceName: this.inputName,
      sourceExists: true,
      mediaState: mapObsMediaState(status.mediaState),
      cursorMs: typeof status.mediaCursor === 'number' ? status.mediaCursor : null,
      durationMs: typeof status.mediaDuration === 'number' ? status.mediaDuration : null,
      currentPath: this.currentPath,
      currentJobId: this.currentJobId
    };
  }

  onEnded(handler: (event: PlaybackEndedEvent) => void): () => void {
    this.endedHandlers.add(handler);
    return () => {
      this.endedHandlers.delete(handler);
    };
  }

  private assertConnected(): void {
    if (!this.connected) {
      throw new AppError('OBS_DISCONNECTED', 'OBS WebSocket is not connected.', { status: 503 });
    }
  }
}

export function mapObsMediaState(raw: unknown): PlaybackMediaState {
  switch (raw) {
    case 'OBS_MEDIA_STATE_NONE':
      return 'IDLE';
    case 'OBS_MEDIA_STATE_OPENING':
      return 'OPENING';
    case 'OBS_MEDIA_STATE_BUFFERING':
      return 'BUFFERING';
    case 'OBS_MEDIA_STATE_PLAYING':
      return 'PLAYING';
    case 'OBS_MEDIA_STATE_PAUSED':
      return 'PAUSED';
    case 'OBS_MEDIA_STATE_STOPPED':
      return 'STOPPED';
    case 'OBS_MEDIA_STATE_ENDED':
      return 'ENDED';
    case 'OBS_MEDIA_STATE_ERROR':
      return 'ERROR';
    default:
      return 'UNKNOWN';
  }
}
