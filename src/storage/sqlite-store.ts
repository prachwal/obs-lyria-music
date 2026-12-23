import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { AppError } from '../core/errors.js';
import { assertTransition } from '../core/state-machine.js';
import type {
  BudgetRepository,
  BudgetReservationRecord,
  BudgetReservationStatus,
  BudgetSummary,
  EnqueueJobInput,
  JobEventRecord,
  JobRecord,
  JobRepository,
  JobStatus,
  ProbeState
} from '../core/types.js';

const SCHEMA_VERSION = '4';

export class SqliteStore implements JobRepository, BudgetRepository {
  private readonly db: DatabaseSync;

  constructor(databasePath: string) {
    if (databasePath !== ':memory:') {
      mkdirSync(dirname(databasePath), { recursive: true });
    }
    this.db = new DatabaseSync(databasePath);
    this.db.exec('PRAGMA busy_timeout = 5000;');
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.migrate();
  }

  close(): void {
    this.db.close();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS settings (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS jobs (
        id TEXT PRIMARY KEY,
        dedupKey TEXT UNIQUE NOT NULL,
        source TEXT NOT NULL,
        actorId TEXT NOT NULL,
        prompt TEXT NOT NULL,
        mode TEXT NOT NULL,
        executionMode TEXT NOT NULL DEFAULT 'mock',
        model TEXT NOT NULL,
        status TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        attemptId TEXT,
        workerId TEXT,
        leaseExpiresAt TEXT,
        fencingToken INTEGER NOT NULL DEFAULT 0,
        dispatchedAt TEXT,
        providerInteractionId TEXT,
        errorCode TEXT,
        durationMs INTEGER,
        path TEXT,
        sha256 TEXT,
        mime TEXT,
        sizeBytes INTEGER,
        lyrics TEXT
      );

      CREATE INDEX IF NOT EXISTS idx_jobs_status_createdAt ON jobs(status, createdAt);
      CREATE INDEX IF NOT EXISTS idx_jobs_actor_createdAt ON jobs(actorId, createdAt);

      CREATE TABLE IF NOT EXISTS budget_reservations (
        jobId TEXT PRIMARY KEY,
        dayUtc TEXT NOT NULL,
        monthUtc TEXT NOT NULL,
        amountUsdCents INTEGER NOT NULL,
        status TEXT NOT NULL,
        createdAt TEXT NOT NULL,
        updatedAt TEXT NOT NULL,
        FOREIGN KEY (jobId) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_budget_dayUtc ON budget_reservations(dayUtc, status);
      CREATE INDEX IF NOT EXISTS idx_budget_monthUtc ON budget_reservations(monthUtc, status);

      CREATE TABLE IF NOT EXISTS job_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        jobId TEXT NOT NULL,
        fromState TEXT,
        toState TEXT NOT NULL,
        timestamp TEXT NOT NULL,
        errorCode TEXT,
        note TEXT,
        FOREIGN KEY (jobId) REFERENCES jobs(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_job_events_jobId ON job_events(jobId, id);
    `);

    // Safe migration for v1/v2 databases.
    const cols = this.db.prepare('PRAGMA table_info(jobs)').all() as Array<{ name: string }>;
    const colNames = new Set(cols.map((c) => c.name));
    if (!colNames.has('executionMode')) {
      this.db.exec("ALTER TABLE jobs ADD COLUMN executionMode TEXT NOT NULL DEFAULT 'mock';");
    }
    if (!colNames.has('workerId')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN workerId TEXT;');
    }
    if (!colNames.has('leaseExpiresAt')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN leaseExpiresAt TEXT;');
    }
    if (!colNames.has('fencingToken')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN fencingToken INTEGER NOT NULL DEFAULT 0;');
    }
    if (!colNames.has('dispatchedAt')) {
      this.db.exec('ALTER TABLE jobs ADD COLUMN dispatchedAt TEXT;');
    }

    this.setSetting('schema_version', SCHEMA_VERSION);
  }

  enqueueWithBudget(input: EnqueueJobInput): JobRecord {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const existing = this.getByDedupKey(input.dedupKey);
      if (existing) {
        throw new AppError('DUPLICATE_EVENT', `Event already processed for job ${existing.id}`, {
          status: 409,
          details: { jobId: existing.id }
        });
      }

      const pendingCount = this.countByStatuses([
        'QUEUED',
        'GENERATING',
        'VALIDATING',
        'READY',
        'STARTING'
      ]);
      if (pendingCount >= input.maxPending) {
        throw new AppError(
          'QUEUE_FULL',
          `Kolejka jest pełna (${pendingCount}/${input.maxPending}). Spróbuj ponownie za chwilę.`,
          { status: 429 }
        );
      }

      if (input.reserveBudget) {
        const summary = this.getSummary(input.dayUtc, input.monthUtc);
        const dailyTotal =
          summary.dailyReservedUsdCents + summary.dailySpentUsdCents + summary.dailyUncertainUsdCents;
        const monthlyTotal =
          summary.monthlyReservedUsdCents +
          summary.monthlySpentUsdCents +
          summary.monthlyUncertainUsdCents;

        if (summary.dailyRequests + 1 > input.maxRequestsPerDay) {
          throw new AppError(
            'DAILY_LIMIT_EXCEEDED',
            `Dzienny limit zapytań został osiągnięty (${summary.dailyRequests}/${input.maxRequestsPerDay}).`,
            { status: 429 }
          );
        }
        if (dailyTotal + input.amountUsdCents > input.maxDailyUsdCents) {
          throw new AppError(
            'DAILY_LIMIT_EXCEEDED',
            `Dzienny budżet został osiągnięty (${dailyTotal + input.amountUsdCents}/${input.maxDailyUsdCents} centów USD).`,
            { status: 429 }
          );
        }
        if (monthlyTotal + input.amountUsdCents > input.maxMonthlyUsdCents) {
          throw new AppError(
            'MONTHLY_LIMIT_EXCEEDED',
            `Miesięczny budżet został osiągnięty (${monthlyTotal + input.amountUsdCents}/${input.maxMonthlyUsdCents} centów USD).`,
            { status: 429 }
          );
        }
      }

      this.db
        .prepare(
          `INSERT INTO jobs (
            id, dedupKey, source, actorId, prompt, mode, executionMode, model, status, createdAt, updatedAt
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'QUEUED', ?, ?)`
        )
        .run(
          input.id,
          input.dedupKey,
          input.source,
          input.actorId,
          input.prompt,
          input.mode,
          input.executionMode,
          input.model,
          input.now,
          input.now
        );

      if (input.reserveBudget) {
        this.db
          .prepare(
            `INSERT INTO budget_reservations (
              jobId, dayUtc, monthUtc, amountUsdCents, status, createdAt, updatedAt
            ) VALUES (?, ?, ?, ?, 'RESERVED', ?, ?)`
          )
          .run(input.id, input.dayUtc, input.monthUtc, input.amountUsdCents, input.now, input.now);
      }

      this.db
        .prepare(
          `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
           VALUES (?, NULL, 'QUEUED', ?, NULL, ?)`
        )
        .run(input.id, input.now, input.reserveBudget ? 'budget_reserved' : 'mock_enqueued');

      this.db.exec('COMMIT;');
      const created = this.getById(input.id);
      if (!created) {
        throw new Error('Failed to load newly enqueued job');
      }
      return created;
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  getById(id: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE id = ?').get(id) as
      | Record<string, unknown>
      | undefined;
    return row ? mapJobRow(row) : null;
  }

  getByDedupKey(dedupKey: string): JobRecord | null {
    const row = this.db.prepare('SELECT * FROM jobs WHERE dedupKey = ?').get(dedupKey) as
      | Record<string, unknown>
      | undefined;
    return row ? mapJobRow(row) : null;
  }

  list(options?: { statuses?: JobStatus[]; limit?: number }): JobRecord[] {
    const limit = options?.limit ?? 50;
    if (options?.statuses && options.statuses.length > 0) {
      const placeholders = options.statuses.map(() => '?').join(', ');
      const rows = this.db
        .prepare(`SELECT * FROM jobs WHERE status IN (${placeholders}) ORDER BY createdAt ASC LIMIT ?`)
        .all(...options.statuses, limit) as Record<string, unknown>[];
      return rows.map(mapJobRow);
    }
    const rows = this.db
      .prepare('SELECT * FROM jobs ORDER BY createdAt DESC LIMIT ?')
      .all(limit) as Record<string, unknown>[];
    return rows.map(mapJobRow);
  }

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
  ): JobRecord {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const current = this.getById(jobId);
      if (!current) {
        throw new AppError('JOB_NOT_FOUND', `Job not found: ${jobId}`, { status: 404 });
      }
      assertTransition(current.status, toState, jobId);

      const now = options?.now ?? new Date().toISOString();
      this.db
        .prepare(
          `UPDATE jobs SET
            status = ?,
            updatedAt = ?,
            errorCode = ?,
            attemptId = ?,
            providerInteractionId = ?,
            durationMs = ?,
            path = ?,
            sha256 = ?,
            mime = ?,
            sizeBytes = ?,
            lyrics = ?
          WHERE id = ?`
        )
        .run(
          toState,
          now,
          options?.errorCode !== undefined ? options.errorCode : current.errorCode,
          options?.attemptId !== undefined ? options.attemptId : current.attemptId,
          options?.providerInteractionId !== undefined
            ? options.providerInteractionId
            : current.providerInteractionId,
          options?.durationMs !== undefined ? options.durationMs : current.durationMs,
          options?.path !== undefined ? options.path : current.path,
          options?.sha256 !== undefined ? options.sha256 : current.sha256,
          options?.mime !== undefined ? options.mime : current.mime,
          options?.sizeBytes !== undefined ? options.sizeBytes : current.sizeBytes,
          options?.lyrics !== undefined ? options.lyrics : current.lyrics,
          jobId
        );

      this.db
        .prepare(
          `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(jobId, current.status, toState, now, options?.errorCode ?? null, options?.note ?? null);

      this.db.exec('COMMIT;');
      const updated = this.getById(jobId);
      if (!updated) {
        throw new Error('Failed to load updated job');
      }
      return updated;
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  claimQueuedJob(options: {
    jobId?: string;
    attemptId: string;
    workerId?: string;
    leaseExpiresAt?: string;
    now: string;
  }): JobRecord | null {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      // Global single-worker lock across all processes sharing this SQLite database.
      const active = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM jobs WHERE status IN ('GENERATING', 'VALIDATING')")
        .get() as { cnt: number };
      if (Number(active.cnt) > 0) {
        this.db.exec('COMMIT;');
        return null;
      }

      const lockReason = this.getSetting('live_lock_reason');
      const probeState = this.getSetting('probe_state');
      const liveLocked =
        (lockReason !== null && lockReason.length > 0) ||
        probeState === 'RECONCILIATION_REQUIRED';

      let row: Record<string, unknown> | undefined;
      if (options.jobId) {
        row = this.db
          .prepare("SELECT * FROM jobs WHERE id = ? AND status = 'QUEUED' LIMIT 1")
          .get(options.jobId) as Record<string, unknown> | undefined;
        if (row && row.executionMode === 'live' && liveLocked) {
          this.db.exec('COMMIT;');
          return null;
        }
      } else if (liveLocked) {
        // Never claim a live job while locked; mock jobs may still proceed.
        row = this.db
          .prepare(
            "SELECT * FROM jobs WHERE status = 'QUEUED' AND executionMode = 'mock' ORDER BY createdAt ASC LIMIT 1"
          )
          .get() as Record<string, unknown> | undefined;
      } else {
        row = this.db
          .prepare("SELECT * FROM jobs WHERE status = 'QUEUED' ORDER BY createdAt ASC LIMIT 1")
          .get() as Record<string, unknown> | undefined;
      }

      if (!row) {
        this.db.exec('COMMIT;');
        return null;
      }
      const id = String(row.id);
      const currentFence = Number(this.getSetting('next_fencing_token') ?? '0') + 1;
      this.setSetting('next_fencing_token', String(currentFence));
      const workerId = options.workerId ?? `worker_${options.attemptId}`;
      const leaseExpiresAt =
        options.leaseExpiresAt ?? new Date(Date.parse(options.now) + 45_000).toISOString();

      this.db
        .prepare(
          `UPDATE jobs
             SET status = 'GENERATING',
                 attemptId = ?,
                 workerId = ?,
                 leaseExpiresAt = ?,
                 fencingToken = ?,
                 updatedAt = ?
           WHERE id = ? AND status = 'QUEUED'`
        )
        .run(options.attemptId, workerId, leaseExpiresAt, currentFence, options.now, id);
      this.db
        .prepare(
          `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
           VALUES (?, 'QUEUED', 'GENERATING', ?, NULL, ?)`
        )
        .run(id, options.now, `claimed:${workerId}:fence=${currentFence}`);
      this.db.exec('COMMIT;');
      return this.getById(id);
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  renewJobLease(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    leaseExpiresAt: string;
    now: string;
  }): boolean {
    const result = this.db
      .prepare(
        `UPDATE jobs
            SET leaseExpiresAt = ?, updatedAt = ?
          WHERE id = ?
            AND workerId = ?
            AND fencingToken = ?
            AND status IN ('GENERATING', 'VALIDATING')
            AND (leaseExpiresAt IS NULL OR leaseExpiresAt > ?)`
      )
      .run(
        options.leaseExpiresAt,
        options.now,
        options.jobId,
        options.workerId,
        options.fencingToken,
        options.now
      );
    return Number(result.changes) === 1;
  }

  recordDispatchIntent(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    now: string;
  }): boolean {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare(
          `SELECT id, status, workerId, fencingToken, leaseExpiresAt, dispatchedAt
             FROM jobs WHERE id = ?`
        )
        .get(options.jobId) as Record<string, unknown> | undefined;
      if (
        !row ||
        row.status !== 'GENERATING' ||
        row.workerId !== options.workerId ||
        Number(row.fencingToken) !== options.fencingToken ||
        (typeof row.leaseExpiresAt === 'string' && row.leaseExpiresAt <= options.now) ||
        row.dispatchedAt !== null
      ) {
        this.db.exec('COMMIT;');
        return false;
      }
      const updated = this.db
        .prepare(
          `UPDATE jobs
              SET dispatchedAt = ?, updatedAt = ?
            WHERE id = ?
              AND workerId = ?
              AND fencingToken = ?
              AND dispatchedAt IS NULL`
        )
        .run(options.now, options.now, options.jobId, options.workerId, options.fencingToken);
      if (Number(updated.changes) !== 1) {
        this.db.exec('COMMIT;');
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
           VALUES (?, 'GENERATING', 'GENERATING', ?, NULL, ?)`
        )
        .run(
          options.jobId,
          options.now,
          `dispatch_intent:${options.workerId}:fence=${options.fencingToken}`
        );
      this.db.exec('COMMIT;');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  markValidating(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    providerInteractionId: string | null;
    now: string;
  }): JobRecord | null {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare('SELECT id, status, workerId, fencingToken, leaseExpiresAt FROM jobs WHERE id = ?')
        .get(options.jobId) as Record<string, unknown> | undefined;
      if (
        !row ||
        row.status !== 'GENERATING' ||
        row.workerId !== options.workerId ||
        Number(row.fencingToken) !== options.fencingToken ||
        (typeof row.leaseExpiresAt === 'string' && row.leaseExpiresAt <= options.now)
      ) {
        this.db.exec('COMMIT;');
        return null;
      }

      this.db
        .prepare(
          `UPDATE jobs
              SET status = 'VALIDATING',
                  providerInteractionId = ?,
                  updatedAt = ?
            WHERE id = ? AND workerId = ? AND fencingToken = ? AND status = 'GENERATING'`
        )
        .run(
          options.providerInteractionId,
          options.now,
          options.jobId,
          options.workerId,
          options.fencingToken
        );

      this.db
        .prepare(
          `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
           VALUES (?, 'GENERATING', 'VALIDATING', ?, NULL, ?)`
        )
        .run(options.jobId, options.now, `fenced_validating:${options.workerId}`);

      this.db.exec('COMMIT;');
      return this.getById(options.jobId);
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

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
  }): JobRecord | null {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare('SELECT id, status, workerId, fencingToken, leaseExpiresAt FROM jobs WHERE id = ?')
        .get(options.jobId) as Record<string, unknown> | undefined;
      if (
        !row ||
        row.status !== 'VALIDATING' ||
        row.workerId !== options.workerId ||
        Number(row.fencingToken) !== options.fencingToken ||
        (typeof row.leaseExpiresAt === 'string' && row.leaseExpiresAt <= options.now)
      ) {
        this.db.exec('COMMIT;');
        return null;
      }

      if (options.isLive && options.lockReason) {
        this.setSetting('live_lock_reason', options.lockReason);
        this.setSetting('probe_state', 'RECONCILIATION_REQUIRED');
      }

      this.db
        .prepare(
          `UPDATE jobs
              SET status = 'READY',
                  updatedAt = ?,
                  workerId = NULL,
                  leaseExpiresAt = NULL,
                  path = ?,
                  sha256 = ?,
                  mime = ?,
                  sizeBytes = ?,
                  durationMs = ?,
                  lyrics = ?
            WHERE id = ? AND workerId = ? AND fencingToken = ?`
        )
        .run(
          options.now,
          options.path,
          options.sha256,
          options.mime,
          options.sizeBytes,
          options.durationMs,
          options.lyrics,
          options.jobId,
          options.workerId,
          options.fencingToken
        );

      if (options.isLive) {
        this.db
          .prepare(
            "UPDATE budget_reservations SET status = 'SPENT', updatedAt = ? WHERE jobId = ? AND status = 'RESERVED'"
          )
          .run(options.now, options.jobId);
      }

      this.db
        .prepare(
          `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
           VALUES (?, 'VALIDATING', 'READY', ?, NULL, 'Audio validated and persisted (atomic)')`
        )
        .run(options.jobId, options.now);

      this.db.exec('COMMIT;');
      return this.getById(options.jobId);
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  failGeneration(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    isLive: boolean;
    errorCode: string;
    note: string;
    now: string;
  }): JobRecord | null {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare('SELECT id, status, workerId, fencingToken, leaseExpiresAt FROM jobs WHERE id = ?')
        .get(options.jobId) as Record<string, unknown> | undefined;
      if (
        !row ||
        (row.status !== 'GENERATING' && row.status !== 'VALIDATING') ||
        row.workerId !== options.workerId ||
        Number(row.fencingToken) !== options.fencingToken ||
        (typeof row.leaseExpiresAt === 'string' && row.leaseExpiresAt <= options.now)
      ) {
        this.db.exec('COMMIT;');
        return null;
      }

      this.db
        .prepare(
          `UPDATE jobs
              SET status = 'FAILED',
                  errorCode = ?,
                  updatedAt = ?,
                  workerId = NULL,
                  leaseExpiresAt = NULL
            WHERE id = ? AND workerId = ? AND fencingToken = ?`
        )
        .run(options.errorCode, options.now, options.jobId, options.workerId, options.fencingToken);

      if (options.isLive) {
        this.db
          .prepare(
            "UPDATE budget_reservations SET status = 'RELEASED', updatedAt = ? WHERE jobId = ? AND status = 'RESERVED'"
          )
          .run(options.now, options.jobId);
      }

      this.db
        .prepare(
          `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
           VALUES (?, ?, 'FAILED', ?, ?, ?)`
        )
        .run(options.jobId, String(row.status), options.now, options.errorCode, options.note);

      this.db.exec('COMMIT;');
      return this.getById(options.jobId);
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  markUncertain(options: {
    jobId: string;
    workerId: string;
    fencingToken: number;
    isLive: boolean;
    errorCode: string;
    note: string;
    lockReason?: string | null;
    now: string;
  }): JobRecord | null {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const row = this.db
        .prepare('SELECT id, status, workerId, fencingToken, leaseExpiresAt FROM jobs WHERE id = ?')
        .get(options.jobId) as Record<string, unknown> | undefined;
      if (
        !row ||
        (row.status !== 'GENERATING' && row.status !== 'VALIDATING') ||
        row.workerId !== options.workerId ||
        Number(row.fencingToken) !== options.fencingToken ||
        (typeof row.leaseExpiresAt === 'string' && row.leaseExpiresAt <= options.now)
      ) {
        this.db.exec('COMMIT;');
        return null;
      }

      if (options.isLive) {
        this.setSetting('live_lock_reason', options.lockReason ?? `${options.errorCode}:${options.jobId}`);
        this.setSetting('probe_state', 'RECONCILIATION_REQUIRED');
        this.db
          .prepare(
            "UPDATE budget_reservations SET status = 'UNCERTAIN', updatedAt = ? WHERE jobId = ? AND status = 'RESERVED'"
          )
          .run(options.now, options.jobId);
      }

      this.db
        .prepare(
          `UPDATE jobs
              SET status = 'UNCERTAIN',
                  errorCode = ?,
                  updatedAt = ?,
                  workerId = NULL,
                  leaseExpiresAt = NULL
            WHERE id = ? AND workerId = ? AND fencingToken = ?`
        )
        .run(options.errorCode, options.now, options.jobId, options.workerId, options.fencingToken);

      this.db
        .prepare(
          `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
           VALUES (?, ?, 'UNCERTAIN', ?, ?, ?)`
        )
        .run(options.jobId, String(row.status), options.now, options.errorCode, options.note);

      this.db.exec('COMMIT;');
      return this.getById(options.jobId);
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  recoverExpiredGenerationJobs(options: {
    now: string;
    activeLeaseMs: number;
  }): { uncertainJobs: string[]; failedBeforeDispatchJobs: string[] } {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const nowMs = Date.parse(options.now);
      const rows = this.db
        .prepare(
          "SELECT id, status, executionMode, leaseExpiresAt, updatedAt, fencingToken, dispatchedAt FROM jobs WHERE status IN ('GENERATING', 'VALIDATING')"
        )
        .all() as Array<Record<string, unknown>>;

      const uncertainJobs: string[] = [];
      const failedBeforeDispatchJobs: string[] = [];
      for (const row of rows) {
        const leaseExpMs = typeof row.leaseExpiresAt === 'string' ? Date.parse(row.leaseExpiresAt) : NaN;
        const updatedMs = Date.parse(String(row.updatedAt));
        const leaseActive = !Number.isNaN(leaseExpMs) && leaseExpMs > nowMs;
        const fallbackActive =
          Number.isNaN(leaseExpMs) &&
          options.activeLeaseMs > 0 &&
          !Number.isNaN(updatedMs) &&
          nowMs - updatedMs < options.activeLeaseMs;
        if (leaseActive || fallbackActive) {
          continue;
        }

        const id = String(row.id);
        const fromState = String(row.status);
        const nextFence = Number(this.getSetting('next_fencing_token') ?? '0') + 1;
        this.setSetting('next_fencing_token', String(nextFence));
        const wasDispatched =
          row.dispatchedAt !== null && row.dispatchedAt !== undefined && String(row.dispatchedAt).length > 0;
        const isLive = row.executionMode === 'live';

        // Stage-aware recovery:
        // - If live job was NEVER dispatched before crash (dispatchedAt IS NULL and still GENERATING),
        //   it is safe to mark FAILED and RELEASE its reservation without locking live.
        // - If dispatched (or already VALIDATING), mark UNCERTAIN and engage global live lock.
        const interruptedBeforeApi = isLive && !wasDispatched && fromState === 'GENERATING';

        if (interruptedBeforeApi) {
          this.db
            .prepare(
              "UPDATE budget_reservations SET status = 'RELEASED', updatedAt = ? WHERE jobId = ? AND status = 'RESERVED'"
            )
            .run(options.now, id);
          this.db
            .prepare(
              `UPDATE jobs
                  SET status = 'FAILED',
                      errorCode = 'RESTART_INTERRUPTED',
                      workerId = NULL,
                      leaseExpiresAt = NULL,
                      fencingToken = ?,
                      updatedAt = ?
                WHERE id = ?`
            )
            .run(nextFence, options.now, id);
          this.db
            .prepare(
              `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
               VALUES (?, ?, 'FAILED', ?, 'RESTART_INTERRUPTED', ?)`
            )
            .run(id, fromState, options.now, `Recovered before API dispatch; reservation released; fence -> ${nextFence}`);
          failedBeforeDispatchJobs.push(id);
          continue;
        }

        if (isLive) {
          this.setSetting('live_lock_reason', `restart_interrupted:${id}`);
          this.setSetting('probe_state', 'RECONCILIATION_REQUIRED');
          this.db
            .prepare(
              "UPDATE budget_reservations SET status = 'UNCERTAIN', updatedAt = ? WHERE jobId = ? AND status = 'RESERVED'"
            )
            .run(options.now, id);
        }

        // Invalidate old worker's fencingToken and clear lease atomically.
        this.db
          .prepare(
            `UPDATE jobs
                SET status = 'UNCERTAIN',
                    errorCode = 'RESTART_INTERRUPTED',
                    workerId = NULL,
                    leaseExpiresAt = NULL,
                    fencingToken = ?,
                    updatedAt = ?
              WHERE id = ?`
          )
          .run(nextFence, options.now, id);

        this.db
          .prepare(
            `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
             VALUES (?, ?, 'UNCERTAIN', ?, 'RESTART_INTERRUPTED', ?)`
          )
          .run(id, fromState, options.now, `Recovered expired lease after dispatch; invalidated old fence -> ${nextFence}`);

        uncertainJobs.push(id);
      }

      this.db.exec('COMMIT;');
      return { uncertainJobs, failedBeforeDispatchJobs };
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  getPlaybackLease(): { ownerId: string | null; leaseExpiresAt: string | null } {
    const owner = this.getSetting('playback_lease_owner');
    const exp = this.getSetting('playback_lease_expires_at');
    return {
      ownerId: owner && owner.length > 0 ? owner : null,
      leaseExpiresAt: exp && exp.length > 0 ? exp : null
    };
  }

  acquirePlaybackLease(options: { ownerId: string; leaseExpiresAt: string; now: string }): boolean {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const currentOwner = this.getSetting('playback_lease_owner');
      const currentExp = this.getSetting('playback_lease_expires_at');
      const active =
        currentOwner &&
        currentOwner.length > 0 &&
        currentOwner !== options.ownerId &&
        currentExp &&
        currentExp > options.now;
      if (active) {
        this.db.exec('COMMIT;');
        return false;
      }
      this.setSetting('playback_lease_owner', options.ownerId);
      this.setSetting('playback_lease_expires_at', options.leaseExpiresAt);
      this.db.exec('COMMIT;');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  renewPlaybackLease(options: { ownerId: string; leaseExpiresAt: string; now: string }): boolean {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const currentOwner = this.getSetting('playback_lease_owner');
      if (currentOwner !== options.ownerId) {
        this.db.exec('COMMIT;');
        return false;
      }
      this.setSetting('playback_lease_expires_at', options.leaseExpiresAt);
      this.db.exec('COMMIT;');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  releasePlaybackLease(ownerId: string): void {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const currentOwner = this.getSetting('playback_lease_owner');
      if (currentOwner === ownerId) {
        this.setSetting('playback_lease_owner', '');
        this.setSetting('playback_lease_expires_at', '');
      }
      this.db.exec('COMMIT;');
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  listUncertainReservations(): BudgetReservationRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM budget_reservations WHERE status = 'UNCERTAIN' ORDER BY createdAt ASC")
      .all() as Record<string, unknown>[];
    return rows.map((row) => ({
      jobId: String(row.jobId),
      dayUtc: String(row.dayUtc),
      monthUtc: String(row.monthUtc),
      amountUsdCents: Number(row.amountUsdCents),
      status: String(row.status) as BudgetReservationStatus,
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt)
    }));
  }

  reconcileTransaction(options: {
    actorId: string;
    nextProbeState: ProbeState;
    now: string;
    note?: string;
    resolveJob?: { jobId: string; resolution: 'SPENT' | 'RELEASED' };
  }): { unlocked: boolean; remainingUncertain: number; reason?: string } {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      if (options.resolveJob) {
        const res = this.getReservation(options.resolveJob.jobId);
        if (res && res.status === 'UNCERTAIN') {
          this.db
            .prepare('UPDATE budget_reservations SET status = ?, updatedAt = ? WHERE jobId = ?')
            .run(options.resolveJob.resolution, options.now, options.resolveJob.jobId);
        }
        const job = this.getById(options.resolveJob.jobId);
        if (job && job.status === 'UNCERTAIN') {
          const toState: JobStatus = options.resolveJob.resolution === 'SPENT' ? 'FAILED' : 'CANCELLED';
          this.db
            .prepare('UPDATE jobs SET status = ?, updatedAt = ? WHERE id = ?')
            .run(toState, options.now, job.id);
          this.db
            .prepare(
              `INSERT INTO job_events (jobId, fromState, toState, timestamp, errorCode, note)
               VALUES (?, 'UNCERTAIN', ?, ?, NULL, ?)`
            )
            .run(
              job.id,
              toState,
              options.now,
              `Reconciled as ${options.resolveJob.resolution} by ${options.actorId}${options.note ? `: ${options.note}` : ''}`
            );
        }
      }

      const remainingRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM budget_reservations WHERE status = 'UNCERTAIN'")
        .get() as { cnt: number };
      const remainingUncertain = Number(remainingRow.cnt);

      if (remainingUncertain > 0) {
        // Keep live locked until EVERY uncertain reservation is explicitly reconciled.
        this.setSetting('probe_state', 'RECONCILIATION_REQUIRED');
        this.db.exec('COMMIT;');
        return {
          unlocked: false,
          remainingUncertain,
          reason: `${remainingUncertain} UNCERTAIN reservation(s) remain unresolved.`
        };
      }

      this.setSetting('live_lock_reason', '');
      this.setSetting('probe_state', options.nextProbeState);
      this.setSetting('last_reconciled_at', options.now);
      this.setSetting('last_reconciled_by', options.actorId);
      this.db.exec('COMMIT;');
      return { unlocked: true, remainingUncertain: 0 };
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }

  getEvents(jobId: string): JobEventRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM job_events WHERE jobId = ? ORDER BY id ASC')
      .all(jobId) as Record<string, unknown>[];
    return rows.map((row) => ({
      id: Number(row.id),
      jobId: String(row.jobId),
      fromState: row.fromState ? (String(row.fromState) as JobStatus) : null,
      toState: String(row.toState) as JobStatus,
      timestamp: String(row.timestamp),
      errorCode: row.errorCode ? String(row.errorCode) : null,
      note: row.note ? String(row.note) : null
    }));
  }

  countByStatuses(statuses: JobStatus[]): number {
    if (statuses.length === 0) return 0;
    const placeholders = statuses.map(() => '?').join(', ');
    const row = this.db
      .prepare(`SELECT COUNT(*) AS cnt FROM jobs WHERE status IN (${placeholders})`)
      .get(...statuses) as { cnt: number };
    return Number(row.cnt);
  }

  getLastActorRequestTime(actorId: string): string | null {
    const row = this.db
      .prepare('SELECT createdAt FROM jobs WHERE actorId = ? ORDER BY createdAt DESC LIMIT 1')
      .get(actorId) as { createdAt: string } | undefined;
    return row ? row.createdAt : null;
  }

  getExpiredAudioJobs(cutoffIso: string): JobRecord[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM jobs
         WHERE path IS NOT NULL
           AND updatedAt < ?
           AND status IN ('COMPLETED', 'FAILED', 'CANCELLED', 'REJECTED')`
      )
      .all(cutoffIso) as Record<string, unknown>[];
    return rows.map(mapJobRow);
  }

  clearAudioPath(jobId: string, now: string): void {
    this.db
      .prepare('UPDATE jobs SET path = NULL, updatedAt = ? WHERE id = ?')
      .run(now, jobId);
  }

  getSetting(key: string): string | null {
    const row = this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key) as
      | { value: string }
      | undefined;
    return row ? row.value : null;
  }

  setSetting(key: string, value: string): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value) VALUES (?, ?)
         ON CONFLICT(key) DO UPDATE SET value = excluded.value`
      )
      .run(key, value);
  }

  getSummary(dayUtc: string, monthUtc: string): BudgetSummary {
    const dailyRows = this.db
      .prepare(
        `SELECT status, COUNT(*) AS cnt, COALESCE(SUM(amountUsdCents), 0) AS total
         FROM budget_reservations WHERE dayUtc = ? GROUP BY status`
      )
      .all(dayUtc) as Array<{ status: BudgetReservationStatus; cnt: number; total: number }>;

    const monthlyRows = this.db
      .prepare(
        `SELECT status, COALESCE(SUM(amountUsdCents), 0) AS total
         FROM budget_reservations WHERE monthUtc = ? GROUP BY status`
      )
      .all(monthUtc) as Array<{ status: BudgetReservationStatus; total: number }>;

    let dailyRequests = 0;
    let dailyReservedUsdCents = 0;
    let dailySpentUsdCents = 0;
    let dailyUncertainUsdCents = 0;

    for (const row of dailyRows) {
      if (row.status !== 'RELEASED') {
        dailyRequests += Number(row.cnt);
      }
      if (row.status === 'RESERVED') dailyReservedUsdCents += Number(row.total);
      if (row.status === 'SPENT') dailySpentUsdCents += Number(row.total);
      if (row.status === 'UNCERTAIN') dailyUncertainUsdCents += Number(row.total);
    }

    let monthlyReservedUsdCents = 0;
    let monthlySpentUsdCents = 0;
    let monthlyUncertainUsdCents = 0;

    for (const row of monthlyRows) {
      if (row.status === 'RESERVED') monthlyReservedUsdCents += Number(row.total);
      if (row.status === 'SPENT') monthlySpentUsdCents += Number(row.total);
      if (row.status === 'UNCERTAIN') monthlyUncertainUsdCents += Number(row.total);
    }

    return {
      dayUtc,
      monthUtc,
      dailyRequests,
      dailyReservedUsdCents,
      dailySpentUsdCents,
      dailyUncertainUsdCents,
      monthlyReservedUsdCents,
      monthlySpentUsdCents,
      monthlyUncertainUsdCents
    };
  }

  getReservation(jobId: string): BudgetReservationRecord | null {
    const row = this.db
      .prepare('SELECT * FROM budget_reservations WHERE jobId = ?')
      .get(jobId) as Record<string, unknown> | undefined;
    if (!row) return null;
    return {
      jobId: String(row.jobId),
      dayUtc: String(row.dayUtc),
      monthUtc: String(row.monthUtc),
      amountUsdCents: Number(row.amountUsdCents),
      status: String(row.status) as BudgetReservationStatus,
      createdAt: String(row.createdAt),
      updatedAt: String(row.updatedAt)
    };
  }

  updateReservationStatus(jobId: string, status: BudgetReservationStatus, now: string): void {
    this.db
      .prepare('UPDATE budget_reservations SET status = ?, updatedAt = ? WHERE jobId = ?')
      .run(status, now, jobId);
  }

  redateReservation(jobId: string, dayUtc: string, monthUtc: string, now: string): void {
    this.db
      .prepare(
        'UPDATE budget_reservations SET dayUtc = ?, monthUtc = ?, updatedAt = ? WHERE jobId = ?'
      )
      .run(dayUtc, monthUtc, now, jobId);
  }

  authorizeAndRedateDispatch(options: {
    jobId: string;
    dayUtc: string;
    monthUtc: string;
    maxRequestsPerDay: number;
    maxDailyUsdCents: number;
    maxMonthlyUsdCents: number;
    now: string;
  }): { allowed: boolean; reasonCode: string; message: string } {
    this.db.exec('BEGIN IMMEDIATE;');
    try {
      const lockReason = this.getSetting('live_lock_reason');
      if (lockReason && lockReason.length > 0) {
        this.db.exec('COMMIT;');
        return {
          allowed: false,
          reasonCode: 'BILLING_BLOCKED',
          message: `Live worker is locked: ${lockReason}`
        };
      }
      if (this.getSetting('probe_state') === 'RECONCILIATION_REQUIRED') {
        this.db.exec('COMMIT;');
        return {
          allowed: false,
          reasonCode: 'BILLING_BLOCKED',
          message: 'Reconciliation required before dispatching live job.'
        };
      }

      const reservation = this.getReservation(options.jobId);
      if (!reservation || reservation.status !== 'RESERVED') {
        this.db.exec('COMMIT;');
        return {
          allowed: false,
          reasonCode: 'BILLING_BLOCKED',
          message: 'Missing valid RESERVED budget entry.'
        };
      }

      const summary = this.getSummary(options.dayUtc, options.monthUtc);
      const ownDaily = reservation.dayUtc === options.dayUtc ? reservation.amountUsdCents : 0;
      const ownMonthly = reservation.monthUtc === options.monthUtc ? reservation.amountUsdCents : 0;
      const effectiveDailyRequests = ownDaily > 0 ? Math.max(0, summary.dailyRequests - 1) : summary.dailyRequests;
      const dailyTotal = Math.max(
        0,
        summary.dailyReservedUsdCents + summary.dailySpentUsdCents + summary.dailyUncertainUsdCents - ownDaily
      );
      const monthlyTotal = Math.max(
        0,
        summary.monthlyReservedUsdCents + summary.monthlySpentUsdCents + summary.monthlyUncertainUsdCents - ownMonthly
      );

      if (effectiveDailyRequests + 1 > options.maxRequestsPerDay) {
        this.db.exec('COMMIT;');
        return {
          allowed: false,
          reasonCode: 'DAILY_LIMIT_EXCEEDED',
          message: `Daily request limit reached at dispatch (${effectiveDailyRequests}/${options.maxRequestsPerDay}).`
        };
      }
      if (dailyTotal + reservation.amountUsdCents > options.maxDailyUsdCents) {
        this.db.exec('COMMIT;');
        return {
          allowed: false,
          reasonCode: 'DAILY_LIMIT_EXCEEDED',
          message: `Daily budget exceeded at dispatch (${dailyTotal + reservation.amountUsdCents}/${options.maxDailyUsdCents}).`
        };
      }
      if (monthlyTotal + reservation.amountUsdCents > options.maxMonthlyUsdCents) {
        this.db.exec('COMMIT;');
        return {
          allowed: false,
          reasonCode: 'MONTHLY_LIMIT_EXCEEDED',
          message: `Monthly budget exceeded at dispatch (${monthlyTotal + reservation.amountUsdCents}/${options.maxMonthlyUsdCents}).`
        };
      }

      this.db
        .prepare(
          'UPDATE budget_reservations SET dayUtc = ?, monthUtc = ?, updatedAt = ? WHERE jobId = ?'
        )
        .run(options.dayUtc, options.monthUtc, options.now, options.jobId);

      this.db.exec('COMMIT;');
      return { allowed: true, reasonCode: 'CREDIT_CONFIRMED', message: 'Authorized and redated.' };
    } catch (error) {
      this.db.exec('ROLLBACK;');
      throw error;
    }
  }
}

function mapJobRow(row: Record<string, unknown>): JobRecord {
  return {
    id: String(row.id),
    dedupKey: String(row.dedupKey),
    source: String(row.source) as JobRecord['source'],
    actorId: String(row.actorId),
    prompt: String(row.prompt),
    mode: String(row.mode) as JobRecord['mode'],
    executionMode: row.executionMode === 'live' ? 'live' : 'mock',
    model: String(row.model),
    status: String(row.status) as JobStatus,
    createdAt: String(row.createdAt),
    updatedAt: String(row.updatedAt),
    attemptId: row.attemptId ? String(row.attemptId) : null,
    workerId: row.workerId ? String(row.workerId) : null,
    leaseExpiresAt: row.leaseExpiresAt ? String(row.leaseExpiresAt) : null,
    fencingToken: row.fencingToken !== null && row.fencingToken !== undefined ? Number(row.fencingToken) : 0,
    dispatchedAt: row.dispatchedAt ? String(row.dispatchedAt) : null,
    providerInteractionId: row.providerInteractionId ? String(row.providerInteractionId) : null,
    errorCode: row.errorCode ? String(row.errorCode) : null,
    durationMs: row.durationMs !== null && row.durationMs !== undefined ? Number(row.durationMs) : null,
    path: row.path ? String(row.path) : null,
    sha256: row.sha256 ? String(row.sha256) : null,
    mime: row.mime ? String(row.mime) : null,
    sizeBytes: row.sizeBytes !== null && row.sizeBytes !== undefined ? Number(row.sizeBytes) : null,
    lyrics: row.lyrics ? String(row.lyrics) : null
  };
}
