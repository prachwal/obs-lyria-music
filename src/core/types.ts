export type MusicMode = 'vocal' | 'instrumental';

export type ExecutionMode = 'mock' | 'live';

export type ProbeState = 'FIRST_PROBE_PENDING' | 'RECONCILIATION_REQUIRED' | 'VERIFIED';

export type JobStatus =
  | 'QUEUED'
  | 'GENERATING'
  | 'VALIDATING'
  | 'READY'
  | 'STARTING'
  | 'PLAYING'
  | 'COMPLETED'
  | 'REJECTED'
  | 'FAILED'
  | 'CANCELLED'
  | 'UNCERTAIN'
  | 'PAUSED';

export type CommandSource = 'twitch' | 'cli' | 'mcp' | 'system';

export type Role = 'broadcaster' | 'moderator' | 'vip' | 'subscriber' | 'viewer';

export type BudgetReservationStatus = 'RESERVED' | 'SPENT' | 'RELEASED' | 'UNCERTAIN';

export interface CommandEnvelope {
  source: CommandSource;
  eventId: string;
  actorId: string;
  roles: Role[];
  channelId: string;
  receivedAt: string;
  text: string;
}

export interface MusicRequest {
  jobId: string;
  prompt: string;
  mode: MusicMode;
  language: string;
  targetDurationSec: number;
  model: string;
  createdAt: string;
}

export interface MusicArtifact {
  mime: string;
  bytes: Uint8Array;
  optionalLyrics?: string;
  optionalProviderInteractionId?: string;
  estimatedDurationMs?: number;
}

export interface PersistedAudio {
  absolutePath: string;
  sha256: string;
  mime: string;
  sizeBytes: number;
  durationMs: number;
}

export interface JobRecord {
  id: string;
  dedupKey: string;
  source: CommandSource;
  actorId: string;
  prompt: string;
  mode: MusicMode;
  executionMode: ExecutionMode;
  model: string;
  status: JobStatus;
  createdAt: string;
  updatedAt: string;
  attemptId: string | null;
  workerId: string | null;
  leaseExpiresAt: string | null;
  fencingToken: number;
  dispatchedAt: string | null;
  providerInteractionId: string | null;
  errorCode: string | null;
  durationMs: number | null;
  path: string | null;
  sha256: string | null;
  mime: string | null;
  sizeBytes: number | null;
  lyrics: string | null;
}

export interface JobEventRecord {
  id: number;
  jobId: string;
  fromState: JobStatus | null;
  toState: JobStatus;
  timestamp: string;
  errorCode: string | null;
  note: string | null;
}

export interface BudgetReservationRecord {
  jobId: string;
  dayUtc: string;
  monthUtc: string;
  amountUsdCents: number;
  status: BudgetReservationStatus;
  createdAt: string;
  updatedAt: string;
}

export interface BillingConfirmation {
  projectId: string;
  keyFingerprintSha256: string;
  availableCreditUsdCents: number;
  observedAt: string;
  expiresAt: string;
  confirmedBy: string;
  note?: string;
}

export interface BillingDecision {
  allowed: boolean;
  mode: 'mock' | 'live';
  reasonCode: string;
  message: string;
  estimatedCostUsdCents: number;
  remainingCreditUsdCents?: number;
  dailyReservedUsdCents: number;
  monthlyReservedUsdCents: number;
  dailyRequests: number;
}

export interface MusicProvider {
  readonly name: string;
  readonly isPaid: boolean;
  generate(request: MusicRequest, signal: AbortSignal): Promise<MusicArtifact>;
}

export interface AudioStorage {
  persist(artifact: MusicArtifact, jobId: string): Promise<PersistedAudio>;
  exists(absolutePath: string): Promise<boolean>;
  remove(absolutePath: string): Promise<void>;
  pruneExpired(retentionHours: number, activePaths: ReadonlySet<string>): Promise<number>;
}

export type PlaybackMediaState =
  | 'IDLE'
  | 'OPENING'
  | 'BUFFERING'
  | 'PLAYING'
  | 'PAUSED'
  | 'STOPPED'
  | 'ENDED'
  | 'ERROR'
  | 'UNKNOWN';

export interface PlaybackStatus {
  connected: boolean;
  sourceName: string;
  sourceExists: boolean;
  mediaState: PlaybackMediaState;
  cursorMs: number | null;
  durationMs: number | null;
  currentPath: string | null;
  currentJobId: string | null;
}

export interface PlaybackEndedEvent {
  jobId: string | null;
  sourceName: string;
  endedAt: string;
  reason: 'ended' | 'stopped' | 'error';
}

export interface PlaybackPort {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  inspectSource(): Promise<{ exists: boolean; kind: string | null }>;
  prepare(absolutePath: string, jobId: string): Promise<void>;
  play(jobId: string): Promise<void>;
  stop(): Promise<void>;
  getStatus(): Promise<PlaybackStatus>;
  setIconVisibility?(visible: boolean): Promise<void>;
  onEnded(handler: (event: PlaybackEndedEvent) => void): () => void;
}

export interface ChatPort {
  start(onCommand: (envelope: CommandEnvelope) => Promise<void>): Promise<void>;
  stop(): Promise<void>;
  reply(channelId: string, message: string): Promise<void>;
}

export interface EnqueueJobInput {
  id: string;
  dedupKey: string;
  source: CommandSource;
  actorId: string;
  prompt: string;
  mode: MusicMode;
  executionMode: ExecutionMode;
  model: string;
  dayUtc: string;
  monthUtc: string;
  amountUsdCents: number;
  maxPending: number;
  maxRequestsPerDay: number;
  maxDailyUsdCents: number;
  maxMonthlyUsdCents: number;
  now: string;
  reserveBudget: boolean;
}

