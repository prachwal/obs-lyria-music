export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_RANK: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40
};

const SECRET_KEY_PATTERN =
  /(api[-_]?key|password|secret|token|authorization|cookie|billing[-_]?id|project[-_]?id)/i;

export interface Logger {
  debug(message: string, meta?: Record<string, unknown>): void;
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
  error(message: string, meta?: Record<string, unknown>): void;
}

export function redactValue(key: string, value: unknown, redactPrompts: boolean): unknown {
  if (SECRET_KEY_PATTERN.test(key)) {
    return '[REDACTED]';
  }
  if (redactPrompts && key.toLowerCase() === 'prompt' && typeof value === 'string') {
    return `[REDACTED_PROMPT:${value.length}]`;
  }
  if (typeof value === 'string' && value.length > 4000) {
    return `[TRUNCATED_STRING:${value.length}]`;
  }
  if (value instanceof Uint8Array || Buffer.isBuffer(value)) {
    return `[BINARY:${value.byteLength}]`;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redactValue(key, item, redactPrompts));
  }
  if (value !== null && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(k, v, redactPrompts);
    }
    return out;
  }
  return value;
}

export interface CreateLoggerOptions {
  level?: LogLevel;
  redactPrompts?: boolean;
  sink?: (line: string) => void;
}

export function createLogger(options: CreateLoggerOptions = {}): Logger {
  const minLevel = options.level ?? 'info';
  const redactPrompts = options.redactPrompts ?? true;
  const sink = options.sink ?? ((line: string) => process.stderr.write(`${line}\n`));

  const write = (level: LogLevel, message: string, meta?: Record<string, unknown>): void => {
    if (LEVEL_RANK[level] < LEVEL_RANK[minLevel]) {
      return;
    }
    const entry: Record<string, unknown> = {
      timestamp: new Date().toISOString(),
      level,
      message
    };
    if (meta) {
      entry.meta = redactValue('meta', meta, redactPrompts);
    }
    sink(JSON.stringify(entry));
  };

  return {
    debug: (message, meta) => write('debug', message, meta),
    info: (message, meta) => write('info', message, meta),
    warn: (message, meta) => write('warn', message, meta),
    error: (message, meta) => write('error', message, meta)
  };
}
