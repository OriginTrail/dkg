import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { QueryResult } from '@origintrail-official/dkg-storage';
import { promoteClaimRefusal } from '../src/assertion-promote-evidence.js';
import { makePublisher, seedShared } from './_helpers/assertion-pull.js';

// A pause lasts until everything that doesn't wait for it has gone on.
const pauses = vi.hoisted(() => ({ ms: [] as number[], running: false }));
vi.mock('node:timers/promises', async original => ({
  ...await original<typeof import('node:timers/promises')>(),
  setTimeout: async (ms: number) => {
    Object.assign(pauses, { ms: [...pauses.ms, ms], running: true });
    await new Promise<void>(resolve => { setImmediate(resolve); });
    pauses.running = false;
  },
}));

type Claim = readonly [ids: QueryResult, intents: QueryResult];
const rows = (...bindings: Array<Record<string, string>>): QueryResult => ({ type: 'bindings', bindings });
const OPERATION = 'operation-1', INTENT = '{"version":1}';
const ID_ROW = { id: JSON.stringify(OPERATION) }, INTENT_ROW = { intent: JSON.stringify(INTENT) };
const COMPLETE: Claim = [rows(ID_ROW), rows(INTENT_ROW)];

/** Gives one answer after the other, and none before a pause is over. The last one stays. */
function store(...answers: Claim[]) {
  return vi.fn(async () => {
    expect(pauses.running).toBe(false);
    return answers.length > 1 ? answers.shift()! : answers[0]!;
  });
}

describe('reading back the claim of a share', () => {
  beforeEach(() => { pauses.ms = []; });

  it('takes a complete claim at the first look', async () => {
    const read = store(COMPLETE);
    expect(await promoteClaimRefusal(read, OPERATION, INTENT)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(pauses.ms).toEqual([]);
  });

  it.each<[string, Claim]>([
    ['no ID', [rows(), rows(INTENT_ROW)]],
    ['a row without the ID', [rows({}), rows(INTENT_ROW)]],
    ['no intent', [rows(ID_ROW), rows()]],
    ['a row without the intent', [rows(ID_ROW), rows({})]],
    ['neither', [rows(), rows()]],
  ])('reads both again after an answer with %s', async (_what, first) => {
    const read = store(first, COMPLETE);
    expect(await promoteClaimRefusal(read, OPERATION, INTENT)).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(2);
    expect(pauses.ms).toEqual([10]);
  });

  it('takes a claim that is complete at the last look, and refuses one that is not', async () => {
    const incomplete: Claim = [rows(ID_ROW), rows({})];
    expect(await promoteClaimRefusal(store(incomplete, incomplete, incomplete, COMPLETE), OPERATION, INTENT)).toBeUndefined();
    expect(pauses.ms).toEqual([10, 100, 500]);

    const read = store(incomplete);
    expect(await promoteClaimRefusal(read, OPERATION, INTENT)).toMatchObject({
      withdraw: true,
      error: { code: 'KA_SHARE_OPERATION_ID_CONFLICT', readback: { outcome: 'inconclusive', id: 'match', intent: 'unbound' } },
    });
    expect(read).toHaveBeenCalledTimes(4);
  });

  it.each<[string, Claim, string, boolean]>([
    ['another ID', [rows({ id: '"operation-2"' }), rows(INTENT_ROW)], 'conflicting', true],
    ['a second ID', [rows(ID_ROW, { id: '"operation-2"' }), rows(INTENT_ROW)], 'conflicting', true],
    ['another intent and no ID', [rows(), rows({ intent: '"{}"' })], 'conflicting', true],
    ['a second intent', [rows(ID_ROW), rows(INTENT_ROW, { intent: '"{}"' })], 'conflicting', true],
    ['an ID that is no literal', [rows({ id: 'operation-1' }), rows(INTENT_ROW)], 'corrupt', false],
    ['an intent that is no literal, and no ID', [rows(), rows({ intent: '{}' })], 'corrupt', false],
  ])('looks no further when it finds %s', async (_what, found, outcome, withdraw) => {
    const first = store(found, COMPLETE), second = store([rows(ID_ROW), rows({})], found, COMPLETE);
    expect(await promoteClaimRefusal(first, OPERATION, INTENT)).toMatchObject({ withdraw, error: { readback: { outcome } } });
    expect(await promoteClaimRefusal(second, OPERATION, INTENT)).toMatchObject({ withdraw, error: { readback: { outcome } } });
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(2);
  });

  it.each([['id', 'shareOperationId'], ['intent', 'promoteOperationIntent']])(
    'shares an asset when the store leaves out the value of ?%s once', async (column, predicate) => {
      const made = await makePublisher(), query = made.store.query.bind(made.store);
      let found = 0;
      made.store.query = async (sparql, options) => {
        const answer = await query(sparql, options);
        if (!sparql.includes(`SELECT ?${column} WHERE`) || !sparql.includes(predicate)) return answer;
        if (answer.type !== 'bindings' || answer.bindings.length === 0) return answer;
        found += 1;
        return found === 1 ? rows({}) : answer;
      };
      try {
        await expect(seedShared(made.publisher, made.store)).resolves.toBeTruthy();
        expect(found).toBe(2);
      } finally {
        await made.store.close();
      }
    });
});
