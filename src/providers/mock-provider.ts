import type { MusicArtifact, MusicProvider, MusicRequest } from '../core/types.js';

export interface MockMusicProviderOptions {
  latencyMs?: number;
  sampleRate?: number;
  durationSec?: number;
  failWith?: Error;
}

/**
 * Offline deterministic MusicProvider for CI, tests, and local mock mode.
 * Produces a valid mono 16-bit PCM WAV sine-wave tone (zero network, zero cost).
 */
export class MockMusicProvider implements MusicProvider {
  public readonly name = 'mock';
  public readonly isPaid = false;

  private readonly latencyMs: number;
  private readonly sampleRate: number;
  private readonly durationSec: number;
  private readonly failWith?: Error;

  constructor(options: MockMusicProviderOptions = {}) {
    this.latencyMs = options.latencyMs ?? 10;
    this.sampleRate = options.sampleRate ?? 22050;
    this.durationSec = options.durationSec ?? 1;
    this.failWith = options.failWith;
  }

  async generate(request: MusicRequest, signal: AbortSignal): Promise<MusicArtifact> {
    if (signal.aborted) {
      throw signal.reason ?? new Error('Aborted');
    }

    if (this.latencyMs > 0) {
      await delay(this.latencyMs, signal);
    }

    if (this.failWith) {
      throw this.failWith;
    }

    const duration = Math.min(Math.max(this.durationSec, 0.25), 5);
    const frequency = request.mode === 'vocal' ? 440 : 330;
    const bytes = createSineWav(this.sampleRate, duration, frequency);

    return {
      mime: 'audio/wav',
      bytes,
      optionalLyrics:
        request.mode === 'vocal'
          ? `[mock lyrics] ${request.prompt.slice(0, 120)}`
          : undefined,
      optionalProviderInteractionId: `mock-${request.jobId}`,
      estimatedDurationMs: Math.round(duration * 1000)
    };
  }
}

export function createSineWav(sampleRate: number, durationSec: number, frequencyHz: number): Uint8Array {
  const numSamples = Math.max(1, Math.floor(sampleRate * durationSec));
  const dataSize = numSamples * 2;
  const buffer = new ArrayBuffer(44 + dataSize);
  const view = new DataView(buffer);

  writeAscii(view, 0, 'RIFF');
  view.setUint32(4, 36 + dataSize, true);
  writeAscii(view, 8, 'WAVE');
  writeAscii(view, 12, 'fmt ');
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true); // PCM
  view.setUint16(22, 1, true); // mono
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeAscii(view, 36, 'data');
  view.setUint32(40, dataSize, true);

  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const envelope = Math.min(1, i / 200) * Math.min(1, (numSamples - i) / 200);
    const sample = Math.sin(2 * Math.PI * frequencyHz * t) * 0.25 * envelope;
    view.setInt16(44 + i * 2, Math.round(sample * 32767), true);
  }

  return new Uint8Array(buffer);
}

function writeAscii(view: DataView, offset: number, text: string): void {
  for (let i = 0; i < text.length; i++) {
    view.setUint8(offset + i, text.charCodeAt(i));
  }
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('Aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}
