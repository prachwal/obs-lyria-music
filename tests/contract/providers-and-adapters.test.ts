import { describe, expect, it, vi } from 'vitest';
import { ObsWebSocketAdapter, type ObsClientLike } from '../../src/adapters/obs/obs-adapter.js';
import { extractTwitchRoles, mapTwitchEventToEnvelope } from '../../src/adapters/twitch/twitch-adapter.js';
import { buildLyriaPrompt, LyriaProvider } from '../../src/providers/lyria-provider.js';
import { createSineWav, MockMusicProvider } from '../../src/providers/mock-provider.js';

describe('providers and adapters contracts', () => {
  it('MockMusicProvider returns valid offline WAV bytes', async () => {
    const provider = new MockMusicProvider({ latencyMs: 0, durationSec: 0.5 });
    const artifact = await provider.generate(
      {
        jobId: 'job_mock',
        prompt: 'rockowa ballada',
        mode: 'vocal',
        language: 'pl',
        targetDurationSec: 90,
        model: 'lyria-4',
        createdAt: new Date().toISOString()
      },
      new AbortController().signal
    );
    expect(provider.isPaid).toBe(false);
    expect(artifact.mime).toBe('audio/wav');
    expect(artifact.bytes.byteLength).toBeGreaterThan(44);
    expect(artifact.optionalLyrics).toContain('mock lyrics');
  });

  it('buildLyriaPrompt wraps user description with Twitch anti-ban safety rules', () => {
    const prompt = buildLyriaPrompt({
      jobId: 'job_safe',
      prompt: 'marsz o streamerach',
      mode: 'vocal',
      language: 'pl',
      targetDurationSec: 90,
      model: 'lyria-4',
      createdAt: new Date().toISOString()
    });
    expect(prompt).toContain('SAFETY RULES:');
    expect(prompt).toContain('Twitch-safe');
    expect(prompt).toContain('Do not copy copyrighted melodies');
    expect(prompt).toContain('Theme description: """marsz o streamerach"""');
  });

  it('LyriaProvider parses output_audio and never retries uncertain failures', async () => {
    const wav = createSineWav(22050, 0.25, 440);
    const createInteraction = vi.fn().mockResolvedValueOnce({
      id: 'int_1',
      output_audio: { data: Buffer.from(wav).toString('base64'), mime_type: 'audio/wav' },
      output_text: 'La la la'
    });

    const provider = new LyriaProvider({
      apiKey: 'fake',
      apiVersion: 'v1beta',
      timeoutMs: 5000,
      format: 'audio/wav',
      client: { createInteraction }
    });

    const artifact = await provider.generate(
      {
        jobId: 'job_lyria',
        prompt: 'happy synth',
        mode: 'instrumental',
        language: 'pl',
        targetDurationSec: 90,
        model: 'lyria-4',
        createdAt: new Date().toISOString()
      },
      new AbortController().signal
    );
    expect(artifact.optionalProviderInteractionId).toBe('int_1');
    expect(artifact.bytes.byteLength).toBe(wav.byteLength);
    expect(createInteraction).toHaveBeenCalledTimes(1);

    // Official REST schema: .steps[] | select(.type=="model_output") | .content[] | select(.type=="audio") | .data
    const restClient = vi.fn().mockResolvedValueOnce({
      id: 'int_rest',
      steps: [
        { type: 'user_input', content: [{ type: 'text', text: 'prompt' }] },
        {
          type: 'model_output',
          content: [
            { type: 'text', text: 'Zwrotka o streamerach' },
            { type: 'audio', data: Buffer.from(wav).toString('base64'), mime_type: 'audio/wav' }
          ]
        }
      ]
    });
    const restProvider = new LyriaProvider({
      apiKey: 'fake',
      apiVersion: 'v1beta',
      timeoutMs: 5000,
      format: 'audio/mpeg',
      client: { createInteraction: restClient }
    });
    const restArtifact = await restProvider.generate(
      {
        jobId: 'job_rest',
        prompt: 'marsz',
        mode: 'vocal',
        language: 'pl',
        targetDurationSec: 90,
        model: 'lyria-4',
        createdAt: new Date().toISOString()
      },
      new AbortController().signal
    );
    expect(restArtifact.mime).toBe('audio/wav');
    expect(restArtifact.bytes.byteLength).toBe(wav.byteLength);
    expect(restArtifact.optionalLyrics).toBe('Zwrotka o streamerach');

    // Unknown error -> PROVIDER_UNCERTAIN, still called only once (no auto-retry!)
    const failing = vi.fn().mockRejectedValueOnce(new Error('network reset'));
    const failingProvider = new LyriaProvider({
      apiKey: 'fake',
      apiVersion: 'v1beta',
      timeoutMs: 5000,
      format: 'audio/wav',
      client: { createInteraction: failing }
    });
    await expect(
      failingProvider.generate(
        {
          jobId: 'job_fail',
          prompt: 'happy synth',
          mode: 'vocal',
          language: 'pl',
          targetDurationSec: 90,
          model: 'lyria-4',
          createdAt: new Date().toISOString()
        },
        new AbortController().signal
      )
    ).rejects.toThrow(/unknown outcome/i);
    expect(failing).toHaveBeenCalledTimes(1);
  });

  it('ObsWebSocketAdapter refuses remote host and toggles icon visibility on localhost mock', async () => {
    expect(
      () => new ObsWebSocketAdapter({ wsUrl: 'ws://10.0.0.5:4455', inputName: 'AI Music' })
    ).toThrow(/not be exposed remotely/i);

    const listeners = new Map<string, (data: Record<string, unknown>) => void>();
    const fakeClient: ObsClientLike = {
      connect: vi.fn().mockResolvedValue({}),
      disconnect: vi.fn().mockResolvedValue(undefined),
      call: vi.fn(async (req: string) => {
        if (req === 'GetInputList') {
          return { inputs: [{ inputName: 'AI Music', inputKind: 'ffmpeg_source' }] };
        }
        if (req === 'GetCurrentProgramScene') {
          return { currentProgramSceneName: 'Main' };
        }
        if (req === 'GetSceneItemList') {
          return { sceneItems: [{ sourceName: 'AI Music Icon', sceneItemId: 42 }] };
        }
        if (req === 'GetMediaInputStatus') {
          return { mediaState: 'OBS_MEDIA_STATE_PLAYING', mediaCursor: 500, mediaDuration: 90000 };
        }
        return {};
      }),
      on: (event, listener) => listeners.set(event, listener),
      off: (event) => listeners.delete(event)
    };

    const adapter = new ObsWebSocketAdapter({
      wsUrl: 'ws://127.0.0.1:4455',
      inputName: 'AI Music',
      iconSceneItemName: 'AI Music Icon',
      client: fakeClient
    });

    await adapter.connect();
    await adapter.prepare('C:\\audio\\song.wav', 'job_obs_1');
    await adapter.play('job_obs_1');
    await adapter.setIconVisibility(true);
    const status = await adapter.getStatus();
    expect(status.mediaState).toBe('PLAYING');
    expect(fakeClient.call).toHaveBeenCalledWith('SetSceneItemEnabled', {
      sceneName: 'Main',
      sceneItemId: 42,
      sceneItemEnabled: true
    });

    const ended = vi.fn();
    adapter.onEnded(ended);
    listeners.get('MediaInputPlaybackEnded')?.({ inputName: 'AI Music' });
    expect(ended).toHaveBeenCalledTimes(1);
    await adapter.disconnect();
  });

  it('maps Twitch chat events and extracts roles', () => {
    expect(extractTwitchRoles([{ set_id: 'moderator' }])).toEqual(['viewer', 'moderator']);
    const envelope = mapTwitchEventToEnvelope({
      message_id: 'msg-123',
      broadcaster_user_id: 'b-1',
      chatter_user_id: 'u-1',
      message: { text: '!song rock o bossie' },
      badges: [{ set_id: 'broadcaster' }]
    });
    expect(envelope?.roles).toContain('broadcaster');
    expect(envelope?.eventId).toBe('msg-123');
  });
});
