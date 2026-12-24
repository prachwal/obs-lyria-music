#!/usr/bin/env node
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { BillingGuard } from '../core/billing-guard.js';
import { loadConfigFile, loadEnv } from '../core/config.js';
import { createLogger } from '../core/logger.js';
import { MusicService } from '../core/service.js';
import { MockObsAdapter } from '../adapters/obs/mock-obs-adapter.js';
import { ObsWebSocketAdapter } from '../adapters/obs/obs-adapter.js';
import { OverlayServer } from '../adapters/overlay/overlay-server.js';
import { TwitchChatAdapter } from '../adapters/twitch/twitch-adapter.js';
import { startMcpStdioServer } from '../mcp/server.js';
import { LyriaProvider } from '../providers/lyria-provider.js';
import { MockMusicProvider } from '../providers/mock-provider.js';
import { LocalAudioStorage } from '../storage/audio-storage.js';
import { SqliteStore } from '../storage/sqlite-store.js';

export function loadDotEnv(filePath = '.env', target: NodeJS.ProcessEnv = process.env): void {
  const resolved = resolve(filePath);
  if (!existsSync(resolved)) return;
  const lines = readFileSync(resolved, 'utf8').split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eqIdx = line.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let value = line.slice(eqIdx + 1).trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    if (target[key] === undefined && value.length > 0) {
      target[key] = value;
    }
  }
}

export function bootstrapApp(options?: { configPath?: string; forceMock?: boolean }) {
  loadDotEnv();
  const config = loadConfigFile(options?.configPath);
  const env = loadEnv();
  const logger = createLogger({
    level: config.diagnostics.logLevel,
    redactPrompts: config.diagnostics.redactPrompts
  });

  const store = new SqliteStore(config.storage.database);
  const billingGuard = new BillingGuard({ config, env, budgetRepo: store });
  const audioStorage = new LocalAudioStorage({
    audioDirectory: config.storage.audioDirectory,
    maxAudioBytes: config.google.maxAudioBytes,
    maxAudioDurationSec: config.google.maxAudioDurationSec
  });

  const useMock = options?.forceMock || config.mode === 'mock';
  const mockProvider = new MockMusicProvider();
  const liveProvider = useMock
    ? undefined
    : new LyriaProvider({
        apiKey: env.geminiApiKey,
        apiVersion: config.google.apiVersion,
        timeoutMs: config.google.timeoutMs,
        format: config.google.format
      });

  const playback = useMock
    ? new MockObsAdapter(config.obs.inputName)
    : new ObsWebSocketAdapter({
        wsUrl: env.obsWsUrl,
        password: env.obsWsPassword,
        inputName: config.obs.inputName,
        iconSceneItemName: config.obs.iconSceneItemName,
        overlaySceneItemName: config.obs.overlaySceneItemName
      });

  const chat =
    !useMock && config.twitch.enabled
      ? new TwitchChatAdapter({
          clientId: env.twitchClientId,
          accessToken: env.twitchAccessToken,
          broadcasterId: env.twitchBroadcasterId,
          userId: env.twitchUserId
        })
      : undefined;

  let overlayServer: OverlayServer | null = null;
  const service = new MusicService({
    config,
    jobs: store,
    budget: store,
    billingGuard,
    provider: mockProvider,
    liveProvider,
    audioStorage,
    playback,
    chat,
    logger,
    getOverlayUrl: () => overlayServer?.url ?? null
  });

  if (config.overlay.enabled) {
    overlayServer = new OverlayServer({
      host: config.overlay.host,
      port: config.overlay.port,
      htmlPath: config.overlay.htmlPath,
      iconPath: config.overlay.iconPath,
      getState: () => service.getOverlayState()
    });
  }

  return {
    config,
    env,
    logger,
    store,
    billingGuard,
    audioStorage,
    provider: mockProvider,
    liveProvider,
    playback,
    chat,
    overlayServer,
    service
  };
}

