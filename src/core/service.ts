import { createHash, randomUUID } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import type { BillingGuard } from './billing-guard.js';
import { utcDayKey, utcMonthKey } from './billing-guard.js';
import { assertAuthorized, parseChatCommand, validatePrompt } from './command-parser.js';
import type { AppConfig } from './config.js';
import { AppError, isAppError } from './errors.js';
import type { Logger } from './logger.js';
import { ACTIVE_AUDIO_STATUSES } from './state-machine.js';
import type {
  AudioStorage,
  BudgetRepository,
  BudgetSummary,
  ChatPort,
  CommandEnvelope,
  CommandSource,
  ExecutionMode,
  HealthReport,
  JobEventRecord,
  JobRecord,
  JobRepository,
  MusicMode,
  MusicProvider,
  OverlayState,
  PlaybackEndedEvent,
  PlaybackPort,
  ProbeState,
  Role
} from './types.js';

export interface MusicServiceDependencies {
  config: AppConfig;
  jobs: JobRepository;
  budget: BudgetRepository;
  billingGuard: BillingGuard;
  provider: MusicProvider;
  liveProvider?: MusicProvider;
  audioStorage: AudioStorage;
  playback: PlaybackPort;
  chat?: ChatPort;
  logger: Logger;
  clock?: () => Date;
  getOverlayUrl?: () => string | null;
}

export interface CommandResult {
  accepted: boolean;
  message: string;
  job?: JobRecord;
  errorCode?: string;
}

export class MusicService {
  private readonly config: AppConfig;
  private readonly jobs: JobRepository;
  private readonly budget: BudgetRepository;
  private readonly billingGuard: BillingGuard;
  private readonly mockProvider: MusicProvider;
  private readonly liveProvider?: MusicProvider;
  private readonly audioStorage: AudioStorage;
  private readonly playback: PlaybackPort;
  private readonly chat?: ChatPort;
  private readonly logger: Logger;
  private readonly clock: () => Date;
  private readonly getOverlayUrl?: () => string | null;

  private paused = false;
  private activePlaybackJobId: string | null = null;
  private playbackOwnerId = `player_${process.pid}_${randomUUID().slice(0, 8)}`;
  private playbackHeartbeat: NodeJS.Timeout | null = null;
  private generating = false;
  private playing = false;
  private unsubscribeEnded?: () => void;
  private activeAbortController: AbortController | null = null;

  constructor(deps: MusicServiceDependencies) {
    this.config = deps.config;
    this.jobs = deps.jobs;
    this.budget = deps.budget;
    this.billingGuard = deps.billingGuard;
    // Per-job executionMode decides which provider runs; mock NEVER calls liveProvider.
    if (deps.provider.isPaid) {
      this.liveProvider = deps.liveProvider ?? deps.provider;
      this.mockProvider = deps.provider;
    } else {
      this.mockProvider = deps.provider;
      this.liveProvider = deps.liveProvider;
    }
    this.audioStorage = deps.audioStorage;
    this.playback = deps.playback;
    this.chat = deps.chat;
    this.logger = deps.logger;
    this.clock = deps.clock ?? (() => new Date());
    this.getOverlayUrl = deps.getOverlayUrl;

    const savedPaused = this.jobs.getSetting('playback_paused');
    this.paused = savedPaused === 'true';

    this.unsubscribeEnded = this.playback.onEnded((event) => {
      void this.handlePlaybackEnded(event);
    });
  }

  private releasePlaybackControl(): void {
    if (this.playbackHeartbeat) {
      clearInterval(this.playbackHeartbeat);
      this.playbackHeartbeat = null;
    }
    this.jobs.releasePlaybackLease(this.playbackOwnerId);
  }

  dispose(): void {
    this.unsubscribeEnded?.();
    this.unsubscribeEnded = undefined;
    this.activeAbortController?.abort();
    this.activeAbortController = null;
    this.releasePlaybackControl();
  }

  getProbeState(): ProbeState {
    const raw = this.jobs.getSetting('probe_state');
    if (raw === 'VERIFIED' || raw === 'RECONCILIATION_REQUIRED' || raw === 'FIRST_PROBE_PENDING') {
      return raw;
    }
    return 'FIRST_PROBE_PENDING';
  }

  getLiveLockReason(): string | null {
    const raw = this.jobs.getSetting('live_lock_reason');
    return raw && raw.length > 0 ? raw : null;
  }

  lockLiveGeneration(reason: string): void {
    this.jobs.setSetting('live_lock_reason', reason);
    this.jobs.setSetting('probe_state', 'RECONCILIATION_REQUIRED');
    this.logger.error('Live generation locked pending operator reconciliation', { reason });
  }

  reconcileLiveLock(
    actorId: string,
    nextProbeState: ProbeState = 'VERIFIED',
    note?: string,
    resolveJob?: { jobId: string; resolution: 'SPENT' | 'RELEASED' }
  ): { unlocked: boolean; remainingUncertain: number; reason?: string } {
    const now = this.clock().toISOString();
    const outcome = this.jobs.reconcileTransaction({
      actorId,
      nextProbeState,
      now,
      note,
      resolveJob
    });
    this.logger.info('Live generation reconciliation attempted', {
      actorId,
      nextProbeState,
      resolvedJobId: resolveJob?.jobId ?? null,
      resolution: resolveJob?.resolution ?? null,
      unlocked: outcome.unlocked,
      remainingUncertain: outcome.remainingUncertain,
      note
    });
    return outcome;
  }

