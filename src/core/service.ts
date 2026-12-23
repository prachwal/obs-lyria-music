import { randomUUID } from 'node:crypto';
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
  HealthReport,
  JobEventRecord,
  JobRecord,
  JobRepository,
  MusicMode,
  MusicProvider,
  OverlayState,
  PlaybackEndedEvent,
  PlaybackPort,
  Role
} from './types.js';

export interface MusicServiceDependencies {
  config: AppConfig;
  jobs: JobRepository;
  budget: BudgetRepository;
  billingGuard: BillingGuard;
  provider: MusicProvider;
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
  private readonly provider: MusicProvider;
  private readonly audioStorage: AudioStorage;
  private readonly playback: PlaybackPort;
  private readonly chat?: ChatPort;
  private readonly logger: Logger;
  private readonly clock: () => Date;
  private readonly getOverlayUrl?: () => string | null;

  private paused = false;
  private activePlaybackJobId: string | null = null;
  private generating = false;
  private playing = false;
  private unsubscribeEnded?: () => void;
  private activeAbortController: AbortController | null = null;

  constructor(deps: MusicServiceDependencies) {
    this.config = deps.config;
    this.jobs = deps.jobs;
    this.budget = deps.budget;
    this.billingGuard = deps.billingGuard;
    this.provider = deps.provider;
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

  dispose(): void {
    this.unsubscribeEnded?.();
    this.unsubscribeEnded = undefined;
    this.activeAbortController?.abort();
    this.activeAbortController = null;
  }

  recoverAfterRestart(): { paused: boolean; uncertainJobs: string[]; readyJobs: number; queuedJobs: number } {
    const now = this.clock().toISOString();
    const uncertainJobs: string[] = [];

    for (const job of this.jobs.list({ statuses: ['GENERATING'], limit: 50 })) {
      this.jobs.transition(job.id, 'UNCERTAIN', {
        errorCode: 'RESTART_INTERRUPTED',
        note: 'Interrupted during generation; manual billing check required.',
        now
      });
      this.budget.updateReservationStatus(job.id, 'UNCERTAIN', now);
      uncertainJobs.push(job.id);
    }

    for (const job of this.jobs.list({ statuses: ['STARTING', 'PLAYING'], limit: 50 })) {
      this.jobs.transition(job.id, 'PAUSED', {
        errorCode: 'RESTART_INTERRUPTED',
        note: 'Playback interrupted by restart; awaiting operator resume.',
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
      readyJobs,
      queuedJobs
    });

    return { paused: this.paused, uncertainJobs, readyJobs, queuedJobs };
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
    assertAuthorized(input.roles, this.config.twitch.allowedRoles, input.mode === 'vocal' ? 'song' : 'instrumental');
    const cleanedPrompt = validatePrompt(input.prompt, this.config.twitch.maxPromptChars);

    // Cooldown check for chat/non-system requests.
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
      estimatedCostUsdCents: this.config.google.costPerRequestUsdCents
    });

    if (!billingDecision.allowed) {
      throw new AppError(
        billingDecision.reasonCode as AppError['code'],
        billingDecision.message,
        { status: 403 }
      );
    }

    const now = this.clock();
    const nowIso = now.toISOString();
    const jobId = `job_${randomUUID().slice(0, 8)}`;
    const dedupKey = input.eventId ? `${input.source}:${input.eventId}` : `${input.source}:${randomUUID()}`;
    const reserveBudget = billingDecision.mode === 'live';

    const job = this.jobs.enqueueWithBudget({
      id: jobId,
      dedupKey,
      source: input.source,
      actorId: input.actorId,
      prompt: cleanedPrompt,
      mode: input.mode,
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
      source: job.source,
      prompt: job.prompt,
      billingMode: billingDecision.mode,
      queueDepth
    });

    return {
      accepted: true,
      job,
      message: `Przyjęto ${job.id} (${job.mode === 'vocal' ? 'wokal' : 'instrumental'}), pozycja w kolejce: ${queueDepth}.`
    };
  }

