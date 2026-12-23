import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { MockObsAdapter } from '../../src/adapters/obs/mock-obs-adapter.js';
import { OverlayServer } from '../../src/adapters/overlay/overlay-server.js';
import { BillingGuard } from '../../src/core/billing-guard.js';
import { parseConfig } from '../../src/core/config.js';
import { createLogger } from '../../src/core/logger.js';
import { MusicService } from '../../src/core/service.js';
import { createMcpServer } from '../../src/mcp/server.js';
import { MockMusicProvider } from '../../src/providers/mock-provider.js';
import { LocalAudioStorage } from '../../src/storage/audio-storage.js';
import { SqliteStore } from '../../src/storage/sqlite-store.js';

describe('MCP server & OverlayServer E2E', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) await cleanups.pop()?.();
  });

  it('serves overlay HTML, AI icon PNG, and live state JSON on localhost', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'obs-lyria-overlay-'));
    const store = new SqliteStore(':memory:');
    const config = parseConfig({ mode: 'mock', overlay: { enabled: true, port: 0 } });
    const billingGuard = new BillingGuard({
      config,
      env: { obsWsUrl: 'ws://127.0.0.1:4455' },
      budgetRepo: store
    });
    const service = new MusicService({
      config,
      jobs: store,
      budget: store,
      billingGuard,
      provider: new MockMusicProvider({ latencyMs: 0, durationSec: 0.5 }),
      audioStorage: new LocalAudioStorage({
        audioDirectory: dir,
        maxAudioBytes: 5_000_000,
        maxAudioDurationSec: 300
      }),
      playback: new MockObsAdapter('AI Music'),
      logger: createLogger({ sink: () => undefined })
    });

    const server = new OverlayServer({
      host: '127.0.0.1',
      port: 0,
      htmlPath: resolve('assets/overlay.html'),
      iconPath: resolve('assets/ai-music-icon.png'),
      getState: () => service.getOverlayState()
    });
    const url = await server.start();

    cleanups.push(async () => {
      await server.stop();
      service.dispose();
      store.close();
      rmSync(dir, { recursive: true, force: true });
    });

    const htmlRes = await fetch(url);
    expect(htmlRes.status).toBe(200);
    expect(await htmlRes.text()).toContain('AI Music Overlay');

    const iconRes = await fetch(`${url}assets/ai-music-icon.png`);
    expect(iconRes.status).toBe(200);
    expect(iconRes.headers.get('content-type')).toBe('image/png');

    const stateRes = await fetch(`${url}api/state`);
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as { status: string };
    expect(state.status).toBe('IDLE');

    // Verify MCP server registers without error
    const mcp = createMcpServer({ service, playback: new MockObsAdapter('AI Music') });
    expect(mcp).toBeDefined();
  });
});