  getUncertainReservations() {
    return this.jobs.listUncertainReservations();
  }

  recoverAfterRestart(options?: { activeLeaseMs?: number }): {
    paused: boolean;
    uncertainJobs: string[];
    failedBeforeDispatchJobs: string[];
    skippedActiveJobs: string[];
    missingAudioJobs: string[];
    readyJobs: number;
    queuedJobs: number;
  } {
    const nowDate = this.clock();
    const nowMs = nowDate.getTime();
    const now = nowDate.toISOString();
    const activeLeaseMs = options?.activeLeaseMs ?? 45_000;
    const skippedActiveJobs: string[] = [];
    const missingAudioJobs: string[] = [];

    // Atomic recovery of expired GENERATING/VALIDATING jobs inside a single transaction.
    // Distinguishes pre-dispatch (FAILED + RELEASED) from post-dispatch (UNCERTAIN + lock).
    const recoveredGen = this.generating
      ? { uncertainJobs: [], failedBeforeDispatchJobs: [] }
      : this.jobs.recoverExpiredGenerationJobs({ now, activeLeaseMs });
    const uncertainJobs = recoveredGen.uncertainJobs;
    const failedBeforeDispatchJobs = recoveredGen.failedBeforeDispatchJobs;

    // Verify existing READY audio files exist and match stored SHA-256.
    for (const job of this.jobs.list({ statuses: ['READY'], limit: 200 })) {
      if (!job.path || !existsSync(job.path)) {
        this.jobs.transition(job.id, 'FAILED', {
          errorCode: 'AUDIO_INVALID',
          note: 'Audio file missing during recovery',
          now
        });
        missingAudioJobs.push(job.id);
        continue;
      }
      if (job.sha256) {
        try {
          const actualSha = createHash('sha256').update(readFileSync(job.path)).digest('hex');
          if (actualSha !== job.sha256) {
            this.jobs.transition(job.id, 'FAILED', {
              errorCode: 'AUDIO_INVALID',
              note: 'Audio SHA-256 mismatch during recovery',
              now
            });
            missingAudioJobs.push(job.id);
          }
        } catch {
          this.jobs.transition(job.id, 'FAILED', {
            errorCode: 'AUDIO_INVALID',
            note: 'Audio unreadable during recovery',
            now
          });
          missingAudioJobs.push(job.id);
        }
      }
    }

    // Recovery of STARTING/PLAYING relies on actual OBS playback lease validity, not updatedAt age.
    const pbLease = this.jobs.getPlaybackLease();
    const pbLeaseActive =
      Boolean(pbLease.ownerId) &&
      Boolean(pbLease.leaseExpiresAt) &&
      Date.parse(pbLease.leaseExpiresAt!) > nowMs;

    for (const job of this.jobs.list({ statuses: ['STARTING', 'PLAYING'], limit: 50 })) {
      if (this.playing || pbLeaseActive) {
        skippedActiveJobs.push(job.id);
        continue;
      }
      this.jobs.transition(job.id, 'PAUSED', {
        errorCode: 'RESTART_INTERRUPTED',
        note: 'Playback lease expired; awaiting operator resume.',
        now
      });
    }

    if (!this.config.obs.autoResumeAfterRestart) {
      this.paused = true;
      this.jobs.setSetting('playback_paused', 'true');
    }

    const readyJobs = this.jobs.countByStatuses(['READY']);
    const queuedJobs = this.jobs.countByStatuses(['QUEUED']);

    this.logger.info('Recovery complete', {
      paused: this.paused,
      uncertainCount: uncertainJobs.length,
      failedBeforeDispatchCount: failedBeforeDispatchJobs.length,
      skippedActiveCount: skippedActiveJobs.length,
      missingAudioCount: missingAudioJobs.length,
      readyJobs,
      queuedJobs
    });

    return {
      paused: this.paused,
      uncertainJobs,
      failedBeforeDispatchJobs,
      skippedActiveJobs,
      missingAudioJobs,
      readyJobs,
      queuedJobs
    };
  }

  getActiveWorkers() {
    const activeJobs = this.jobs
      .list({ statuses: ['GENERATING', 'VALIDATING'], limit: 50 })
      .map((j) => ({
        jobId: j.id,
        status: j.status,
        executionMode: j.executionMode,
        workerId: j.workerId,
        leaseExpiresAt: j.leaseExpiresAt,
        fencingToken: j.fencingToken,
        dispatchedAt: j.dispatchedAt
      }));
    return {
      generationWorkers: activeJobs,
      playbackLease: this.jobs.getPlaybackLease()
    };
  }

