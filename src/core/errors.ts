export type ErrorCode =
  | 'CONFIG_INVALID'
  | 'OBS_REMOTE_FORBIDDEN'
  | 'OBS_DISCONNECTED'
  | 'OBS_SOURCE_NOT_FOUND'
  | 'OBS_PLAYBACK_FAILED'
  | 'UNAUTHORIZED'
  | 'COOLDOWN_ACTIVE'
  | 'INVALID_COMMAND'
  | 'PROMPT_TOO_LONG'
  | 'QUEUE_FULL'
  | 'DUPLICATE_EVENT'
  | 'INVALID_STATE_TRANSITION'
  | 'JOB_NOT_FOUND'
  | 'BILLING_BLOCKED'
  | 'BILLING_CONFIRMATION_MISSING'
  | 'BILLING_CONFIRMATION_EXPIRED'
  | 'BILLING_PROJECT_MISMATCH'
  | 'BILLING_KEY_CHANGED'
  | 'BILLING_INSUFFICIENT_FUNDS'
  | 'DAILY_LIMIT_EXCEEDED'
  | 'MONTHLY_LIMIT_EXCEEDED'
  | 'PAID_OPT_IN_REQUIRED'
  | 'PROVIDER_TIMEOUT'
  | 'PROVIDER_ERROR'
  | 'PROVIDER_NO_AUDIO'
  | 'PROVIDER_UNCERTAIN'
  | 'AUDIO_INVALID'
  | 'AUDIO_TOO_LARGE'
  | 'AUDIO_PATH_INVALID'
  | 'TWITCH_NOT_CONFIGURED'
  | 'TWITCH_API_ERROR';

export class AppError extends Error {
  public readonly code: ErrorCode;
  public readonly status: number;
  public readonly details?: Record<string, unknown>;

  constructor(
    code: ErrorCode,
    message: string,
    options?: {
      status?: number;
      details?: Record<string, unknown>;
      cause?: unknown;
    }
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'AppError';
    this.code = code;
    this.status = options?.status ?? 400;
    this.details = options?.details;
  }
}

export function isAppError(value: unknown): value is AppError {
  return value instanceof AppError;
}
