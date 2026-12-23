import type {
  PlaybackEndedEvent,
  PlaybackMediaState,
  PlaybackPort,
  PlaybackStatus
} from '../../core/types.js';

export class MockObsAdapter implements PlaybackPort {
  public connected = false;
  public sourceExists = true;
  public sourceName: string;
  public mediaState: PlaybackMediaState = 'IDLE';
  public currentPath: string | null = null;
  public currentJobId: string | null = null;
  public iconVisible = true;
  public readonly history: Array<{ action: string; jobId?: string | null; path?: string }> = [];

  private readonly endedHandlers = new Set<(event: PlaybackEndedEvent) => void>();

  constructor(sourceName = 'AI Music') {
    this.sourceName = sourceName;
  }

  async connect(): Promise<void> {
    this.connected = true;
    this.history.push({ action: 'connect' });
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.history.push({ action: 'disconnect' });
  }

  async inspectSource(): Promise<{ exists: boolean; kind: string | null }> {
    return {
      exists: this.sourceExists,
      kind: this.sourceExists ? 'ffmpeg_source' : null
    };
  }

  async prepare(absolutePath: string, jobId: string): Promise<void> {
    this.currentPath = absolutePath;
    this.currentJobId = jobId;
    this.mediaState = 'STOPPED';
    this.history.push({ action: 'prepare', jobId, path: absolutePath });
  }

  async play(jobId: string): Promise<void> {
    this.currentJobId = jobId;
    this.mediaState = 'PLAYING';
    this.history.push({ action: 'play', jobId });
  }

  async stop(): Promise<void> {
    this.mediaState = 'STOPPED';
    this.history.push({ action: 'stop', jobId: this.currentJobId });
  }

  async setIconVisibility(visible: boolean): Promise<void> {
    this.iconVisible = visible;
    this.history.push({ action: visible ? 'icon:show' : 'icon:hide' });
  }

  async getStatus(): Promise<PlaybackStatus> {
    return {
      connected: this.connected,
      sourceName: this.sourceName,
      sourceExists: this.sourceExists,
      mediaState: this.mediaState,
      cursorMs: this.mediaState === 'PLAYING' ? 1000 : null,
      durationMs: this.currentPath ? 90000 : null,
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

  emitEnded(jobId?: string | null, reason: 'ended' | 'stopped' | 'error' = 'ended'): void {
    this.mediaState = reason === 'error' ? 'ERROR' : 'ENDED';
    const event: PlaybackEndedEvent = {
      jobId: jobId !== undefined ? jobId : this.currentJobId,
      sourceName: this.sourceName,
      endedAt: new Date().toISOString(),
      reason
    };
    for (const handler of this.endedHandlers) {
      handler(event);
    }
  }
}