  checkIntegrity() {
    const missingOrCorruptAudio: Array<{ jobId: string; reason: string }> = [];
    for (const job of this.jobs.list({ statuses: ['READY'], limit: 200 })) {
      if (!job.path || !existsSync(job.path)) {
        missingOrCorruptAudio.push({ jobId: job.id, reason: 'FILE_MISSING' });
        continue;
      }
      if (job.sha256) {
        try {
          const actual = createHash('sha256').update(readFileSync(job.path)).digest('hex');
          if (actual !== job.sha256) {
            missingOrCorruptAudio.push({ jobId: job.id, reason: 'SHA256_MISMATCH' });
          }
        } catch {
          missingOrCorruptAudio.push({ jobId: job.id, reason: 'FILE_UNREADABLE' });
        }
      }
    }
    const uncertainReservations = this.jobs.listUncertainReservations();
    return {
      ok: missingOrCorruptAudio.length === 0 && uncertainReservations.length === 0,
      missingOrCorruptAudio,
      uncertainReservationsCount: uncertainReservations.length,
      uncertainReservations
    };
  }

  getRecoveryDiagnostics() {
    const nowMs = this.clock().getTime();
    const expiredGenerationJobs = this.jobs
      .list({ statuses: ['GENERATING', 'VALIDATING'], limit: 50 })
      .filter((j) => !j.leaseExpiresAt || Date.parse(j.leaseExpiresAt) <= nowMs)
      .map((j) => ({
        jobId: j.id,
        status: j.status,
        dispatchedAt: j.dispatchedAt,
        leaseExpiresAt: j.leaseExpiresAt
      }));
    return {
      probeState: this.getProbeState(),
      liveLockReason: this.getLiveLockReason(),
      paused: this.paused,
      expiredGenerationJobs,
      playbackLease: this.jobs.getPlaybackLease(),
      uncertainCount: this.jobs.listUncertainReservations().length
    };
  }

  async handleCommand(envelope: CommandEnvelope): Promise<CommandResult> {
    const parsed = parseChatCommand(envelope.text, {
      songCommand: this.config.twitch.commands.song,
      instrumentalCommand: this.config.twitch.commands.instrumental,
      adminCommand: this.config.twitch.commands.admin,
      maxPromptChars: this.config.twitch.maxPromptChars,
      allowedRoles: this.config.twitch.allowedRoles
    });

    if (!parsed) {
      return { accepted: false, message: '' };
    }

    try {
      assertAuthorized(envelope.roles, this.config.twitch.allowedRoles, parsed.kind);

      switch (parsed.kind) {
        case 'song':
          return await this.enqueueGeneration({
            source: envelope.source,
            eventId: envelope.eventId,
            actorId: envelope.actorId,
            roles: envelope.roles,
            prompt: parsed.prompt ?? '',
            mode: 'vocal',
            live: this.config.mode === 'live'
          });
        case 'instrumental':
          return await this.enqueueGeneration({
            source: envelope.source,
            eventId: envelope.eventId,
            actorId: envelope.actorId,
            roles: envelope.roles,
            prompt: parsed.prompt ?? '',
            mode: 'instrumental',
            live: this.config.mode === 'live'
          });
        case 'status': {
          const health = await this.getHealth();
          const msg = health.paused
            ? `Stan: PAUSED | Kolejka: ${health.queueDepth} | Tryb: ${health.mode}`
            : `Stan: ${health.activeJobId ? `PLAYING (${health.activeJobId})` : 'IDLE'} | Kolejka: ${health.queueDepth} | Tryb: ${health.mode}`;
          await this.safeReply(envelope, msg);
          return { accepted: true, message: msg };
        }
        case 'skip':
          return await this.skip(envelope.actorId, envelope);
        case 'stop':
          return await this.stop(envelope.actorId, envelope);
        case 'resume':
          return await this.resume(envelope.actorId, envelope);
      }
    } catch (error) {
      const code = isAppError(error) ? error.code : 'PROVIDER_ERROR';
      const message = isAppError(error) ? error.message : 'Wystąpił nieoczekiwany błąd.';
      await this.safeReply(envelope, message);
      return { accepted: false, message, errorCode: code };
    }
  }

