import { describe, expect, it } from 'vitest';
import { assertTransition, canTransition, isTerminalStatus } from '../../src/core/state-machine.js';

describe('state-machine', () => {
  it('allows happy path transitions', () => {
    expect(canTransition('QUEUED', 'GENERATING')).toBe(true);
    expect(canTransition('GENERATING', 'VALIDATING')).toBe(true);
    expect(canTransition('VALIDATING', 'READY')).toBe(true);
    expect(canTransition('READY', 'STARTING')).toBe(true);
    expect(canTransition('STARTING', 'PLAYING')).toBe(true);
    expect(canTransition('PLAYING', 'COMPLETED')).toBe(true);
  });

  it('allows UNCERTAIN for unknown paid generation outcomes', () => {
    expect(canTransition('GENERATING', 'UNCERTAIN')).toBe(true);
    expect(canTransition('VALIDATING', 'UNCERTAIN')).toBe(true);
    expect(canTransition('UNCERTAIN', 'READY')).toBe(true);
    expect(canTransition('UNCERTAIN', 'FAILED')).toBe(true);
    expect(canTransition('UNCERTAIN', 'QUEUED')).toBe(false);
  });

  it('rejects invalid transitions and identifies terminal states', () => {
    expect(() => assertTransition('QUEUED', 'PLAYING', 'job_1')).toThrow(/Invalid state transition/);
    expect(() => assertTransition('COMPLETED', 'QUEUED', 'job_1')).toThrow();
    expect(isTerminalStatus('COMPLETED')).toBe(true);
    expect(isTerminalStatus('FAILED')).toBe(true);
    expect(isTerminalStatus('CANCELLED')).toBe(true);
    expect(isTerminalStatus('REJECTED')).toBe(true);
    expect(isTerminalStatus('UNCERTAIN')).toBe(false);
    expect(isTerminalStatus('PAUSED')).toBe(false);
  });
});
