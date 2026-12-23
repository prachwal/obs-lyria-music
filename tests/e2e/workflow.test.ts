import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockObsAdapter } from '../../src/adapters/obs/mock-obs-adapter.js';
import { MockChatAdapter } from '../../src/adapters/twitch/mock-chat-adapter.js';
import { BillingGuard } from '../../src/core/billing-guard.js';
import { parseConfig } from '../../src/core/config.js';
import { createLogger } from '../../src/core/logger.js';
import { MusicService } from '../../src/core/service.js';
import { MockMusicProvider } from '../../src/providers/mock-provider.js';
import { LocalAudioStorage } from '../../src/storage/audio-storage.js';
import { SqliteStore } from '../../src/storage/sqlite-store.js';

describe('E2E offline workflow', () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function setup() {
    const dir = mkdtempSync(join(tmpdir(), 'obs-lyria-e2e-'));
    const store = new SqliteStore(':memory:');
    const config = parseConfig({ mode: 'mock', allowPaidGeneration: false, twitch: { cooldownSeconds: 0 } });
    const billingGuard = new BillingGuard({
      config,
      env: { obsWsUrl: 'ws://127.0.0.1:4455' },
      budgetRepo: store
    });
    const audioStorage = new LocalAudioStorage({
      audioDirectory: dir,
      maxAudioBytes: 5_000_000,
      maxAudioDurationSec: 300
    });
    const playback = new MockObsAdapter('AI Music');
    const chat = new MockChatAdapter();
    const provider = new MockMusicProvider({ latencyMs: 0, durationSec: 0.5 });
    const logs: string[] = [];
    const logger = createLogger({ level: 'debug', redactPrompts: true, sink: (l) => logs.push(l) });

    const service = new MusicService({
      config,
      jobs: store,
      budget: store,
      billingGuard,
      provider,
      audioStorage,
      playback,
      chat,
      logger
    });

    cleanups.push(() => {
      service.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    return { service, store, playback, chat, logs };
  }

  it('runs Twitch command -> mock Lyria -> persist -> OBS play -> end -> panic stop -> resume', async () => {
    const { service, store, playback, chat, logs } = setup();

    // Unauthorized viewer is rejected with zero cost
    const denied = await service.handleCommand({
      source: 'twitch',
      eventId: 'e1',
      actorId: 'viewer-1',
      roles: ['viewer'],
      channelId: 'chan-1',
      receivedAt: new Date().toISOString(),
      text: '!song tajny utwór'
    });
    expect(denied.accepted).toBe(false);
    expect(denied.errorCode).toBe('UNAUTHORIZED');
    expect(chat.replies).toHaveLength(1);

    // Moderator enqueues a Polish rock song
    const enq = await service.handleCommand({
      source: 'twitch',
      eventId: 'e2',
      actorId: 'mod-1',
      roles: ['moderator'],
      channelId: 'chan-1',
      receivedAt: new Date().toISOString(),
      text: '!song polska rockowa piosenka o bossie'
    });
    expect(enq.accepted).toBe(true);
    const jobId = enq.job?.id;
    expect(jobId).toBeDefined();

    // Prompts are redacted in logs
    expect(logs.join('\n')).not.toContain('polska rockowa piosenka o bossie');

    // Worker generates & validates audio
    const ready = await service.processNextGeneration();
    expect(ready?.status).toBe('READY');
    expect(ready?.sha256).toMatch(/^[a-f0-9]{64}$/);

    // Playback starts in mock OBS & overlay reports PLAYING
    const playing = await service.processNextPlayback();
    expect(playing?.status).toBe('PLAYING');
    expect(playback.mediaState).toBe('PLAYING');
    expect(service.getOverlayState().status).toBe('PLAYING');

    // Stale event from another job is ignored
    playback.emitEnded('stale_job_id');
    expect(store.getById(jobId!)?.status).toBe('PLAYING');

    // Real end event completes job
    playback.emitEnded(jobId!);
    await new Promise((r) => setTimeout(r, 20));
    expect(store.getById(jobId!)?.status).toBe('COMPLETED');
    expect(service.getOverlayState().status).toBe('IDLE');

    // Panic stop pauses playback and requires operator resume
    const stopRes = await service.handleCommand({
      source: 'twitch',
      eventId: 'e3',
      actorId: 'mod-1',
      roles: ['moderator'],
      channelId: 'chan-1',
      receivedAt: new Date().toISOString(),
      text: '!music stop'
    });
    expect(stopRes.accepted).toBe(true);
    expect(service.getOverlayState().status).toBe('PAUSED');

    const resumeRes = await service.handleCommand({
      source: 'twitch',
      eventId: 'e4',
      actorId: 'mod-1',
      roles: ['broadcaster'],
      channelId: 'chan-1',
      receivedAt: new Date().toISOString(),
      text: '!music resume'
    });
    expect(resumeRes.accepted).toBe(true);
    expect(service.getOverlayState().status).toBe('IDLE');
  });
});