  async enqueueGeneration(input: {
    source: CommandSource;
    eventId?: string;
    actorId: string;
    roles: Role[];
    prompt: string;
    mode: MusicMode;
    live?: boolean;
  }): Promise<CommandResult> {
    assertAuthorized(
      input.roles,
      this.config.twitch.allowedRoles,
      input.mode === 'vocal' ? 'song' : 'instrumental'
    );
    const cleanedPrompt = validatePrompt(input.prompt, this.config.twitch.maxPromptChars);

    if (input.source === 'twitch' && this.config.twitch.cooldownSeconds > 0) {
      const lastIso = this.jobs.getLastActorRequestTime(input.actorId);
      if (lastIso) {
        const elapsedSec = (this.clock().getTime() - Date.parse(lastIso)) / 1000;
        if (elapsedSec < this.config.twitch.cooldownSeconds) {
          const waitSec = Math.ceil(this.config.twitch.cooldownSeconds - elapsedSec);
          throw new AppError(
            'COOLDOWN_ACTIVE',
            `Poczekaj ${waitSec} s przed kolejną prośbą o utwór.`,
            { status: 429, details: { waitSec } }
          );
        }
      }
    }

    const requestedLive = input.live === true;
    const billingDecision = this.billingGuard.evaluate({
      requestedLive,
      estimatedCostUsdCents: this.config.google.costPerRequestUsdCents,
      probeState: this.getProbeState(),
      liveLockReason: this.getLiveLockReason()
    });

    if (!billingDecision.allowed) {
      throw new AppError(
        billingDecision.reasonCode as AppError['code'],
        billingDecision.message,
        { status: 403 }
      );
    }

    const executionMode: ExecutionMode = billingDecision.mode;
    const now = this.clock();
    const nowIso = now.toISOString();
    const jobId = `job_${randomUUID().slice(0, 8)}`;
    const dedupKey = input.eventId
      ? `${input.source}:${input.eventId}`
      : `${input.source}:${randomUUID()}`;
    const reserveBudget = executionMode === 'live';

    const job = this.jobs.enqueueWithBudget({
      id: jobId,
      dedupKey,
      source: input.source,
      actorId: input.actorId,
      prompt: cleanedPrompt,
      mode: input.mode,
      executionMode,
      model: this.config.google.model,
      dayUtc: utcDayKey(now),
      monthUtc: utcMonthKey(now),
      amountUsdCents: this.config.google.costPerRequestUsdCents,
      maxPending: this.config.queue.maxPending,
      maxRequestsPerDay: Math.min(
        this.config.billing.maxRequestsPerDay,
        this.config.queue.maxRequestsPerDay
      ),
      maxDailyUsdCents: Math.min(
        this.config.billing.maxDailyUsdCents,
        this.config.queue.maxDailyUsdCents
      ),
      maxMonthlyUsdCents: this.config.billing.maxMonthlyUsdCents,
      now: nowIso,
      reserveBudget
    });

    const queueDepth = this.jobs.countByStatuses(['QUEUED', 'GENERATING', 'VALIDATING', 'READY']);
    this.logger.info('Job enqueued', {
      jobId: job.id,
      mode: job.mode,
      executionMode: job.executionMode,
      source: job.source,
      prompt: job.prompt,
      queueDepth
    });

    return {
      accepted: true,
      job,
      message: `Przyjęto ${job.id} (${job.mode === 'vocal' ? 'wokal' : 'instrumental'}, ${job.executionMode}), pozycja w kolejce: ${queueDepth}.`
    };
  }