  async processNextGeneration(): Promise<JobRecord | null> {
    if (this.generating) return null;
    const next = this.jobs.list({ statuses: ['QUEUED'], limit: 1 })[0];
    if (!next) return null;

    this.generating = true;
    const attemptId = `att_${randomUUID().slice(0, 8)}`;
    const controller = new AbortController();
    this.activeAbortController = controller;

    try {
      const nowIso = this.clock().toISOString();
      this.jobs.transition(next.id, 'GENERATING', { attemptId, now: nowIso });

      const artifact = await this.provider.generate(
        {
          jobId: next.id,
          prompt: next.prompt,
          mode: next.mode,
          language: this.config.google.language,
          targetDurationSec: this.config.google.defaultDurationSec,
          model: next.model,
          createdAt: next.createdAt
        },
        controller.signal
      );

      this.jobs.transition(next.id, 'VALIDATING', {
        providerInteractionId: artifact.optionalProviderInteractionId ?? null,
        now: this.clock().toISOString()
      });

      const persisted = await this.audioStorage.persist(artifact, next.id);
      const ready = this.jobs.transition(next.id, 'READY', {
        path: persisted.absolutePath,
        sha256: persisted.sha256,
        mime: persisted.mime,
        sizeBytes: persisted.sizeBytes,
        durationMs: persisted.durationMs,
        lyrics: artifact.optionalLyrics ?? null,
        note: 'Audio validated and persisted',
        now: this.clock().toISOString()
      });

      const reservation = this.budget.getReservation(next.id);
      if (reservation) {
        this.budget.updateReservationStatus(next.id, 'SPENT', this.clock().toISOString());
      }

      this.logger.info('Job generated and validated', {
        jobId: ready.id,
        bytes: ready.sizeBytes,
        durationMs: ready.durationMs,
        sha256: ready.sha256
      });

      return ready;
    } catch (error) {
      const now = this.clock().toISOString();
      const errCode = isAppError(error) ? error.code : 'PROVIDER_ERROR';
      const isUncertain =
        errCode === 'PROVIDER_UNCERTAIN' ||
        errCode === 'PROVIDER_TIMEOUT' ||
        (this.provider.isPaid && !isAppError(error));

      const current = this.jobs.getById(next.id);
      if (current && (current.status === 'GENERATING' || current.status === 'VALIDATING')) {
        const target = isUncertain ? 'UNCERTAIN' : 'FAILED';
        this.jobs.transition(next.id, target, {
          errorCode: errCode,
          note: isUncertain ? 'Outcome unknown; no automatic retry' : 'Generation failed',
          now
        });
        const reservation = this.budget.getReservation(next.id);
        if (reservation) {
          this.budget.updateReservationStatus(next.id, isUncertain ? 'UNCERTAIN' : 'RELEASED', now);
        }
      }

      this.logger.warn('Generation failed', { jobId: next.id, errorCode: errCode, uncertain: isUncertain });
      return this.jobs.getById(next.id);
    } finally {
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
    try {
      this.jobs.transition(job.id, 'STARTING', { now: this.clock().toISOString() });
      await this.playback.connect();
      await this.playback.prepare(job.path, job.id);
      await this.playback.play(job.id);
      await this.playback.setIconVisibility?.(true);

      this.activePlaybackJobId = job.id;
      const playing = this.jobs.transition(job.id, 'PLAYING', {
        note: 'Playback started in OBS',
        now: this.clock().toISOString()
      });
      this.logger.info('Playback started', { jobId: playing.id });
      return playing;
    } catch (error) {
      this.activePlaybackJobId = null;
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
      // Ignore stale events from previous jobs.
      return;
    }
    const jobId = this.activePlaybackJobId;
    this.activePlaybackJobId = null;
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
    const msg = activeId ? `Pominięto utwór ${activeId}.` : 'Brak aktywnego utworu do pominięcia.';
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

    try {
      await this.playback.stop();
      if (this.config.overlay.showOnlyWhenPlaying) {
        await this.playback.setIconVisibility?.(false);
      }
    } catch (error) {
      this.logger.warn('OBS stop returned error during panic stop', {
        error: error instanceof Error ? error.message : String(error)
      });
    }

    if (activeId) {
      const job = this.jobs.getById(activeId);
      if (job && (job.status === 'PLAYING' || job.status === 'STARTING')) {
        this.jobs.transition(job.id, 'CANCELLED', {
          note: `Panic stop by ${actorId}`,
          now: this.clock().toISOString()
        });
      }
    }

    const msg = 'STOP: natychmiast zatrzymano muzykę i wstrzymano kolejkę. Operator musi użyć !music resume.';
    await this.safeReply(envelope, msg);
    this.logger.warn('Panic stop executed', { actorId, stoppedJobId: activeId });
    return { accepted: true, message: msg };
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
      statuses: ['QUEUED', 'GENERATING', 'VALIDATING', 'READY', 'STARTING', 'PLAYING', 'PAUSED', 'UNCERTAIN'],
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
    const genJob = this.jobs.list({ statuses: ['GENERATING', 'VALIDATING', 'STARTING'], limit: 1 })[0];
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

    const obsHealthy = this.config.mode === 'mock' ? true : obsStatus.connected && obsStatus.sourceExists;
    return {
      status: obsHealthy ? 'ok' : 'degraded',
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
        hasGeminiKey: inspection.hasGeminiKey,
        projectBinding: inspection.projectBinding,
        confirmationStatus: inspection.confirmationStatus,
        dailyRequests: summary.dailyRequests,
        dailyReservedUsdCents:
          summary.dailyReservedUsdCents + summary.dailySpentUsdCents + summary.dailyUncertainUsdCents,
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
