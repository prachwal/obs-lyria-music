import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockObsAdapter } from '../../src/adapters/obs/mock-obs-adapter.js';
import { BillingGuard, hashKeyFingerprint } from '../../src/core/billing-guard.js';
import { parseConfig, parseJsonNoDuplicateKeys } from '../../src/core/config.js';
import { AppError } from '../../src/core/errors.js';
import { createLogger } from '../../src/core/logger.js';
import { MusicService } from '../../src/core/service.js';
import type { BillingConfirmation, MusicProvider } from '../../src/core/types.js';
import { LyriaProvider } from '../../src/providers/lyria-provider.js';
import { MockMusicProvider } from '../../src/providers/mock-provider.js';
import { LocalAudioStorage } from '../../src/storage/audio-storage.js';
import { SqliteStore } from '../../src/storage/sqlite-store.js';

describe('P0 review regressions (#2, #4, #5, #7, #8, #11, #13)', () => {
  const cleanups: Array<() => void> = [];
  const apiKey = 'fake-regression-key';
  const projectId = 'regression-project';

  afterEach(() => {
    while (cleanups.length > 0) cleanups.pop()?.();
  });

  function setup(options?: {
    nowRef?: { current: Date };
    liveGenerate?: MusicProvider['generate'];
    confirmationRef?: { current: BillingConfirmation | null };
    allowPaidGeneration?: boolean;
  }) {
    const dir = mkdtempSync(join(tmpdir(), 'obs-lyria-reg-'));
    const store = new SqliteStore(':memory:');
    const nowRef = options?.nowRef ?? { current: new Date('2026-12-23T12:00:00.000Z') };
    const confirmationRef = options?.confirmationRef ?? {
      current: {
        projectId,
        keyFingerprintSha256: hashKeyFingerprint(apiKey),
        availableCreditUsdCents: 500,
        observedAt: '2026-12-23T11:00:00.000Z',
        expiresAt: '2026-12-24T11:00:00.000Z',
        confirmedBy: 'owner'
      }
    };
    const config = parseConfig({
      mode: 'live',
      allowPaidGeneration: options?.allowPaidGeneration ?? true,
      twitch: { cooldownSeconds: 0 }
    });
    const billingGuard = new BillingGuard({
      config,
      env: { obsWsUrl: 'ws://127.0.0.1:4455', geminiApiKey: apiKey, geminiProjectId: projectId },
      budgetRepo: store,
      clock: () => nowRef.current,
      confirmationLoader: () => confirmationRef.current
    });
    const paidSpy = vi.fn(
      options?.liveGenerate ??
        (async () => {
          throw new AppError('PROVIDER_UNCERTAIN', 'simulated timeout after dispatch', {
            status: 504
          });
        })
    );
    const liveProvider: MusicProvider = {
      name: 'spy-lyria',
      isPaid: true,
      generate: paidSpy
    };
    const playback = new MockObsAdapter('AI Music');
    const service = new MusicService({
      config,
      jobs: store,
      budget: store,
      billingGuard,
      provider: new MockMusicProvider({ latencyMs: 0, durationSec: 0.25 }),
      liveProvider,
      audioStorage: new LocalAudioStorage({
        audioDirectory: dir,
        maxAudioBytes: 5_000_000,
        maxAudioDurationSec: 300
      }),
      playback,
      logger: createLogger({ sink: () => undefined }),
      clock: () => nowRef.current
    });

    cleanups.push(() => {
      service.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    return { service, store, paidSpy, nowRef, confirmationRef, playback };
  }

  it('never calls paid provider for live=false even when config.mode=live and a live job is queued first', async () => {
    const { service, paidSpy } = setup();

    // Enqueue a live job first in queue
    await service.enqueueGeneration({
      source: 'twitch',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'queued live job',
      mode: 'vocal',
      live: true
    });

    // Now request a mock job (MCP music_generate with live=false)
    const mockEnq = await service.enqueueGeneration({
      source: 'mcp',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'safe mock job',
      mode: 'vocal',
      live: false
    });
    expect(mockEnq.job?.executionMode).toBe('mock');

    const processed = await service.processNextGeneration(mockEnq.job?.id);
    expect(processed?.id).toBe(mockEnq.job?.id);
    expect(processed?.status).toBe('READY');
    expect(paidSpy).toHaveBeenCalledTimes(0);
  });

  it('blocks dispatch if confirmation expires between enqueue and worker dispatch', async () => {
    const nowRef = { current: new Date('2026-12-23T12:00:00.000Z') };
    const { service, store, paidSpy } = setup({ nowRef });

    const enq = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'expires before dispatch',
      mode: 'vocal',
      live: true
    });
    expect(enq.job?.status).toBe('QUEUED');

    // Advance clock past expiresAt before dispatch
    nowRef.current = new Date('2026-12-25T00:00:00.000Z');
    const result = await service.processNextGeneration(enq.job?.id);

    expect(result?.status).toBe('FAILED');
    expect(result?.errorCode).toBe('BILLING_CONFIRMATION_EXPIRED');
    expect(paidSpy).toHaveBeenCalledTimes(0);
    expect(store.getReservation(enq.job!.id)?.status).toBe('RELEASED');
  });

  it('locks all subsequent live requests across day changes when a paid request becomes UNCERTAIN', async () => {
    const nowRef = { current: new Date('2026-12-23T12:00:00.000Z') };
    const { service, store, paidSpy } = setup({ nowRef });

    const first = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'uncertain first call',
      mode: 'vocal',
      live: true
    });
    const res1 = await service.processNextGeneration(first.job?.id);
    expect(res1?.status).toBe('UNCERTAIN');
    expect(store.getReservation(first.job!.id)?.status).toBe('UNCERTAIN');
    expect(service.getProbeState()).toBe('RECONCILIATION_REQUIRED');
    expect(service.getLiveLockReason()).toContain('PROVIDER_UNCERTAIN');
    expect(paidSpy).toHaveBeenCalledTimes(1);

    // Next day: lock MUST persist
    nowRef.current = new Date('2026-12-24T01:00:00.000Z');
    await expect(
      service.enqueueGeneration({
        source: 'cli',
        actorId: 'op',
        roles: ['broadcaster'],
        prompt: 'should be blocked',
        mode: 'vocal',
        live: true
      })
    ).rejects.toThrow(/zablokowany/i);
    expect(paidSpy).toHaveBeenCalledTimes(1);
  });

  it('treats HTTP 200 without audio or invalid base64 as UNCERTAIN (never RELEASED)', async () => {
    const noAudioProvider = new LyriaProvider({
      apiKey,
      apiVersion: 'v1beta',
      timeoutMs: 5000,
      format: 'audio/mpeg',
      client: { createInteraction: vi.fn().mockResolvedValue({ id: 'int_empty', steps: [] }) }
    });
    await expect(
      noAudioProvider.generate(
        {
          jobId: 'job_empty',
          prompt: 'x',
          mode: 'vocal',
          language: 'pl',
          targetDurationSec: 90,
          model: 'lyria-4',
          createdAt: new Date().toISOString()
        },
        new AbortController().signal
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_UNCERTAIN' });

    const badB64Provider = new LyriaProvider({
      apiKey,
      apiVersion: 'v1beta',
      timeoutMs: 5000,
      format: 'audio/mpeg',
      client: {
        createInteraction: vi.fn().mockResolvedValue({
          id: 'int_bad',
          steps: [{ type: 'model_output', content: [{ type: 'audio', data: '%%%not-base64%%%' }] }]
        })
      }
    });
    await expect(
      badB64Provider.generate(
        {
          jobId: 'job_bad',
          prompt: 'x',
          mode: 'vocal',
          language: 'pl',
          targetDurationSec: 90,
          model: 'lyria-4',
          createdAt: new Date().toISOString()
        },
        new AbortController().signal
      )
    ).rejects.toMatchObject({ code: 'PROVIDER_UNCERTAIN' });
  });

  it('halts queued generation on panic stop and reports OBS stop failure truthfully', async () => {
    const { service, paidSpy, playback } = setup();
    playback.stop = vi.fn().mockRejectedValue(new Error('OBS unreachable'));

    const enq = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'pending job',
      mode: 'vocal',
      live: true
    });

    const stopRes = await service.stop('op');
    expect(stopRes.accepted).toBe(false);
    expect(stopRes.errorCode).toBe('OBS_PLAYBACK_FAILED');
    expect(stopRes.message).toMatch(/nie powiodło się/i);

    const afterStop = await service.processNextGeneration(enq.job?.id);
    expect(afterStop).toBeNull();
    expect(paidSpy).toHaveBeenCalledTimes(0);
  });

  it('rejects duplicate JSON keys in config', () => {
    expect(() =>
      parseJsonNoDuplicateKeys('{"billing":{"policy":"credit-only"},"billing":{}}')
    ).toThrow(/Duplicate JSON key/i);
  });
});
