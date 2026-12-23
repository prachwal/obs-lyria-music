import { afterEach, describe, expect, it } from 'vitest';
import { BillingGuard, hashKeyFingerprint } from '../../src/core/billing-guard.js';
import { parseConfig } from '../../src/core/config.js';
import type { BillingConfirmation } from '../../src/core/types.js';
import { SqliteStore } from '../../src/storage/sqlite-store.js';

describe('BillingGuard (#13 credit-only, fail-closed)', () => {
  const stores: SqliteStore[] = [];
  const apiKey = 'fake-test-gemini-key-not-real';
  const projectId = 'test-credit-project-id';
  const fixedNow = new Date('2026-12-23T12:00:00.000Z');

  afterEach(() => {
    while (stores.length > 0) stores.pop()?.close();
  });

  function makeConfirmation(overrides?: Partial<BillingConfirmation>): BillingConfirmation {
    return {
      projectId,
      keyFingerprintSha256: hashKeyFingerprint(apiKey),
      availableCreditUsdCents: 500,
      observedAt: '2026-12-23T11:00:00.000Z',
      expiresAt: '2026-12-24T11:00:00.000Z',
      confirmedBy: 'owner',
      ...overrides
    };
  }

  function makeGuard(options: {
    mode?: 'mock' | 'live';
    allowPaidGeneration?: boolean;
    geminiApiKey?: string;
    geminiProjectId?: string;
    confirmation?: BillingConfirmation | null | 'invalid';
    maxDailyUsdCents?: number;
    maxMonthlyUsdCents?: number;
  }) {
    const store = new SqliteStore(':memory:');
    stores.push(store);
    const config = parseConfig({
      mode: options.mode ?? 'live',
      allowPaidGeneration: options.allowPaidGeneration ?? true,
      billing: {
        maxDailyUsdCents: options.maxDailyUsdCents ?? 100,
        maxMonthlyUsdCents: options.maxMonthlyUsdCents ?? 1000
      }
    });
    const guard = new BillingGuard({
      config,
      env: {
        obsWsUrl: 'ws://127.0.0.1:4455',
        geminiApiKey: options.geminiApiKey,
        geminiProjectId: options.geminiProjectId
      },
      budgetRepo: store,
      clock: () => fixedNow,
      confirmationLoader: () =>
        options.confirmation === undefined ? makeConfirmation() : options.confirmation
    });
    return { guard, store };
  }

  it('always allows mock mode with zero cost', () => {
    const { guard } = makeGuard({ mode: 'mock', allowPaidGeneration: false, confirmation: null });
    const decision = guard.evaluate({ requestedLive: false });
    expect(decision.allowed).toBe(true);
    expect(decision.mode).toBe('mock');
    expect(decision.estimatedCostUsdCents).toBe(0);
  });

  it('blocks live mode when allowPaidGeneration is false', () => {
    const { guard } = makeGuard({
      mode: 'live',
      allowPaidGeneration: false,
      geminiApiKey: apiKey,
      geminiProjectId: projectId
    });
    expect(guard.evaluate({ requestedLive: true })).toMatchObject({
      allowed: false,
      reasonCode: 'PAID_OPT_IN_REQUIRED'
    });
  });

  it('blocks live mode on missing key, missing/invalid/expired confirmation', () => {
    expect(
      makeGuard({ geminiApiKey: undefined, geminiProjectId: projectId }).guard.evaluate({
        requestedLive: true
      }).reasonCode
    ).toBe('BILLING_BLOCKED');

    expect(
      makeGuard({ geminiApiKey: apiKey, geminiProjectId: projectId, confirmation: null }).guard.evaluate({
        requestedLive: true
      }).reasonCode
    ).toBe('BILLING_CONFIRMATION_MISSING');

    expect(
      makeGuard({ geminiApiKey: apiKey, geminiProjectId: projectId, confirmation: 'invalid' }).guard.evaluate({
        requestedLive: true
      }).reasonCode
    ).toBe('BILLING_BLOCKED');

    expect(
      makeGuard({
        geminiApiKey: apiKey,
        geminiProjectId: projectId,
        confirmation: makeConfirmation({ expiresAt: '2026-12-23T11:30:00.000Z' })
      }).guard.evaluate({ requestedLive: true }).reasonCode
    ).toBe('BILLING_CONFIRMATION_EXPIRED');
  });

  it('blocks on project mismatch, key rotation, and insufficient credit', () => {
    expect(
      makeGuard({
        geminiApiKey: apiKey,
        geminiProjectId: 'wrong-project'
      }).guard.evaluate({ requestedLive: true }).reasonCode
    ).toBe('BILLING_PROJECT_MISMATCH');

    expect(
      makeGuard({
        geminiApiKey: 'different-key',
        geminiProjectId: projectId
      }).guard.evaluate({ requestedLive: true }).reasonCode
    ).toBe('BILLING_KEY_CHANGED');

    expect(
      makeGuard({
        geminiApiKey: apiKey,
        geminiProjectId: projectId,
        confirmation: makeConfirmation({ availableCreditUsdCents: 5 })
      }).guard.evaluate({ requestedLive: true }).reasonCode
    ).toBe('BILLING_INSUFFICIENT_FUNDS');
  });

  it('rejects future observedAt, expiresAt <= observedAt, and locked/reconciliation states', () => {
    expect(
      makeGuard({
        geminiApiKey: apiKey,
        geminiProjectId: projectId,
        confirmation: makeConfirmation({ observedAt: '2026-12-23T15:00:00.000Z' })
      }).guard.evaluate({ requestedLive: true }).reasonCode
    ).toBe('BILLING_BLOCKED');

    expect(
      makeGuard({
        geminiApiKey: apiKey,
        geminiProjectId: projectId,
        confirmation: makeConfirmation({
          observedAt: '2026-12-23T11:00:00.000Z',
          expiresAt: '2026-12-23T11:00:00.000Z'
        })
      }).guard.evaluate({ requestedLive: true }).reasonCode
    ).toBe('BILLING_BLOCKED');

    expect(
      makeGuard({ geminiApiKey: apiKey, geminiProjectId: projectId }).guard.evaluate({
        requestedLive: true,
        probeState: 'RECONCILIATION_REQUIRED'
      }).reasonCode
    ).toBe('BILLING_BLOCKED');

    expect(
      makeGuard({ geminiApiKey: apiKey, geminiProjectId: projectId }).guard.evaluate({
        requestedLive: true,
        liveLockReason: 'previous_timeout'
      }).reasonCode
    ).toBe('BILLING_BLOCKED');
  });

  it('allows live request when all credit-only preflight checks pass', () => {
    const { guard } = makeGuard({
      geminiApiKey: apiKey,
      geminiProjectId: projectId
    });
    const decision = guard.evaluate({ requestedLive: true });
    expect(decision.allowed).toBe(true);
    expect(decision.mode).toBe('live');
    expect(decision.reasonCode).toBe('CREDIT_CONFIRMED');
    expect(decision.remainingCreditUsdCents).toBe(490);
  });
});
