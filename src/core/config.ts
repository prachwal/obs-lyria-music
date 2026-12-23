import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { z } from 'zod';
import { AppError } from './errors.js';
import type { Role } from './types.js';

const ROLE_VALUES = ['broadcaster', 'moderator', 'vip', 'subscriber', 'viewer'] as const;

const LocalHostSchema = z.string().refine(
  (value) => isLocalHostname(value),
  'Host must be strictly localhost (127.0.0.1, localhost, or ::1)'
);

export const ConfigSchema = z.object({
  mode: z.enum(['mock', 'live']).default('mock'),
  allowPaidGeneration: z.boolean().default(false),
  google: z
    .object({
      model: z.string().min(1).default('lyria-4'),
      apiVersion: z.string().min(1).default('v1beta'),
      timeoutMs: z.number().int().min(1000).max(600000).default(300000),
      defaultDurationSec: z.number().int().min(15).max(300).default(90),
      language: z.string().min(2).max(16).default('pl'),
      format: z.enum(['audio/mpeg', 'audio/wav']).default('audio/mpeg'),
      maxAudioBytes: z.number().int().min(1024).max(100_000_000).default(40_000_000),
      maxAudioDurationSec: z.number().int().min(15).max(600).default(310),
      costPerRequestUsdCents: z.number().int().min(1).max(1000).default(10)
    })
    .default({}),
  billing: z
    .object({
      policy: z.enum(['credit-only']).default('credit-only'),
      failClosed: z.boolean().default(true),
      maxDailyUsdCents: z.number().int().min(0).max(100_000).default(100),
      maxMonthlyUsdCents: z.number().int().min(0).max(1_000_000).default(1000),
      maxRequestsPerDay: z.number().int().min(0).max(10_000).default(10),
      confirmationFile: z.string().min(1).default('./data/billing-confirmation.json'),
      confirmationTtlHours: z.number().int().min(1).max(720).default(24),
      requireProjectBinding: z.boolean().default(true)
    })
    .default({}),
  obs: z
    .object({
      inputName: z.string().min(1).default('AI Music'),
      iconSceneItemName: z.string().min(1).default('AI Music Icon'),
      overlaySceneItemName: z.string().min(1).default('AI Music Overlay'),
      autoPlay: z.boolean().default(true),
      autoResumeAfterRestart: z.boolean().default(false),
      startTimeoutMs: z.number().int().min(500).max(60000).default(10000),
      pollIntervalMs: z.number().int().min(100).max(10000).default(1000),
      volumeDb: z.number().min(-100).max(20).nullable().default(null)
    })
    .default({}),
  overlay: z
    .object({
      enabled: z.boolean().default(true),
      host: LocalHostSchema.default('127.0.0.1'),
      port: z.number().int().min(0).max(65535).default(4460),
      iconPath: z.string().min(1).default('./assets/ai-music-icon.png'),
      htmlPath: z.string().min(1).default('./assets/overlay.html'),
      showOnlyWhenPlaying: z.boolean().default(false)
    })
    .default({}),
  twitch: z
    .object({
      enabled: z.boolean().default(false),
      commands: z
        .object({
          song: z.string().min(1).default('!song'),
          instrumental: z.string().min(1).default('!instrumental'),
          admin: z.string().min(1).default('!music')
        })
        .default({}),
      allowedRoles: z.array(z.enum(ROLE_VALUES)).min(1).default(['broadcaster', 'moderator']),
      maxPromptChars: z.number().int().min(10).max(1000).default(500),
      cooldownSeconds: z.number().int().min(0).max(3600).default(60)
    })
    .default({}),
  queue: z
    .object({
      maxPending: z.number().int().min(1).max(100).default(5),
      generationConcurrency: z.literal(1).default(1),
      playbackConcurrency: z.literal(1).default(1),
      maxRequestsPerDay: z.number().int().min(0).max(10_000).default(10),
      maxDailyUsdCents: z.number().int().min(0).max(100_000).default(100),
      budgetDayTimezone: z.literal('UTC').default('UTC'),
      requireModeratorApproval: z.boolean().default(false)
    })
    .default({}),
  storage: z
    .object({
      dataDirectory: z.string().min(1).default('./data'),
      audioDirectory: z.string().min(1).default('./data/audio'),
      database: z.string().min(1).default('./data/music.sqlite'),
      retentionHours: z.number().int().min(1).max(720).default(24)
    })
    .default({}),
  diagnostics: z
    .object({
      logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
      redactPrompts: z.boolean().default(true),
      mcpTransport: z.literal('stdio').default('stdio')
    })
    .default({})
});

