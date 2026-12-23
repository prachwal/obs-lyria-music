import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readdir, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import { AppError } from '../core/errors.js';
import type { AudioStorage, MusicArtifact, PersistedAudio } from '../core/types.js';

export interface LocalAudioStorageOptions {
  audioDirectory: string;
  maxAudioBytes: number;
  maxAudioDurationSec: number;
}

const MIME_TO_EXT: Record<string, string> = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav'
};

export class LocalAudioStorage implements AudioStorage {
  private readonly rootDir: string;
  private readonly maxAudioBytes: number;
  private readonly maxAudioDurationSec: number;

  constructor(options: LocalAudioStorageOptions) {
    this.rootDir = resolve(options.audioDirectory);
    this.maxAudioBytes = options.maxAudioBytes;
    this.maxAudioDurationSec = options.maxAudioDurationSec;
  }

  async persist(artifact: MusicArtifact, jobId: string): Promise<PersistedAudio> {
    if (!/^[a-zA-Z0-9_-]{1,80}$/.test(jobId)) {
      throw new AppError('AUDIO_PATH_INVALID', 'Invalid jobId format for audio storage.', {
        status: 400
      });
    }

    const mime = artifact.mime.toLowerCase();
    const ext = MIME_TO_EXT[mime];
    if (!ext) {
      throw new AppError('AUDIO_INVALID', `Unsupported audio mime type: ${artifact.mime}`, {
        status: 400
      });
    }

    const bytes = artifact.bytes;
    if (bytes.byteLength < 12) {
      throw new AppError('AUDIO_INVALID', 'Audio payload is empty or truncated.', { status: 400 });
    }
    if (bytes.byteLength > this.maxAudioBytes) {
      throw new AppError(
        'AUDIO_TOO_LARGE',
        `Audio file exceeds limit (${bytes.byteLength} > ${this.maxAudioBytes} bytes).`,
        { status: 413 }
      );
    }

    validateAudioMagic(bytes, ext);

    const durationMs = artifact.estimatedDurationMs ?? estimateWavDurationMs(bytes, ext) ?? 0;
    if (durationMs > this.maxAudioDurationSec * 1000) {
      throw new AppError(
        'AUDIO_INVALID',
        `Audio duration exceeds limit (${durationMs} ms > ${this.maxAudioDurationSec * 1000} ms).`,
        { status: 400 }
      );
    }

    await mkdir(this.rootDir, { recursive: true });
    const fileName = `${jobId}-${randomUUID()}${ext}`;
    const targetPath = this.safeResolve(fileName);
    const partPath = `${targetPath}.part`;

    await writeFile(partPath, bytes);
    await rename(partPath, targetPath);

    const sha256 = createHash('sha256').update(bytes).digest('hex');

    return {
      absolutePath: targetPath,
      sha256,
      mime: ext === '.mp3' ? 'audio/mpeg' : 'audio/wav',
      sizeBytes: bytes.byteLength,
      durationMs
    };
  }

  async exists(absolutePath: string): Promise<boolean> {
    if (!this.isInsideRoot(absolutePath)) {
      return false;
    }
    return existsSync(absolutePath);
  }

  async remove(absolutePath: string): Promise<void> {
    if (!this.isInsideRoot(absolutePath)) {
      throw new AppError('AUDIO_PATH_INVALID', 'Refusing to delete file outside audio directory.', {
        status: 400
      });
    }
    try {
      await unlink(absolutePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') throw error;
    }
  }

  async pruneExpired(retentionHours: number, activePaths: ReadonlySet<string>): Promise<number> {
    if (!existsSync(this.rootDir)) return 0;
    const cutoffMs = Date.now() - retentionHours * 3600 * 1000;
    const normalizedActive = new Set([...activePaths].map((p) => resolve(p)));
    let removed = 0;

    for (const entry of await readdir(this.rootDir)) {
      const fullPath = join(this.rootDir, entry);
      if (!this.isInsideRoot(fullPath) || normalizedActive.has(resolve(fullPath))) {
        continue;
      }
      const info = await stat(fullPath);
      if (info.isFile() && info.mtimeMs < cutoffMs) {
        await this.remove(fullPath);
        removed += 1;
      }
    }
    return removed;
  }

  private safeResolve(fileName: string): string {
    const target = resolve(this.rootDir, fileName);
    if (!this.isInsideRoot(target)) {
      throw new AppError('AUDIO_PATH_INVALID', 'Path traversal detected in audio storage.', {
        status: 400
      });
    }
    return target;
  }

  private isInsideRoot(candidate: string): boolean {
    const rel = relative(this.rootDir, resolve(candidate));
    return rel !== '' && !rel.startsWith('..') && !isAbsolute(rel);
  }
}

export function validateAudioMagic(bytes: Uint8Array, ext: string): void {
  if (ext === '.wav') {
    const riff = String.fromCharCode(bytes[0] ?? 0, bytes[1] ?? 0, bytes[2] ?? 0, bytes[3] ?? 0);
    const wave = String.fromCharCode(bytes[8] ?? 0, bytes[9] ?? 0, bytes[10] ?? 0, bytes[11] ?? 0);
    if (riff !== 'RIFF' || wave !== 'WAVE') {
      throw new AppError('AUDIO_INVALID', 'Invalid WAV header (expected RIFF/WAVE).', {
        status: 400
      });
    }
    return;
  }
  if (ext === '.mp3') {
    const hasId3 =
      bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33;
    const hasFrameSync =
      bytes[0] === 0xff && ((bytes[1] ?? 0) & 0xe0) === 0xe0;
    if (!hasId3 && !hasFrameSync) {
      throw new AppError('AUDIO_INVALID', 'Invalid MP3 header (expected ID3 or MPEG sync).', {
        status: 400
      });
    }
  }
}

function estimateWavDurationMs(bytes: Uint8Array, ext: string): number | null {
  if (ext !== '.wav' || bytes.byteLength < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const byteRate = view.getUint32(28, true);
  if (byteRate === 0) return null;
  const dataSize = Math.max(0, bytes.byteLength - 44);
  return Math.round((dataSize / byteRate) * 1000);
}
