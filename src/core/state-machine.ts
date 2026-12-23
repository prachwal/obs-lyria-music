import { AppError } from './errors.js';
import type { JobStatus } from './types.js';

export const ALLOWED_TRANSITIONS: Readonly<Record<JobStatus, ReadonlySet<JobStatus>>> = {
  QUEUED: new Set<JobStatus>(['GENERATING', 'CANCELLED', 'REJECTED', 'FAILED', 'PAUSED']),
  GENERATING: new Set<JobStatus>(['VALIDATING', 'FAILED', 'UNCERTAIN', 'CANCELLED']),
  VALIDATING: new Set<JobStatus>(['READY', 'FAILED', 'UNCERTAIN', 'CANCELLED']),
  READY: new Set<JobStatus>(['STARTING', 'PAUSED', 'CANCELLED', 'FAILED']),
  STARTING: new Set<JobStatus>(['PLAYING', 'FAILED', 'UNCERTAIN', 'PAUSED', 'CANCELLED']),
  PLAYING: new Set<JobStatus>(['COMPLETED', 'CANCELLED', 'FAILED', 'PAUSED']),
  PAUSED: new Set<JobStatus>(['QUEUED', 'READY', 'CANCELLED', 'FAILED']),
  COMPLETED: new Set<JobStatus>(),
  REJECTED: new Set<JobStatus>(),
  FAILED: new Set<JobStatus>(),
  CANCELLED: new Set<JobStatus>(),
  UNCERTAIN: new Set<JobStatus>(['READY', 'FAILED', 'CANCELLED'])
};

export const TERMINAL_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'COMPLETED',
  'REJECTED',
  'FAILED',
  'CANCELLED'
]);

export const ACTIVE_AUDIO_STATUSES: ReadonlySet<JobStatus> = new Set<JobStatus>([
  'QUEUED',
  'GENERATING',
  'VALIDATING',
  'READY',
  'STARTING',
  'PLAYING',
  'PAUSED',
  'UNCERTAIN'
]);

export function canTransition(from: JobStatus, to: JobStatus): boolean {
  return ALLOWED_TRANSITIONS[from].has(to);
}

export function assertTransition(from: JobStatus, to: JobStatus, jobId: string): void {
  if (!canTransition(from, to)) {
    throw new AppError(
      'INVALID_STATE_TRANSITION',
      `Invalid state transition for job ${jobId}: ${from} -> ${to}`,
      { status: 409, details: { jobId, from, to } }
    );
  }
}

export function isTerminalStatus(status: JobStatus): boolean {
  return TERMINAL_STATUSES.has(status);
}
