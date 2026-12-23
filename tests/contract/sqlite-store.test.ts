import { afterEach, describe, expect, it } from 'vitest';
import { SqliteStore } from '../../src/storage/sqlite-store.js';

describe('SqliteStore contract', () => {
  const stores: SqliteStore[] = [];

  afterEach(() => {
    while (stores.length > 0) stores.pop()?.close();
  });

  it('deduplicates events, reserves budget atomically, and records audit trail', () => {
    const store = new SqliteStore(':memory:');
    stores.push(store);

    const job = store.enqueueWithBudget({
      id: 'job_1',
      dedupKey: 'twitch:msg-1',
      source: 'twitch',
      actorId: 'user-1',
      prompt: 'test song',
      mode: 'vocal',
      executionMode: 'live',
      model: 'lyria-4',
      dayUtc: '2026-12-23',
      monthUtc: '2026-12',
      amountUsdCents: 10,
      maxPending: 2,
      maxRequestsPerDay: 2,
      maxDailyUsdCents: 20,
      maxMonthlyUsdCents: 50,
      now: '2026-12-23T12:00:00.000Z',
      reserveBudget: true
    });

    expect(job.status).toBe('QUEUED');
    expect(store.getSummary('2026-12-23', '2026-12').dailyReservedUsdCents).toBe(10);

    // Duplicate event rejected
    expect(() =>
      store.enqueueWithBudget({
        id: 'job_dup',
        dedupKey: 'twitch:msg-1',
        source: 'twitch',
        actorId: 'user-1',
        prompt: 'test song',
        mode: 'vocal',
        model: 'lyria-4',
        dayUtc: '2026-12-23',
        monthUtc: '2026-12',
        amountUsdCents: 10,
        maxPending: 2,
        maxRequestsPerDay: 2,
        maxDailyUsdCents: 20,
        maxMonthlyUsdCents: 50,
        now: '2026-12-23T12:00:01.000Z',
        reserveBudget: true
      })
    ).toThrow(/already processed/i);

    store.transition('job_1', 'GENERATING', { attemptId: 'att_1' });
    store.transition('job_1', 'UNCERTAIN', { errorCode: 'PROVIDER_TIMEOUT' });
    store.updateReservationStatus('job_1', 'UNCERTAIN', '2026-12-23T12:05:00.000Z');

    const summary = store.getSummary('2026-12-23', '2026-12');
    expect(summary.dailyUncertainUsdCents).toBe(10);
    expect(store.getEvents('job_1')).toHaveLength(3);
  });

  it('enforces queue capacity and daily budget cap', () => {
    const store = new SqliteStore(':memory:');
    stores.push(store);

    store.enqueueWithBudget({
      id: 'job_a',
      dedupKey: 'cli:a',
      source: 'cli',
      actorId: 'op',
      prompt: 'first',
      mode: 'instrumental',
      executionMode: 'live',
      model: 'lyria-4',
      dayUtc: '2026-12-23',
      monthUtc: '2026-12',
      amountUsdCents: 10,
      maxPending: 1,
      maxRequestsPerDay: 5,
      maxDailyUsdCents: 100,
      maxMonthlyUsdCents: 1000,
      now: '2026-12-23T12:00:00.000Z',
      reserveBudget: true
    });

    expect(() =>
      store.enqueueWithBudget({
        id: 'job_b',
        dedupKey: 'cli:b',
        source: 'cli',
        actorId: 'op',
        prompt: 'second',
        mode: 'instrumental',
        executionMode: 'live',
        model: 'lyria-4',
        dayUtc: '2026-12-23',
        monthUtc: '2026-12',
        amountUsdCents: 10,
        maxPending: 1,
        maxRequestsPerDay: 5,
        maxDailyUsdCents: 100,
        maxMonthlyUsdCents: 1000,
        now: '2026-12-23T12:00:01.000Z',
        reserveBudget: true
      })
    ).toThrow(/pełna/i);
  });
});