export type AppConfig = z.infer<typeof ConfigSchema>;

export interface AppEnv {
  geminiApiKey?: string;
  geminiProjectId?: string;
  obsWsUrl: string;
  obsWsPassword?: string;
  twitchClientId?: string;
  twitchClientSecret?: string;
  twitchAccessToken?: string;
  twitchRefreshToken?: string;
  twitchBroadcasterId?: string;
  twitchUserId?: string;
}

export function isLocalHostname(hostname: string): boolean {
  const normalized = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === '127.0.0.1' ||
    normalized === 'localhost' ||
    normalized === '::1'
  );
}

export function assertLocalObsUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new AppError('CONFIG_INVALID', `Invalid OBS_WS_URL: ${rawUrl}`, { status: 400 });
  }
  if (parsed.protocol !== 'ws:' && parsed.protocol !== 'wss:') {
    throw new AppError(
      'OBS_REMOTE_FORBIDDEN',
      `OBS WebSocket URL must use ws:// or wss:// protocol, got ${parsed.protocol}`,
      { status: 400 }
    );
  }
  if (!isLocalHostname(parsed.hostname)) {
    throw new AppError(
      'OBS_REMOTE_FORBIDDEN',
      `OBS WebSocket must not be exposed remotely. Refusing non-localhost host: ${parsed.hostname}`,
      { status: 403 }
    );
  }
  return parsed;
}

export function parseConfig(raw: unknown): AppConfig {
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new AppError('CONFIG_INVALID', `Invalid configuration: ${result.error.message}`, {
      status: 400,
      details: { issues: result.error.issues }
    });
  }
  return result.data;
}

export function loadConfigFile(configPath?: string): AppConfig {
  const candidate = configPath ?? (existsSync('config.json') ? 'config.json' : 'config.example.json');
  const resolved = resolve(candidate);
  if (!existsSync(resolved)) {
    return parseConfig({});
  }
  const content = readFileSync(resolved, 'utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch (error) {
    throw new AppError('CONFIG_INVALID', `Failed to parse config JSON at ${resolved}`, {
      status: 400,
      cause: error
    });
  }
  return parseConfig(parsed);
}

export function loadEnv(source: NodeJS.ProcessEnv = process.env): AppEnv {
  const obsWsUrl = source.OBS_WS_URL?.trim() || 'ws://127.0.0.1:4455';
  assertLocalObsUrl(obsWsUrl);
  return {
    geminiApiKey: nonEmpty(source.GEMINI_API_KEY),
    geminiProjectId: nonEmpty(source.GEMINI_PROJECT_ID),
    obsWsUrl,
    obsWsPassword: nonEmpty(source.OBS_WS_PASSWORD),
    twitchClientId: nonEmpty(source.TWITCH_CLIENT_ID),
    twitchClientSecret: nonEmpty(source.TWITCH_CLIENT_SECRET),
    twitchAccessToken: nonEmpty(source.TWITCH_ACCESS_TOKEN),
    twitchRefreshToken: nonEmpty(source.TWITCH_REFRESH_TOKEN),
    twitchBroadcasterId: nonEmpty(source.TWITCH_BROADCASTER_ID),
    twitchUserId: nonEmpty(source.TWITCH_USER_ID)
  };
}

export function hasAllowedRole(roles: Role[], allowedRoles: Role[]): boolean {
  const allowed = new Set(allowedRoles);
  return roles.some((role) => allowed.has(role));
}

function nonEmpty(value: string | undefined): string | undefined {
  const trimmed = value?.trim();
  return trimmed && trimmed.length > 0 ? trimmed : undefined;
}