  async processNextGeneration(targetJobId?: string): Promise<JobRecord | null> {
    // Panic stop halts ALL further generation dispatches until operator resumes.
    if (this.generating || this.paused) return null;

    const attemptId = `att_${randomUUID().slice(0, 8)}`;
    const workerId = `worker_${process.pid}_${attemptId}`;
    const leaseDurationMs = 45_000;
    const heartbeatIntervalMs = 15_000;
    const claimNow = this.clock();
    const claimed = this.jobs.claimQueuedJob({
      jobId: targetJobId,
      attemptId,
      workerId,
      leaseExpiresAt: new Date(claimNow.getTime() + leaseDurationMs).toISOString(),
      now: claimNow.toISOString()
    });
    if (!claimed) return null;

    this.generating = true;
    const controller = new AbortController();
    this.activeAbortController = controller;
    let dispatchedToPaidProvider = false;
    const isLiveJob = claimed.executionMode === 'live';

    const heartbeatTimer = setInterval(() => {
      try {
        const hbNow = this.clock();
        const renewed = this.jobs.renewJobLease({
          jobId: claimed.id,
          workerId,
          fencingToken: claimed.fencingToken,
          leaseExpiresAt: new Date(hbNow.getTime() + leaseDurationMs).toISOString(),
          now: hbNow.toISOString()
        });
        if (!renewed) {
          controller.abort(new Error('Lease lost during generation'));
        }
      } catch {
        // Best-effort heartbeat; failure will allow recovery once lease expires.
      }
    }, heartbeatIntervalMs);
    heartbeatTimer.unref?.();

    try {
      let providerToUse: MusicProvider;

      if (!isLiveJob) {
        // Guaranteed mock execution: NEVER touches liveProvider regardless of config.mode.
        if (this.mockProvider.isPaid) {
          throw new AppError(
            'BILLING_BLOCKED',
            'Refusing to run mock job on a paid provider (fail-closed).',
            { status: 403 }
          );
        }
        providerToUse = this.mockProvider;
      } else {
        if (!this.liveProvider) {
          throw new AppError(
            'BILLING_BLOCKED',
            'Live provider is not configured (fail-closed).',
            { status: 403 }
          );
        }
        const reservation = this.budget.getReservation(claimed.id);
        if (!reservation || reservation.status !== 'RESERVED') {
          throw new AppError(
            'BILLING_BLOCKED',
            'Missing valid RESERVED budget entry at dispatch time (fail-closed).',
            { status: 403 }
          );
        }
        // Re-check BillingGuard IMMEDIATELY before dispatch (TTL, lock, probe, key, project, balance).
        // Pass the reservation's original period so we never subtract from a different day/month.
        const dispatchCheck = this.billingGuard.evaluate({
          requestedLive: true,
          estimatedCostUsdCents: reservation.amountUsdCents,
          existingReservationCents: reservation.amountUsdCents,
          existingReservationDayUtc: reservation.dayUtc,
          existingReservationMonthUtc: reservation.monthUtc,
          probeState: this.getProbeState(),
          liveLockReason: this.getLiveLockReason()
        });
        if (!dispatchCheck.allowed) {
          throw new AppError(
            dispatchCheck.reasonCode as AppError['code'],
            dispatchCheck.message,
            { status: 403 }
          );
        }
        // Atomically verify dispatch-period limits and redate reservation inside one BEGIN IMMEDIATE txn.
        const dispatchNow = this.clock();
        const atomicDispatch = this.budget.authorizeAndRedateDispatch({
          jobId: claimed.id,
          dayUtc: utcDayKey(dispatchNow),
          monthUtc: utcMonthKey(dispatchNow),
          maxRequestsPerDay: Math.min(
            this.config.billing.maxRequestsPerDay,
            this.config.queue.maxRequestsPerDay
          ),
          maxDailyUsdCents: Math.min(
            this.config.billing.maxDailyUsdCents,
            this.config.queue.maxDailyUsdCents
          ),
          maxMonthlyUsdCents: this.config.billing.maxMonthlyUsdCents,
          now: dispatchNow.toISOString()
        });
        if (!atomicDispatch.allowed) {
          throw new AppError(
            atomicDispatch.reasonCode as AppError['code'],
            atomicDispatch.message,
            { status: 403 }
          );
        }
        // Durable dispatch intent + fencing check immediately before external API call.
        const intentOk = this.jobs.recordDispatchIntent({
          jobId: claimed.id,
          workerId,
          fencingToken: claimed.fencingToken,
          now: dispatchNow.toISOString()
        });
        if (!intentOk) {
          throw new AppError(
            'BILLING_BLOCKED',
            'Lost worker lease/fencing token before paid API dispatch (fail-closed).',
            { status: 409 }
          );
        }
        providerToUse = this.liveProvider;
        dispatchedToPaidProvider = true;
      }

      const artifact = await providerToUse.generate(
        {
          jobId: claimed.id,
          prompt: claimed.prompt,
          mode: claimed.mode,
          language: this.config.google.language,
          targetDurationSec: this.config.google.defaultDurationSec,
          model: claimed.model,
          createdAt: claimed.createdAt
        },
        controller.signal
      );

      const validating = this.jobs.markValidating({
        jobId: claimed.id,
        workerId,
        fencingToken: claimed.fencingToken,
        providerInteractionId: artifact.optionalProviderInteractionId ?? null,
        now: this.clock().toISOString()
      });
      if (!validating) {
        this.logger.warn('Stale worker prevented from entering VALIDATING', {
          jobId: claimed.id,
          workerId,
          fencingToken: claimed.fencingToken
        });
        return this.jobs.getById(claimed.id);
      }

      const lockAfterProbe =
        isLiveJob &&
        this.config.billing.requireFirstProbeReconciliation &&
        this.getProbeState() === 'FIRST_PROBE_PENDING'
          ? `first_probe_awaiting_reconciliation:${claimed.id}`
          : null;

      const persisted = await this.audioStorage.persist(artifact, claimed.id);
      const ready = this.jobs.completeGeneration({
        jobId: claimed.id,
        workerId,
        fencingToken: claimed.fencingToken,
        isLive: isLiveJob,
        lockReason: lockAfterProbe,
        path: persisted.absolutePath,
        sha256: persisted.sha256,
        mime: persisted.mime,
        sizeBytes: persisted.sizeBytes,
        durationMs: persisted.durationMs,
        lyrics: artifact.optionalLyrics ?? null,
        now: this.clock().toISOString()
      });
      if (!ready) {
        this.logger.warn('Stale worker prevented from completing job', {
          jobId: claimed.id,
          workerId,
          fencingToken: claimed.fencingToken
        });
        return this.jobs.getById(claimed.id);
      }

      this.logger.info('Job generated and validated', {
        jobId: ready.id,
        executionMode: ready.executionMode,
        bytes: ready.sizeBytes,
        durationMs: ready.durationMs,
        sha256: ready.sha256
      });

      return ready;
    } catch (error) {
      const now = this.clock().toISOString();
      const errCode = isAppError(error) ? error.code : 'PROVIDER_ERROR';

      // Once a paid request has been dispatched, ANY ambiguous or post-response error
      // (including audio validation/storage errors) MUST stay UNCERTAIN and lock live.
      const isUncertain =
        dispatchedToPaidProvider &&
        (errCode === 'PROVIDER_UNCERTAIN' ||
          errCode === 'PROVIDER_TIMEOUT' ||
          errCode === 'PROVIDER_NO_AUDIO' ||
          errCode === 'AUDIO_INVALID' ||
          errCode === 'AUDIO_TOO_LARGE' ||
          errCode === 'AUDIO_PATH_INVALID' ||
          !isAppError(error));

      const current = this.jobs.getById(claimed.id);
      if (current && (current.status === 'GENERATING' || current.status === 'VALIDATING')) {
        if (isUncertain) {
          this.jobs.markUncertain({
            jobId: claimed.id,
            workerId,
            fencingToken: claimed.fencingToken,
            isLive: isLiveJob,
            errorCode: errCode,
            note: 'Paid outcome uncertain after dispatch; live worker locked (atomic)',
            lockReason: `${errCode}:${claimed.id}`,
            now
          });
        } else {
          this.jobs.failGeneration({
            jobId: claimed.id,
            workerId,
            fencingToken: claimed.fencingToken,
            isLive: isLiveJob,
            errorCode: errCode,
            note: dispatchedToPaidProvider
              ? 'Provider rejected request before billing (atomic)'
              : 'Blocked before dispatch (atomic)',
            now
          });
        }
      }

      this.logger.warn('Generation failed', {
        jobId: claimed.id,
        executionMode: claimed.executionMode,
        errorCode: errCode,
        uncertain: isUncertain
      });
      return this.jobs.getById(claimed.id);
    } finally {
      clearInterval(heartbeatTimer);
      this.generating = false;
      this.activeAbortController = null;
    }
  }

