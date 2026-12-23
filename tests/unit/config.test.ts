import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { assertLocalObsUrl, loadEnv, parseConfig, parseJsonNoDuplicateKeys } from '../../src/core/config.js';

describe('config', () => {
  it('defaults to safe mock mode with paid generation disabled', () => {
    const cfg = parseConfig({});
    expect(cfg.mode).toBe('mock');
    expect(cfg.allowPaidGeneration).toBe(false);
    expect(cfg.billing.policy).toBe('credit-only');
    expect(cfg.billing.failClosed).toBe(true);
    expect(cfg.obs.autoResumeAfterRestart).toBe(false);
    expect(cfg.overlay.host).toBe('127.0.0.1');
  });

  it('rejects non-localhost overlay hosts', () => {
    expect(() => parseConfig({ overlay: { host: '0.0.0.0' } })).toThrow();
    expect(() => parseConfig({ overlay: { host: '192.168.1.50' } })).toThrow();
  });

  it('allows localhost OBS WebSocket URLs and rejects remote ones', () => {
    expect(assertLocalObsUrl('ws://127.0.0.1:4455').hostname).toBe('127.0.0.1');
    expect(assertLocalObsUrl('ws://localhost:4455').hostname).toBe('localhost');
    expect(() => assertLocalObsUrl('ws://192.168.0.10:4455')).toThrow(/not be exposed remotely/i);
    expect(() => assertLocalObsUrl('wss://obs.example.com:4455')).toThrow(/not be exposed remotely/i);
    expect(() => assertLocalObsUrl('http://127.0.0.1:4455')).toThrow(/ws:\/\/ or wss:\/\//i);
  });

  it('loads env with default localhost OBS URL', () => {
    const env = loadEnv({});
    expect(env.obsWsUrl).toBe('ws://127.0.0.1:4455');
    expect(env.geminiApiKey).toBeUndefined();
  });

  it('parses config.example.json strictly without duplicate keys', () => {
    const raw = readFileSync('config.example.json', 'utf8');
    const parsed = parseConfig(parseJsonNoDuplicateKeys(raw));
    expect(parsed.billing.requireProjectBinding).toBe(true);
    expect(parsed.billing.allowCashFallback).toBe(false);
    expect(parsed.billing.allowAutoTopUp).toBe(false);
    expect(() => parseConfig({ billing: { unknownFlag: true } })).toThrow();
    expect(() => parseConfig({ billing: { requireProjectBinding: false } })).toThrow();
  });
});
