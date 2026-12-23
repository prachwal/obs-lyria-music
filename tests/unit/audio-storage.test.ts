import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createSineWav } from '../../src/providers/mock-provider.js';
import { LocalAudioStorage } from '../../src/storage/audio-storage.js';

describe('LocalAudioStorage', () => {
  const dirs: string[] = [];

  afterEach(() => {
    while (dirs.length > 0) {
      const dir = dirs.pop();
      if (dir) rmSync(dir, { recursive: true, force: true });
    }
  });

  function makeStorage(maxAudioBytes = 100_000) {
    const dir = mkdtempSync(join(tmpdir(), 'obs-lyria-audio-'));
    dirs.push(dir);
    return {
      dir,
      storage: new LocalAudioStorage({
        audioDirectory: dir,
        maxAudioBytes,
        maxAudioDurationSec: 300
      })
    };
  }

  it('persists valid WAV atomically with sha256 and detects existence', async () => {
    const { storage } = makeStorage();
    const bytes = createSineWav(22050, 0.5, 440);
    const persisted = await storage.persist({ mime: 'audio/wav', bytes }, 'job_test1');

    expect(persisted.mime).toBe('audio/wav');
    expect(persisted.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(persisted.sizeBytes).toBe(bytes.byteLength);
    expect(persisted.durationMs).toBeGreaterThan(400);
    expect(await storage.exists(persisted.absolutePath)).toBe(true);
  });

  it('rejects path traversal jobId, bad header, unsupported mime, and oversized payload', async () => {
    const { storage } = makeStorage(100);
    await expect(
      storage.persist({ mime: 'audio/wav', bytes: new Uint8Array(50) }, '../evil')
    ).rejects.toThrow(/Invalid jobId/);

    await expect(
      storage.persist({ mime: 'application/octet-stream', bytes: new Uint8Array(50) }, 'job_1')
    ).rejects.toThrow(/Unsupported audio mime/);

    await expect(
      storage.persist({ mime: 'audio/wav', bytes: new Uint8Array(200) }, 'job_1')
    ).rejects.toThrow(/exceeds limit/);

    await expect(
      storage.persist({ mime: 'audio/wav', bytes: new Uint8Array(32) }, 'job_1')
    ).rejects.toThrow(/Invalid WAV header/);
  });
});