async function main(): Promise<void> {
  const command = process.argv[2] ?? 'doctor';
  const arg = process.argv[3];

  // test-play is ALWAYS offline mock regardless of config.mode.
  const app = bootstrapApp({ forceMock: command === 'test-play' });

  try {
    switch (command) {
      case 'doctor': {
        const health = await app.service.getHealth();
        process.stdout.write(`${JSON.stringify(health, null, 2)}\n`);
        break;
      }
      case 'status': {
        const health = await app.service.getHealth();
        const queue = app.service.getQueue();
        const budget = app.service.getBudgetSummary();
        process.stdout.write(`${JSON.stringify({ health, queue, budget }, null, 2)}\n`);
        break;
      }
      case 'test-play': {
        app.service.recoverAfterRestart();
        await app.service.resume('cli-operator');
        const prompt = arg ?? 'Spokojny testowy motyw instrumentalny';
        const enq = await app.service.enqueueGeneration({
          source: 'cli',
          actorId: 'cli-operator',
          roles: ['broadcaster'],
          prompt,
          mode: 'instrumental',
          live: false
        });
        const generated = enq.job ? await app.service.processNextGeneration(enq.job.id) : null;
        if (generated?.id && generated.status === 'READY') {
          await app.service.playJob(generated.id);
        }
        process.stdout.write(`${JSON.stringify(await app.service.getHealth(), null, 2)}\n`);
        break;
      }
      case 'skip': {
        const res = await app.service.skip('cli-operator');
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }
      case 'stop': {
        const res = await app.service.stop('cli-operator');
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }
      case 'resume': {
        const res = await app.service.resume('cli-operator');
        process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
        break;
      }
      case 'reconcile': {
        const targetState =
          arg === 'FIRST_PROBE_PENDING' ? 'FIRST_PROBE_PENDING' : 'VERIFIED';
        const resolveJobId = process.argv[4];
        const resolutionRaw = process.argv[5];
        const resolveJob: { jobId: string; resolution: 'SPENT' | 'RELEASED' } | undefined =
          resolveJobId && (resolutionRaw === 'SPENT' || resolutionRaw === 'RELEASED')
            ? { jobId: resolveJobId, resolution: resolutionRaw }
            : undefined;
        const note =
          process.argv.slice(resolveJob ? 6 : 4).join(' ').trim() || undefined;
        app.service.reconcileLiveLock('cli-operator', targetState, note, resolveJob);
        const health = await app.service.getHealth();
        process.stdout.write(`${JSON.stringify(health.billing, null, 2)}\n`);
        break;
      }
      case 'mcp': {
        app.service.recoverAfterRestart();
        await startMcpStdioServer({ service: app.service, playback: app.playback });
        return; // keep stdio open
      }
      case 'overlay': {
        if (!app.overlayServer) {
          throw new Error('Overlay is disabled in config.');
        }
        const url = await app.overlayServer.start();
        process.stdout.write(`AI Music Overlay listening on ${url}\n`);
        return;
      }
      case 'start': {
        app.service.recoverAfterRestart();
        if (app.overlayServer) {
          const url = await app.overlayServer.start();
          app.logger.info('Overlay server started', { url });
        }
        if (app.chat) {
          await app.chat.start(async (envelope) => {
            await app.service.handleCommand(envelope);
          });
        }
        app.logger.info('OBS Lyria Music agent started', {
          mode: app.config.mode,
          allowPaidGeneration: app.config.allowPaidGeneration
        });
        const interval = setInterval(() => {
          void (async () => {
            try {
              const generated = await app.service.processNextGeneration();
              if (generated?.status === 'READY') {
                await app.service.processNextPlayback();
              } else {
                await app.service.processNextPlayback();
              }
            } catch (error) {
              app.logger.warn('Worker loop error', {
                error: error instanceof Error ? error.message : String(error)
              });
            }
          })();
        }, 1000);
        // Periodic idempotent recovery for expired leases and audio integrity (every 60s).
        const recoveryInterval = setInterval(() => {
          try {
            app.service.recoverAfterRestart();
          } catch (error) {
            app.logger.warn('Periodic recovery error', {
              error: error instanceof Error ? error.message : String(error)
            });
          }
        }, 60_000);
        recoveryInterval.unref?.();
        process.once('SIGINT', async () => {
          clearInterval(interval);
          clearInterval(recoveryInterval);
          await app.chat?.stop();
          await app.overlayServer?.stop();
          app.service.dispose();
          app.store.close();
          process.exit(0);
        });
        return;
      }
      default: {
        process.stderr.write(
          `Unknown command: ${command}\nUsage: doctor | status | test-play [prompt] | skip | stop | resume | mcp | overlay | start\n`
        );
        process.exitCode = 1;
      }
    }
  } finally {
    if (command !== 'mcp' && command !== 'overlay' && command !== 'start') {
      app.service.dispose();
      app.store.close();
    }
  }
}

const isMain = process.argv[1] && import.meta.url.endsWith(process.argv[1].replace(/\\/g, '/'));
if (isMain) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exit(1);
  });
}