  async playJob(jobId: string): Promise<JobRecord> {
    if (this.paused) {
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        'Odtwarzanie jest wstrzymane (!music stop). Użyj !music resume jako operator.',
        { status: 409 }
      );
    }
    if (this.playing || this.activePlaybackJobId) {
      throw new AppError('INVALID_STATE_TRANSITION', 'Inny utwór jest już odtwarzany.', {
        status: 409
      });
    }

    const job = this.jobs.getById(jobId);
    if (!job) {
      throw new AppError('JOB_NOT_FOUND', `Nie znaleziono zadania: ${jobId}`, { status: 404 });
    }
    if (job.status !== 'READY' || !job.path) {
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        `Zadanie ${jobId} nie jest gotowe do odtwarzania (stan: ${job.status}).`,
        { status: 409 }
      );
    }

    const exists = await this.audioStorage.exists(job.path);
    if (!exists) {
      this.jobs.transition(job.id, 'FAILED', {
        errorCode: 'AUDIO_INVALID',
        note: 'Audio file missing before playback',
        now: this.clock().toISOString()
      });
      throw new AppError('AUDIO_INVALID', `Plik audio dla ${jobId} nie istnieje.`, { status: 404 });
    }

    this.playing = true;
    const playbackLeaseMs = 30_000;
    const pbNow = this.clock();
    const gotPlaybackLease = this.jobs.acquirePlaybackLease({
      ownerId: this.playbackOwnerId,
      leaseExpiresAt: new Date(pbNow.getTime() + playbackLeaseMs).toISOString(),
      now: pbNow.toISOString()
    });
    if (!gotPlaybackLease) {
      this.playing = false;
      throw new AppError(
        'INVALID_STATE_TRANSITION',
        'Inny proces aktualnie kontroluje odtwarzacz OBS (playback lease aktywny).',
        { status: 409 }
      );
    }

    try {
      this.jobs.transition(job.id, 'STARTING', { now: this.clock().toISOString() });
      await this.playback.connect();
      await this.playback.prepare(job.path, job.id);
      await this.playback.play(job.id);
      await this.playback.setIconVisibility?.(true);

      this.activePlaybackJobId = job.id;
      if (this.playbackHeartbeat) clearInterval(this.playbackHeartbeat);
      this.playbackHeartbeat = setInterval(() => {
        const hbNow = this.clock();
        const renewed = this.jobs.renewPlaybackLease({
          ownerId: this.playbackOwnerId,
          leaseExpiresAt: new Date(hbNow.getTime() + playbackLeaseMs).toISOString(),
          now: hbNow.toISOString()
        });
        if (!renewed) {
          this.logger.warn('Lost OBS playback lease during playback; relinquishing local control', {
            jobId: this.activePlaybackJobId,
            ownerId: this.playbackOwnerId
          });
          this.activePlaybackJobId = null;
          if (this.playbackHeartbeat) {
            clearInterval(this.playbackHeartbeat);
            this.playbackHeartbeat = null;
          }
        }
      }, 10_000);
      this.playbackHeartbeat.unref?.();

      const playing = this.jobs.transition(job.id, 'PLAYING', {
        note: 'Playback started in OBS',
        now: this.clock().toISOString()
      });
      this.logger.info('Playback started', { jobId: playing.id });
      return playing;
    } catch (error) {
      this.activePlaybackJobId = null;
      if (this.playbackHeartbeat) {
        clearInterval(this.playbackHeartbeat);
        this.playbackHeartbeat = null;
      }
      this.jobs.releasePlaybackLease(this.playbackOwnerId);
      const current = this.jobs.getById(job.id);
      if (current && current.status === 'STARTING') {
        this.jobs.transition(job.id, 'PAUSED', {
          errorCode: isAppError(error) ? error.code : 'OBS_DISCONNECTED',
          note: 'OBS unavailable; audio preserved for retry without regeneration',
          now: this.clock().toISOString()
        });
      }
      throw error;
    } finally {
      this.playing = false;
    }
  }

  async processNextPlayback(): Promise<JobRecord | null> {
    if (this.paused || this.playing || this.activePlaybackJobId || !this.config.obs.autoPlay) {
      return null;
    }
    const nextReady = this.jobs.list({ statuses: ['READY'], limit: 1 })[0];
    if (!nextReady) return null;
    return await this.playJob(nextReady.id);
  }

  async handlePlaybackEnded(event: PlaybackEndedEvent): Promise<void> {
    if (!this.activePlaybackJobId) return;
    if (event.jobId && event.jobId !== this.activePlaybackJobId) {
      return;
    }
    const jobId = this.activePlaybackJobId;
    this.activePlaybackJobId = null;
    if (this.playbackHeartbeat) {
      clearInterval(this.playbackHeartbeat);
      this.playbackHeartbeat = null;
    }
    this.jobs.releasePlaybackLease(this.playbackOwnerId);
    const job = this.jobs.getById(jobId);
    if (job && job.status === 'PLAYING') {
      this.jobs.transition(job.id, event.reason === 'error' ? 'FAILED' : 'COMPLETED', {
        errorCode: event.reason === 'error' ? 'OBS_PLAYBACK_FAILED' : null,
        note: `Playback finished (${event.reason})`,
        now: event.endedAt
      });
    }
    if (this.config.overlay.showOnlyWhenPlaying) {
      await this.playback.setIconVisibility?.(false);
    }
    this.logger.info('Playback ended', { jobId, reason: event.reason });
  }

  async skip(actorId: string, envelope?: CommandEnvelope): Promise<CommandResult> {
    const activeId = this.activePlaybackJobId;
    await this.playback.stop();
    this.releasePlaybackControl();
    if (activeId) {
      this.activePlaybackJobId = null;
      const job = this.jobs.getById(activeId);
      if (job && (job.status === 'PLAYING' || job.status === 'STARTING')) {
        this.jobs.transition(job.id, 'CANCELLED', {
          note: `Skipped by ${actorId}`,
          now: this.clock().toISOString()
        });
      }
    }
    const msg = activeId
      ? `Pominięto utwór ${activeId}.`
      : 'Brak aktywnego utworu do pominięcia.';
    await this.safeReply(envelope, msg);
    this.logger.info('Skip executed', { actorId, skippedJobId: activeId });
    return { accepted: true, message: msg };
  }

  async stop(actorId: string, envelope?: CommandEnvelope): Promise<CommandResult> {
    this.paused = true;
    this.jobs.setSetting('playback_paused', 'true');
    const activeId = this.activePlaybackJobId;
    this.activePlaybackJobId = null;
    this.activeAbortController?.abort();
    this.releasePlaybackControl();

    let obsStopFailed = false;
    try {
      await this.playback.stop();
      if (this.config.overlay.showOnlyWhenPlaying) {
        await this.playback.setIconVisibility?.(false);
      }
    } catch (error) {
      obsStopFailed = true;
      this.logger.warn('OBS stop returned error during panic stop', {
        error: error instanceof Error ? error.message : String(error)
      });
    }

    if (activeId) {
      const job = this.jobs.getById(activeId);
      if (job && (job.status === 'PLAYING' || job.status === 'STARTING')) {
        this.jobs.transition(job.id, 'CANCELLED', {
          note: obsStopFailed
            ? `Panic stop requested by ${actorId} (OBS stop failed)`
            : `Panic stop by ${actorId}`,
          now: this.clock().toISOString()
        });
      }
    }

    const msg = obsStopFailed
      ? 'UWAGA: wstrzymano kolejkę, ale zatrzymanie audio w OBS nie powiodło się — wycisz źródło AI Music ręcznie!'
      : 'STOP: natychmiast zatrzymano muzykę i wstrzymano kolejkę. Operator musi użyć !music resume.';
    await this.safeReply(envelope, msg);
    this.logger.warn('Panic stop executed', { actorId, stoppedJobId: activeId, obsStopFailed });
    return {
      accepted: !obsStopFailed,
      message: msg,
      errorCode: obsStopFailed ? 'OBS_PLAYBACK_FAILED' : undefined
    };
  }

  async resume(actorId: string, envelope?: CommandEnvelope): Promise<CommandResult> {
    this.paused = false;
    this.jobs.setSetting('playback_paused', 'false');

    const now = this.clock().toISOString();
    for (const job of this.jobs.list({ statuses: ['PAUSED'], limit: 50 })) {
      const target = job.path ? 'READY' : 'QUEUED';
      this.jobs.transition(job.id, target, {
        note: `Resumed by ${actorId}`,
        now
      });
    }

    const msg = 'Wznowiono odtwarzanie muzyki.';
    await this.safeReply(envelope, msg);
    this.logger.info('Playback resumed', { actorId });
    return { accepted: true, message: msg };
  }

  async runCleanup(): Promise<number> {
    const activePaths = new Set<string>();
    for (const job of this.jobs.list({ statuses: [...ACTIVE_AUDIO_STATUSES], limit: 200 })) {
      if (job.path) activePaths.add(job.path);
    }

    const cutoffIso = new Date(
      this.clock().getTime() - this.config.storage.retentionHours * 3600 * 1000
    ).toISOString();

    for (const expired of this.jobs.getExpiredAudioJobs(cutoffIso)) {
      if (expired.path && !activePaths.has(expired.path)) {
        await this.audioStorage.remove(expired.path);
        this.jobs.clearAudioPath(expired.id, this.clock().toISOString());
      }
    }

    return await this.audioStorage.pruneExpired(this.config.storage.retentionHours, activePaths);
  }

  getQueue(): JobRecord[] {
    return this.jobs.list({
      statuses: [
        'QUEUED',
        'GENERATING',
        'VALIDATING',
        'READY',
        'STARTING',
        'PLAYING',
        'PAUSED',
        'UNCERTAIN'
      ],
      limit: 50
    });
  }

  getJob(jobId: string): { job: JobRecord; events: JobEventRecord[] } | null {
    const job = this.jobs.getById(jobId);
    if (!job) return null;
    return { job, events: this.jobs.getEvents(jobId) };
  }

  getBudgetSummary(): BudgetSummary {
    const now = this.clock();
    return this.budget.getSummary(utcDayKey(now), utcMonthKey(now));
  }

  getOverlayState(): OverlayState {
    const nowIso = this.clock().toISOString();
    const queueDepth = this.jobs.countByStatuses(['QUEUED', 'READY']);
    if (this.paused) {
      return {
        status: 'PAUSED',
        jobId: null,
        mode: null,
        queueDepth,
        paused: true,
        showOnlyWhenPlaying: this.config.overlay.showOnlyWhenPlaying,
        updatedAt: nowIso
      };
    }
    if (this.activePlaybackJobId) {
      const job = this.jobs.getById(this.activePlaybackJobId);
      return {
        status: 'PLAYING',
        jobId: this.activePlaybackJobId,
        mode: job?.mode ?? null,
        queueDepth,
        paused: false,
        showOnlyWhenPlaying: this.config.overlay.showOnlyWhenPlaying,
        updatedAt: nowIso
      };
    }
    const genJob = this.jobs.list({
      statuses: ['GENERATING', 'VALIDATING', 'STARTING'],
      limit: 1
    })[0];
    if (genJob) {
      return {
        status: genJob.status as 'GENERATING' | 'VALIDATING' | 'STARTING',
        jobId: genJob.id,
        mode: genJob.mode,
        queueDepth,
        paused: false,
        showOnlyWhenPlaying: this.config.overlay.showOnlyWhenPlaying,
        updatedAt: nowIso
      };
    }
    return {
      status: 'IDLE',
      jobId: null,
      mode: null,
      queueDepth,
      paused: false,
      showOnlyWhenPlaying: this.config.overlay.showOnlyWhenPlaying,
      updatedAt: nowIso
    };
  }

  async getHealth(): Promise<HealthReport> {
    const obsStatus = await this.playback.getStatus();
    const inspection = this.billingGuard.inspect();
    const summary = this.getBudgetSummary();
    const queueDepth = this.jobs.countByStatuses(['QUEUED', 'GENERATING', 'VALIDATING', 'READY']);
    const liveLockReason = this.getLiveLockReason();

    const obsHealthy =
      this.config.mode === 'mock' ? true : obsStatus.connected && obsStatus.sourceExists;
    return {
      status: obsHealthy && !liveLockReason ? 'ok' : 'degraded',
      mode: this.config.mode,
      allowPaidGeneration: this.config.allowPaidGeneration,
      paused: this.paused,
      queueDepth,
      activeJobId: this.activePlaybackJobId,
      obs: {
        connected: obsStatus.connected,
        sourceName: obsStatus.sourceName,
        sourceExists: obsStatus.sourceExists,
        mediaState: obsStatus.mediaState
      },
      billing: {
        policy: this.config.billing.policy,
        failClosed: this.config.billing.failClosed,
        probeState: this.getProbeState(),
        liveLocked: Boolean(liveLockReason),
        liveLockReason,
        uncertainCount: this.jobs.listUncertainReservations().length,
        hasGeminiKey: inspection.hasGeminiKey,
        projectBinding: inspection.projectBinding,
        confirmationStatus: inspection.confirmationStatus,
        dailyRequests: summary.dailyRequests,
        dailyReservedUsdCents:
          summary.dailyReservedUsdCents +
          summary.dailySpentUsdCents +
          summary.dailyUncertainUsdCents,
        monthlyReservedUsdCents:
          summary.monthlyReservedUsdCents +
          summary.monthlySpentUsdCents +
          summary.monthlyUncertainUsdCents
      },
      overlay: {
        enabled: this.config.overlay.enabled,
        url: this.getOverlayUrl?.() ?? null,
        iconPath: this.config.overlay.iconPath
      },
      model: this.config.google.model
    };
  }

  private async safeReply(envelope: CommandEnvelope | undefined, message: string): Promise<void> {
    if (!this.chat || !envelope || envelope.source !== 'twitch' || !message) return;
    try {
      await this.chat.reply(envelope.channelId, message);
    } catch (error) {
      this.logger.warn('Failed to send chat reply', {
        error: error instanceof Error ? error.message : String(error)
      });
    }
  }
}