export interface BudgetSummary {
  dayUtc: string;
  monthUtc: string;
  dailyRequests: number;
  dailyReservedUsdCents: number;
  dailySpentUsdCents: number;
  dailyUncertainUsdCents: number;
  monthlyReservedUsdCents: number;
  monthlySpentUsdCents: number;
  monthlyUncertainUsdCents: number;
}

export interface JobRepository {
  enqueueWithBudget(input: EnqueueJobInput): JobRecord;
  getById(id: string): JobRecord | null;
  getByDedupKey(dedupKey: string): JobRecord | null;
  list(options?: { statuses?: JobStatus[]; limit?: number }): JobRecord[];
  transition(
    jobId: string,
    toState: JobStatus,
    options?: {
      errorCode?: string | null;
      note?: string | null;
      attemptId?: string | null;
      providerInteractionId?: string | null;
      durationMs?: number | null;
      path?: string | null;
      sha256?: string | null;
      mime?: string | null;
      sizeBytes?: number | null;
      lyrics?: string | null;
      now?: string;
    }
  ): JobRecord;
  claimQueuedJob(options: {
    jobId?: string;
    attemptId: string;
    workerId?: string;
    leaseExpiresAt?: string;
    now: string;
  }): JobRecord | null;
  renewJobLease(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    leaseExpiresAt: string;
    now: string;
  }): boolean;
  recordDispatchIntent(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    now: string;
  }): boolean;
  markValidating(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    providerInteractionId: string | null;
    now: string;
  }): JobRecord | null;
  completeGeneration(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    isLive: boolean;
    lockReason?: string | null;
    path: string;
    sha256: string;
    mime: string;
    sizeBytes: number;
    durationMs: number;
    lyrics: string | null;
    now: string;
  }): JobRecord | null;
  failGeneration(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    isLive: boolean;
    errorCode: string;
    note: string;
    now: string;
  }): JobRecord | null;
  markUncertain(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    isLive: boolean;
    errorCode: string;
    note: string;
    lockReason?: string | null;
    now: string;
  }): JobRecord | null;
  recoverExpiredGenerationJobs(options: {
    now: string;
    activeLeaseMs: number;
  }): { uncertainJobs: string[]; failedBeforeDispatchJobs: string[] };
  getPlaybackLease(): { ownerId: string | null; leaseExpiresAt: string | null };
  acquirePlaybackLease(options: {
    ownerId: string;
    leaseExpiresAt: string;
    now: string;
  }): boolean;
  renewPlaybackLease(options: {
    ownerId: string;
    leaseExpiresAt: string;
    now: string;
  }): boolean;
  releasePlaybackLease(ownerId: string): void;
  reconcileTransaction(options: {
    actorId: string;
    nextProbeState: ProbeState;
    now: string;
    note?: string;
    resolveJob?: { jobId: string; resolution: 'SPENT' | 'RELEASED' };
  }): { unlocked: boolean; remainingUncertain: number; reason?: string };
  listUncertainReservations(): BudgetReservationRecord[];
  getEvents(jobId: string): JobEventRecord[];
  countByStatuses(statuses: JobStatus[]): number;
  getLastActorRequestTime(actorId: string): string | null;
  getExpiredAudioJobs(cutoffIso: string): JobRecord[];
  clearAudioPath(jobId: string, now: string): void;
  getSetting(key: string): string | null;
  setSetting(key: string, value: string): void;
}

export interface BudgetRepository {
  getSummary(dayUtc: string, monthUtc: string): BudgetSummary;
  getReservation(jobId: string): BudgetReservationRecord | null;
  updateReservationStatus(
    jobId: string,
    status: BudgetReservationStatus,
    now: string
  ): void;
  redateReservation(jobId: string, dayUtc: string, monthUtc: string, now: string): void;
  authorizeAndRedateDispatch(options: {
    jobId: string;
    dayUtc: string;
    monthUtc: string;
    maxRequestsPerDay: number;
    maxDailyUsdCents: number;
    maxMonthlyUsdCents: number;
    now: string;
  }): { allowed: boolean; reasonCode: string; message: string };
}

export interface OverlayState {
  status: 'IDLE' | 'GENERATING' | 'VALIDATING' | 'STARTING' | 'PLAYING' | 'PAUSED' | 'ERROR';
  jobId: string | null;
  mode: MusicMode | null;
  queueDepth: number;
  paused: boolean;
  showOnlyWhenPlaying: boolean;
  updatedAt: string;
}

export interface ParsedCommand {
  kind: 'song' | 'instrumental' | 'status' | 'skip' | 'stop' | 'resume';
  prompt?: string;
}

export interface HealthReport {
  status: 'ok' | 'degraded';
  mode: 'mock' | 'live';
  allowPaidGeneration: boolean;
  paused: boolean;
  queueDepth: number;
  activeJobId: string | null;
  obs: {
    connected: boolean;
    sourceName: string;
    sourceExists: boolean;
    mediaState: PlaybackMediaState;
  };
  billing: {
    policy: string;
    failClosed: boolean;
    probeState: ProbeState;
    liveLocked: boolean;
    liveLockReason: string | null;
    uncertainCount: number;
    hasGeminiKey: boolean;
    projectBinding: 'matched' | 'mismatched' | 'unknown';
    confirmationStatus: 'valid' | 'missing' | 'expired' | 'invalid';
    dailyRequests: number;
    dailyReservedUsdCents: number;
    monthlyReservedUsdCents: number;
  };
  overlay: {
    enabled: boolean;
    url: string | null;
    iconPath: string;
  };
  model: string;
}
