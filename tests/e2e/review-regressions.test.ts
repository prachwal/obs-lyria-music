import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockObsAdapter } from '../../src/adapters/obs/mock-obs-adapter.js';
import { BillingGuard, hashKeyFingerprint } from '../../src/core/billing-guard.js';
import { parseConfig, parseJsonNoDuplicateKeys } from '../../src/core/config.js';
import { AppError } from '../../src/core/errors.js';
import { createLogger } from '../../src/core/logger.js';
import { MusicService } from '../../src/core/service.js';
import type { BillingConfirmation, MusicProvider } from '../../src/core/types.js';
import { LyriaProvider } from '../../src/providers/lyria-provider.js';
import { createSineWav, MockMusicProvider } from '../../src/providers/mock-provider.js';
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

  it('locks further live calls after a successful FIRST_PROBE_PENDING request until reconciled', async () => {
    const wav = createSineWav(22050, 0.25, 440);
    const { service, paidSpy } = setup({
      liveGenerate: async () => ({
        mime: 'audio/wav',
        bytes: wav,
        optionalProviderInteractionId: 'int_probe_ok',
        estimatedDurationMs: 250
      })
    });

    expect(service.getProbeState()).toBe('FIRST_PROBE_PENDING');
    const probe = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'first live probe',
      mode: 'vocal',
      live: true
    });
    const probeRes = await service.processNextGeneration(probe.job?.id);
    expect(probeRes?.status).toBe('READY');
    expect(service.getProbeState()).toBe('RECONCILIATION_REQUIRED');
    expect(service.getLiveLockReason()).toContain('first_probe_awaiting_reconciliation');
    expect(paidSpy).toHaveBeenCalledTimes(1);

    // Second live request MUST be blocked until operator explicitly reconciles
    await expect(
      service.enqueueGeneration({
        source: 'cli',
        actorId: 'op',
        roles: ['broadcaster'],
        prompt: 'second live request before verification',
        mode: 'vocal',
        live: true
      })
    ).rejects.toThrow(/zablokowany/i);
    expect(paidSpy).toHaveBeenCalledTimes(1);

    // After explicit operator reconciliation, live is allowed again
    service.reconcileLiveLock('owner', 'VERIFIED', 'Confirmed credit coverage in Cloud Billing');
    expect(service.getProbeState()).toBe('VERIFIED');
    const second = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'second live request after verification',
      mode: 'vocal',
      live: true
    });
    const secondRes = await service.processNextGeneration(second.job?.id);
    expect(secondRes?.status).toBe('READY');
    expect(paidSpy).toHaveBeenCalledTimes(2);
  });

  it('prevents concurrent workers from claiming different jobs simultaneously in SQLite', () => {
    const { store } = setup();
    const now = '2026-12-23T12:00:00.000Z';
    const base = {
      source: 'cli' as const,
      actorId: 'op',
      prompt: 'p',
      mode: 'vocal' as const,
      executionMode: 'mock' as const,
      model: 'lyria-4',
      dayUtc: '2026-12-23',
      monthUtc: '2026-12',
      amountUsdCents: 0,
      maxPending: 5,
      maxRequestsPerDay: 10,
      maxDailyUsdCents: 100,
      maxMonthlyUsdCents: 1000,
      now,
      reserveBudget: false
    };
    store.enqueueWithBudget({ ...base, id: 'job_w1', dedupKey: 'cli:w1' });
    store.enqueueWithBudget({ ...base, id: 'job_w2', dedupKey: 'cli:w2' });

    const claim1 = store.claimQueuedJob({ jobId: 'job_w1', attemptId: 'att_1', now });
    expect(claim1?.id).toBe('job_w1');

    // Global DB lock: a second worker trying to claim a DIFFERENT job gets null.
    const claim2 = store.claimQueuedJob({ jobId: 'job_w2', attemptId: 'att_2', now });
    expect(claim2).toBeNull();
  });

  it('redates budget reservation to actual dispatch UTC day/month across midnight/month boundary', async () => {
    const wav = createSineWav(22050, 0.25, 440);
    const nowRef = { current: new Date('2026-12-31T23:59:00.000Z') };
    const confirmationRef = {
      current: {
        projectId,
        keyFingerprintSha256: hashKeyFingerprint(apiKey),
        availableCreditUsdCents: 500,
        observedAt: '2026-12-31T23:00:00.000Z',
        expiresAt: '2027-01-01T12:00:00.000Z',
        confirmedBy: 'owner'
      }
    };
    const { service, store } = setup({
      nowRef,
      confirmationRef,
      liveGenerate: async () => ({
        mime: 'audio/wav',
        bytes: wav,
        optionalProviderInteractionId: 'int_ny',
        estimatedDurationMs: 250
      })
    });

    const enq = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'new year track',
      mode: 'vocal',
      live: true
    });
    expect(store.getReservation(enq.job!.id)?.dayUtc).toBe('2026-12-31');
    expect(store.getReservation(enq.job!.id)?.monthUtc).toBe('2026-12');

    // Dispatch happens after midnight into the next day and month
    nowRef.current = new Date('2027-01-01T00:01:00.000Z');
    const res = await service.processNextGeneration(enq.job?.id);
    expect(res?.status).toBe('READY');
    expect(store.getReservation(enq.job!.id)?.dayUtc).toBe('2027-01-01');
    expect(store.getReservation(enq.job!.id)?.monthUtc).toBe('2027-01');
  });

  it('does not subtract another period reservation when evaluating cross-period dispatch', () => {
    const store = new SqliteStore(':memory:');
    cleanups.push(() => store.close());
    const config = parseConfig({
      mode: 'live',
      allowPaidGeneration: true,
      billing: { maxDailyUsdCents: 10, maxMonthlyUsdCents: 100 }
    });
    // Existing reservation already consumed all 10 cents of 2027-01-01
    store.enqueueWithBudget({
      id: 'job_jan',
      dedupKey: 'cli:jan',
      source: 'cli',
      actorId: 'op',
      prompt: 'jan',
      mode: 'vocal',
      executionMode: 'live',
      model: 'lyria-4',
      dayUtc: '2027-01-01',
      monthUtc: '2027-01',
      amountUsdCents: 10,
      maxPending: 5,
      maxRequestsPerDay: 5,
      maxDailyUsdCents: 10,
      maxMonthlyUsdCents: 100,
      now: '2027-01-01T00:00:30.000Z',
      reserveBudget: true
    });
    const guard = new BillingGuard({
      config,
      env: { obsWsUrl: 'ws://127.0.0.1:4455', geminiApiKey: apiKey, geminiProjectId: projectId },
      budgetRepo: store,
      clock: () => new Date('2027-01-01T00:01:00.000Z'),
      confirmationLoader: () => ({
        projectId,
        keyFingerprintSha256: hashKeyFingerprint(apiKey),
        availableCreditUsdCents: 100,
        observedAt: '2026-12-31T23:00:00.000Z',
        expiresAt: '2027-01-01T12:00:00.000Z',
        confirmedBy: 'owner'
      })
    });

    // Job originally reserved on 2026-12-31 MUST NOT subtract 2027-01-01's 10 cents!
    const decision = guard.evaluate({
      requestedLive: true,
      estimatedCostUsdCents: 10,
      existingReservationCents: 10,
      existingReservationDayUtc: '2026-12-31',
      existingReservationMonthUtc: '2026-12',
      probeState: 'VERIFIED'
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reasonCode).toBe('DAILY_LIMIT_EXCEEDED');
  });

  it('allows only one of two independent Node processes to claim queued work in SQLite', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'obs-lyria-mp-'));
    const dbPath = join(dir, 'shared.sqlite');
    const store = new SqliteStore(dbPath);
    const now = '2026-12-23T12:00:00.000Z';
    const base = {
      source: 'cli' as const,
      actorId: 'op',
      prompt: 'race',
      mode: 'vocal' as const,
      executionMode: 'mock' as const,
      model: 'lyria-4',
      dayUtc: '2026-12-23',
      monthUtc: '2026-12',
      amountUsdCents: 0,
      maxPending: 5,
      maxRequestsPerDay: 10,
      maxDailyUsdCents: 100,
      maxMonthlyUsdCents: 1000,
      now,
      reserveBudget: false
    };
    store.enqueueWithBudget({ ...base, id: 'job_mp1', dedupKey: 'cli:mp1' });
    store.enqueueWithBudget({ ...base, id: 'job_mp2', dedupKey: 'cli:mp2' });
    store.close();

    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));

    const sqliteModuleUrl = pathToFileURL(resolve('dist/storage/sqlite-store.js')).href;
    const workerCode = `
      import { SqliteStore } from ${JSON.stringify(sqliteModuleUrl)};
      const store = new SqliteStore(${JSON.stringify(dbPath)});
      const attemptId = 'att_' + process.argv[1];
      let claimed = null;
      for (let i = 0; i < 8; i++) {
        try {
          claimed = store.claimQueuedJob({ attemptId, now: ${JSON.stringify(now)} });
          break;
        } catch (err) {
          if (i === 7) throw err;
          await new Promise(r => setTimeout(r, 25));
        }
      }
      store.close();
      process.stdout.write(JSON.stringify({ claimedId: claimed?.id ?? null }));
    `;

    const runWorker = (id: string) =>
      new Promise<{ claimedId: string | null }>((res, rej) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', workerCode, id], {
          stdio: ['ignore', 'pipe', 'pipe']
        });
        let out = '';
        let errOut = '';
        child.stdout.on('data', (chunk) => {
          out += String(chunk);
        });
        child.stderr.on('data', (chunk) => {
          errOut += String(chunk);
        });
        child.on('error', rej);
        child.on('close', (code) => {
          if (code !== 0) {
            rej(new Error(`Worker ${id} exited ${code}: ${errOut.trim()}`));
          } else {
            res(JSON.parse(out) as { claimedId: string | null });
          }
        });
      });

    const [r1, r2] = await Promise.all([runWorker('1'), runWorker('2')]);
    const winners = [r1.claimedId, r2.claimedId].filter(Boolean);
    expect(winners).toHaveLength(1);
  });

  it('skips fresh active jobs in recoverAfterRestart and resolves UNCERTAIN reservation on reconcile', async () => {
    const nowRef = { current: new Date('2026-12-23T12:00:00.000Z') };
    const { service, store } = setup({ nowRef });

    const enq = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'active lease job',
      mode: 'vocal',
      live: true
    });
    const jobId = enq.job!.id;
    const claimed = store.claimQueuedJob({
      jobId,
      attemptId: 'att_live',
      workerId: 'w_active',
      leaseExpiresAt: '2026-12-23T12:06:00.000Z',
      now: nowRef.current.toISOString()
    })!;
    // Simulate post-dispatch crash (dispatchedAt set)
    expect(
      store.recordDispatchIntent({
        jobId,
        workerId: 'w_active',
        fencingToken: claimed.fencingToken,
        now: nowRef.current.toISOString()
      })
    ).toBe(true);

    // Fresh GENERATING job within lease window MUST NOT be interrupted
    const freshRecovery = service.recoverAfterRestart({ activeLeaseMs: 360_000 });
    expect(freshRecovery.uncertainJobs).toHaveLength(0);
    expect(store.getById(jobId)?.status).toBe('GENERATING');

    // Once stale, recovery marks it UNCERTAIN and locks live generation
    nowRef.current = new Date('2026-12-23T12:15:00.000Z');
    const staleRecovery = service.recoverAfterRestart({ activeLeaseMs: 360_000 });
    expect(staleRecovery.uncertainJobs).toContain(jobId);
    expect(store.getReservation(jobId)?.status).toBe('UNCERTAIN');

    // Explicit reconcile resolves both the lock AND the UNCERTAIN reservation
    const reconcileOutcome = service.reconcileLiveLock('owner', 'VERIFIED', 'Checked Cloud Billing', {
      jobId,
      resolution: 'SPENT'
    });
    expect(reconcileOutcome.unlocked).toBe(true);
    expect(reconcileOutcome.remainingUncertain).toBe(0);
    expect(service.getLiveLockReason()).toBeNull();
    expect(store.getReservation(jobId)?.status).toBe('SPENT');
    expect(store.getById(jobId)?.status).toBe('FAILED');
  });

  it('transitions VALIDATING -> UNCERTAIN on storage failure after paid response without deadlock', async () => {
    const wav = createSineWav(22050, 0.25, 440);
    const { service, store, paidSpy } = setup({
      liveGenerate: async () => ({
        mime: 'audio/wav',
        bytes: wav,
        optionalProviderInteractionId: 'int_disk_fail',
        estimatedDurationMs: 250
      })
    });
    // Force storage persist failure after live provider already returned HTTP 200 audio
    const origPersist = (service as unknown as { audioStorage: LocalAudioStorage }).audioStorage.persist.bind(
      (service as unknown as { audioStorage: LocalAudioStorage }).audioStorage
    );
    (service as unknown as { audioStorage: LocalAudioStorage }).audioStorage.persist = async () => {
      throw new AppError('AUDIO_INVALID', 'Simulated disk full / corrupt WAV', { status: 500 });
    };

    const enq = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'disk failure test',
      mode: 'vocal',
      live: true
    });
    const res = await service.processNextGeneration(enq.job?.id);
    expect(res?.status).toBe('UNCERTAIN');
    expect(store.getReservation(enq.job!.id)?.status).toBe('UNCERTAIN');
    expect(service.getProbeState()).toBe('RECONCILIATION_REQUIRED');
    expect(paidSpy).toHaveBeenCalledTimes(1);

    // Unlock attempt WITHOUT resolving UNCERTAIN reservation MUST refuse to unlock
    const blocked = service.reconcileLiveLock('owner', 'VERIFIED', 'premature unlock');
    expect(blocked.unlocked).toBe(false);
    expect(blocked.remainingUncertain).toBe(1);
    expect(service.getProbeState()).toBe('RECONCILIATION_REQUIRED');

    // Mock job can still run cleanly while live is locked
    (service as unknown as { audioStorage: LocalAudioStorage }).audioStorage.persist = origPersist;
    const mockJob = await service.enqueueGeneration({
      source: 'mcp',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'mock continues',
      mode: 'vocal',
      live: false
    });
    const mockRes = await service.processNextGeneration(mockJob.job?.id);
    expect(mockRes?.status).toBe('READY');
    expect(paidSpy).toHaveBeenCalledTimes(1);
  });

  it('recovers stale VALIDATING job idempotently and enforces fencing token on lease renewal', async () => {
    const nowRef = { current: new Date('2026-12-23T12:00:00.000Z') };
    const { service, store } = setup({ nowRef });

    const enq = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'validating crash',
      mode: 'vocal',
      live: true
    });
    const jobId = enq.job!.id;
    const claimed = store.claimQueuedJob({
      jobId,
      attemptId: 'att_f',
      workerId: 'w_1',
      leaseExpiresAt: '2026-12-23T12:00:45.000Z',
      now: nowRef.current.toISOString()
    });
    expect(claimed?.fencingToken).toBeGreaterThan(0);

    // Stale fencing token cannot renew lease
    expect(
      store.renewJobLease({
        jobId,
        workerId: 'w_1',
        fencingToken: (claimed?.fencingToken ?? 1) + 99,
        leaseExpiresAt: '2026-12-23T12:02:00.000Z',
        now: '2026-12-23T12:00:20.000Z'
      })
    ).toBe(false);

    // Valid fencing token renews lease
    expect(
      store.renewJobLease({
        jobId,
        workerId: 'w_1',
        fencingToken: claimed!.fencingToken,
        leaseExpiresAt: '2026-12-23T12:01:30.000Z',
        now: '2026-12-23T12:00:20.000Z'
      })
    ).toBe(true);

    // Move to VALIDATING, let lease expire, run recovery twice (idempotent)
    store.transition(jobId, 'VALIDATING', { now: '2026-12-23T12:00:25.000Z' });
    nowRef.current = new Date('2026-12-23T12:02:00.000Z');

    const r1 = service.recoverAfterRestart();
    expect(r1.uncertainJobs).toContain(jobId);
    expect(store.getById(jobId)?.status).toBe('UNCERTAIN');
    expect(store.getReservation(jobId)?.status).toBe('UNCERTAIN');

    const r2 = service.recoverAfterRestart();
    expect(r2.uncertainJobs).toHaveLength(0);
    expect(store.getById(jobId)?.status).toBe('UNCERTAIN');
  });

  it('rejects stale fencing tokens on all atomic generation transitions and detects missing READY audio', async () => {
    const nowRef = { current: new Date('2026-12-23T12:00:00.000Z') };
    const { service, store } = setup({ nowRef });

    const enq = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'fence test',
      mode: 'vocal',
      live: true
    });
    const jobId = enq.job!.id;
    const claimed = store.claimQueuedJob({
      jobId,
      attemptId: 'att_fence',
      workerId: 'w_real',
      leaseExpiresAt: '2026-12-23T12:01:00.000Z',
      now: nowRef.current.toISOString()
    })!;

    // Stale worker cannot record dispatch intent, fail, mark uncertain, or complete
    expect(
      store.recordDispatchIntent({
        jobId,
        workerId: 'w_stale',
        fencingToken: claimed.fencingToken,
        now: '2026-12-23T12:00:10.000Z'
      })
    ).toBe(false);
    expect(
      store.failGeneration({
        jobId,
        workerId: 'w_real',
        fencingToken: claimed.fencingToken - 1,
        isLive: true,
        errorCode: 'PROVIDER_ERROR',
        note: 'stale',
        now: '2026-12-23T12:00:10.000Z'
      })
    ).toBeNull();
    expect(
      store.markUncertain({
        jobId,
        workerId: 'w_real',
        fencingToken: claimed.fencingToken + 5,
        isLive: true,
        errorCode: 'PROVIDER_UNCERTAIN',
        note: 'stale',
        now: '2026-12-23T12:00:10.000Z'
      })
    ).toBeNull();

    // Valid worker records dispatch intent and recovers invalidating fence
    expect(
      store.recordDispatchIntent({
        jobId,
        workerId: 'w_real',
        fencingToken: claimed.fencingToken,
        now: '2026-12-23T12:00:10.000Z'
      })
    ).toBe(true);
    const recovered = store.recoverExpiredGenerationJobs({
      now: '2026-12-23T12:05:00.000Z',
      activeLeaseMs: 45_000
    });
    expect(recovered.uncertainJobs).toEqual([jobId]);
    expect(store.getById(jobId)!.fencingToken).toBeGreaterThan(claimed.fencingToken);

    // READY job with missing file is flagged in missingAudioJobs
    const missingEnq = await service.enqueueGeneration({
      source: 'mcp',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'missing file',
      mode: 'vocal',
      live: false
    });
    const mId = missingEnq.job!.id;
    store.transition(mId, 'GENERATING', { now: '2026-12-23T12:06:00.000Z' });
    store.transition(mId, 'VALIDATING', { now: '2026-12-23T12:06:01.000Z' });
    store.transition(mId, 'READY', {
      path: join(tmpdir(), 'definitely-missing-audio-file-xyz.wav'),
      sha256: 'a'.repeat(64),
      now: '2026-12-23T12:06:02.000Z'
    });
    const rec = service.recoverAfterRestart();
    expect(rec.missingAudioJobs).toContain(mId);
    expect(store.getById(mId)?.status).toBe('FAILED');
  });

  it('prevents two owners from holding OBS playback lease simultaneously', () => {
    const { store } = setup();
    const now = '2026-12-23T12:00:00.000Z';
    const exp = '2026-12-23T12:00:30.000Z';
    expect(store.acquirePlaybackLease({ ownerId: 'p1', leaseExpiresAt: exp, now })).toBe(true);
    expect(store.acquirePlaybackLease({ ownerId: 'p2', leaseExpiresAt: exp, now })).toBe(false);
    expect(store.renewPlaybackLease({ ownerId: 'p2', leaseExpiresAt: exp, now })).toBe(false);
    expect(store.renewPlaybackLease({ ownerId: 'p1', leaseExpiresAt: '2026-12-23T12:01:00.000Z', now })).toBe(true);
    store.releasePlaybackLease('p2'); // ignored
    expect(store.acquirePlaybackLease({ ownerId: 'p2', leaseExpiresAt: exp, now })).toBe(false);
    store.releasePlaybackLease('p1');
    expect(store.acquirePlaybackLease({ ownerId: 'p2', leaseExpiresAt: exp, now })).toBe(true);
  });

  it('rejects duplicate recordDispatchIntent, rejects expired leases on finalizers, and distinguishes pre-API vs post-API crash', async () => {
    const nowRef = { current: new Date('2026-12-23T12:00:00.000Z') };
    const { service, store } = setup({ nowRef });

    // 1. Pre-API crash: claimed but NEVER dispatched -> FAILED + RELEASED, live stays unlocked
    const preEnq = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'crash before api',
      mode: 'vocal',
      live: true
    });
    const preId = preEnq.job!.id;
    const preClaim = store.claimQueuedJob({
      jobId: preId,
      attemptId: 'att_pre',
      workerId: 'w_pre',
      leaseExpiresAt: '2026-12-23T12:00:45.000Z',
      now: '2026-12-23T12:00:00.000Z'
    })!;

    // Expired lease rejected by markValidating, failGeneration, markUncertain, completeGeneration
    expect(
      store.markValidating({
        jobId: preId,
        workerId: 'w_pre',
        fencingToken: preClaim.fencingToken,
        providerInteractionId: null,
        now: '2026-12-23T12:01:00.000Z'
      })
    ).toBeNull();
    expect(
      store.failGeneration({
        jobId: preId,
        workerId: 'w_pre',
        fencingToken: preClaim.fencingToken,
        isLive: true,
        errorCode: 'PROVIDER_ERROR',
        note: 'expired',
        now: '2026-12-23T12:01:00.000Z'
      })
    ).toBeNull();

    // Recovery after lease expiry without dispatchedAt -> FAILED + RELEASED + live NOT locked
    nowRef.current = new Date('2026-12-23T12:02:00.000Z');
    const recPre = service.recoverAfterRestart();
    expect(recPre.failedBeforeDispatchJobs).toContain(preId);
    expect(recPre.uncertainJobs).toHaveLength(0);
    expect(store.getById(preId)?.status).toBe('FAILED');
    expect(store.getReservation(preId)?.status).toBe('RELEASED');
    expect(service.getLiveLockReason()).toBeNull();

    // 2. Duplicate recordDispatchIntent is rejected
    const dupEnq = await service.enqueueGeneration({
      source: 'cli',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'single dispatch',
      mode: 'vocal',
      live: true
    });
    const dupId = dupEnq.job!.id;
    const dupClaim = store.claimQueuedJob({
      jobId: dupId,
      attemptId: 'att_dup',
      workerId: 'w_dup',
      leaseExpiresAt: '2026-12-23T12:05:00.000Z',
      now: '2026-12-23T12:02:10.000Z'
    })!;
    expect(
      store.recordDispatchIntent({
        jobId: dupId,
        workerId: 'w_dup',
        fencingToken: dupClaim.fencingToken,
        now: '2026-12-23T12:02:11.000Z'
      })
    ).toBe(true);
    expect(
      store.recordDispatchIntent({
        jobId: dupId,
        workerId: 'w_dup',
        fencingToken: dupClaim.fencingToken,
        now: '2026-12-23T12:02:12.000Z'
      })
    ).toBe(false);

    // Diagnostics helpers work cleanly
    expect(service.getActiveWorkers().generationWorkers).toHaveLength(1);
    expect(service.checkIntegrity().ok).toBe(true);
    expect(service.getRecoveryDiagnostics().probeState).toBe('FIRST_PROBE_PENDING');
  });

  it('releases OBS playback lease immediately on skip() and stop()', async () => {
    const { service, store } = setup();
    const mockEnq = await service.enqueueGeneration({
      source: 'mcp',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'lease release test',
      mode: 'vocal',
      live: false
    });
    const ready = await service.processNextGeneration(mockEnq.job?.id);
    await service.playJob(ready!.id);
    expect(store.getPlaybackLease().ownerId).not.toBeNull();

    await service.skip('op');
    expect(store.getPlaybackLease().ownerId).toBeNull();

    // Re-play another job and verify stop() also releases playback lease
    const mockEnq2 = await service.enqueueGeneration({
      source: 'mcp',
      actorId: 'op',
      roles: ['broadcaster'],
      prompt: 'stop lease test',
      mode: 'vocal',
      live: false
    });
    const ready2 = await service.processNextGeneration(mockEnq2.job?.id);
    await service.playJob(ready2!.id);
    expect(store.getPlaybackLease().ownerId).not.toBeNull();

    await service.stop('op');
    expect(store.getPlaybackLease().ownerId).toBeNull();
  });
});
