import { describe, expect, it, vi } from 'vitest';
import type { TimestampMsV1 } from '@origintrail-official/dkg-core';

import { isInventoryPersistenceFailure } from '../src/rfc64/inventory-persistence-failure.js';
import { coordinateSwmInventoryMutationV1, successorIssuedAtV1 } from '../src/rfc64/swm-author-inventory-coordinator-v1.js';

const at = (ms: string) => ms as TimestampMsV1;

describe('the mutation coordinator the flat and paged inventory writers share', () => {
  it('issues a successor no earlier than requested, than its predecessor, or than its rows', () => {
    expect(successorIssuedAtV1(at('200'), [])).toBe('200');
    expect(successorIssuedAtV1(at('200'), [at('150'), undefined, at('250'), at('240')])).toBe('250');
    // Compared as integers, past what a double holds exactly.
    expect(successorIssuedAtV1(at('9007199254740993'), [at('9007199254740992')])).toBe('9007199254740993');
  });

  it('signs and commits once when nothing moves, and signs nothing for a result that needs no new head', async () => {
    const sign = vi.fn(async (plan: string, issuedAt: TimestampMsV1) => `${plan}@${issuedAt}`);
    await expect(coordinateSwmInventoryMutationV1({ issuedAt: at('100'), maxCasAttempts: 4 }, 'upsert', {
      plan: async () => ({ kind: 'commit', plan: 'next', notBefore: [at('150')] }),
      sign,
      commit: (_plan, signed, attempt) => ({ signed, attempt }),
    })).resolves.toEqual({ signed: 'next@150', attempt: 1 });
    expect(sign).toHaveBeenCalledOnce();

    const untouched = vi.fn();
    await expect(coordinateSwmInventoryMutationV1({ issuedAt: at('100'), maxCasAttempts: 4 }, 'upsert', {
      plan: async attempt => ({ kind: 'return', result: { existing: attempt } }),
      sign: untouched,
      commit: untouched,
    })).resolves.toEqual({ existing: 1 });
    expect(untouched).not.toHaveBeenCalled();
  });

  it('plans and signs again after each lost commit, then gives up as a retryable persistence failure', async () => {
    const plan = vi.fn(async (attempt: number) => ({ kind: 'commit' as const, plan: attempt, notBefore: [] }));
    const sign = vi.fn(async (planned: number) => planned);
    const failure = await coordinateSwmInventoryMutationV1({ issuedAt: at('1'), maxCasAttempts: 3 }, 'removal', {
      plan, sign, commit: () => 'moved' as const,
    }).catch((error: unknown) => error);
    expect(failure).toMatchObject({
      code: 'swm-inventory-producer-conflict', message: expect.stringContaining('removal did not converge after 3 CAS attempts'),
    });
    expect(isInventoryPersistenceFailure(failure)).toBe(true);
    expect(plan.mock.calls.map(([attempt]) => attempt)).toEqual([1, 2, 3]);
    expect(sign).toHaveBeenCalledTimes(3);
  });

  it('spends an attempt without signing when the plan finds the head already moved', async () => {
    const sign = vi.fn(async () => 'signed');
    let plans = 0;
    await expect(coordinateSwmInventoryMutationV1({ issuedAt: at('1'), maxCasAttempts: 2 }, 'upsert', {
      plan: async attempt => (++plans === 1 ? 'moved' : { kind: 'commit', plan: attempt, notBefore: [] }),
      sign,
      commit: (planned, signed, attempt) => ({ planned, signed, attempt }),
    })).resolves.toEqual({ planned: 2, signed: 'signed', attempt: 2 });
    expect(sign).toHaveBeenCalledOnce();
  });
});
