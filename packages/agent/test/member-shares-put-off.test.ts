// SPDX-License-Identifier: Apache-2.0

/** Shares of a member that this node can't store at once, since something holds the graph or the asset for a time. */
import { describe, expect, it } from 'vitest';
import type { SharedMemoryApplyOutcome } from '@origintrail-official/dkg-publisher';
import { MAX_WAIT_PER_CALL_MS, MAX_WAIT_PER_SHARE_MS, pauseFor } from '../src/sync/requester/member-proven-shares.js';
import { ask, AUTHOR, HERE } from './_helpers/member-shares.js';

const LATER = { applied: false, retryable: true } as const;
const FENCED: SharedMemoryApplyOutcome = { ...LATER, fenced: true, reason: 'the scope is held' };
const names = (count: number) => Array.from({ length: count }, (_, index) => `op-${index + 1}`);

/** A call for `shares` shares at a node that answers by `answer`, with a clock that only its pauses move. */
async function callWith(shares: number, answer: (name: string, now: number) => SharedMemoryApplyOutcome | undefined, more: Parameters<typeof ask>[5] = {}, members = async () => [HERE.address, AUTHOR.address]) {
  const state = { now: 0, pauses: [] as number[], tries: [] as string[], taken: [] as string[] };
  const { result } = await ask(shares, members, undefined, undefined, 1, {
    pause: async (ms) => { state.pauses.push(ms); state.now += ms; },
    apply: async ({ shareOperationId: name }) => {
      state.tries.push(name);
      const outcome = answer(name, state.now) ?? { applied: true };
      if (outcome.applied) state.taken.push(name);
      return outcome;
    },
    ...more,
  });
  return { result, ...state };
}

describe('a share that can\'t be stored at once', () => {
  it('is tried again until the catalog lets go of the scope', async () => {
    const { result, pauses, taken } = await callWith(5, (_name, now) => (now < 1_100 ? FENCED : undefined));
    expect(pauses).toEqual([200, 400, 800]);
    expect(taken).toEqual(names(5));
    expect(result).toMatchObject({ takenShares: 5, completed: true });
  });

  it('is put off after five seconds, and taken after the last one', async () => {
    const { result, pauses, taken } = await callWith(3, (_name, now) => (now < 7_000 ? FENCED : undefined));
    expect(pauses.slice(0, 7).reduce((sum, ms) => sum + ms, 0)).toBe(MAX_WAIT_PER_SHARE_MS);
    expect(Math.max(...pauses)).toBe(1_000);
    expect(taken).toEqual(['op-2', 'op-3', 'op-1']);
    expect(result).toMatchObject({ takenShares: 3, completed: true });
  });

  it('is waited for thirty seconds in a call at most', async () => {
    const { result, pauses, tries } = await callWith(20, () => FENCED);
    expect(pauses.reduce((sum, ms) => sum + ms, 0)).toBe(MAX_WAIT_PER_CALL_MS);
    // Each share is still tried, and once more at the end.
    expect(names(20).every((name) => tries.filter((tried) => tried === name).length >= 2)).toBe(true);
    expect(result).toMatchObject({ takenShares: 0, notLookedAt: 0, completed: false });
  });

  it('doesn\'t hold up the others when the reason may last', async () => {
    const { result, pauses, tries, taken } = await callWith(6, (name) => (name === 'op-2' ? { ...LATER, reason: 'a publish is open' } : undefined));
    expect(pauses).toEqual([200]);
    expect(tries.filter((name) => name === 'op-2')).toHaveLength(3);
    expect(taken).toEqual(['op-1', 'op-3', 'op-4', 'op-5', 'op-6']);
    expect(result).toMatchObject({ takenShares: 5, completed: false });
  });

  it('is not tried again when it is refused for good', async () => {
    const { result, pauses, tries } = await callWith(2, (name) => (name === 'op-1' ? { ...LATER, retryable: false, reason: 'no' } : undefined));
    expect([pauses, tries]).toEqual([[], ['op-1', 'op-2']]);
    expect(result).toMatchObject({ takenShares: 1, completed: true });
  });

  it('is not taken when its author leaves the list meanwhile', async () => {
    let list = [HERE.address, AUTHOR.address];
    const { result, tries } = await callWith(2, () => FENCED, { pause: async () => { list = [HERE.address]; } }, async () => list);
    expect(tries).toEqual(['op-1']);
    expect(result).toMatchObject({ takenShares: 0 });
  });

  it('ends the call at once when the node stops, and waits for the next one', async () => {
    const stop = new AbortController();
    const { result, tries } = await callWith(4, () => FENCED, { signal: stop.signal, pause: async () => stop.abort() });
    expect(tries).toEqual(['op-1']);
    expect(result).toMatchObject({ takenShares: 0, notLookedAt: 4, completed: false });
    expect(result.place).toBeDefined();
    const pause = pauseFor(600_000, AbortSignal.timeout(10));
    await expect(pause).resolves.toBeUndefined();
  });

  it('ends the call when its time is up, and waits for the next one', async () => {
    let time = true;
    const admission = { canAdmitWork: () => time, assertCurrent: () => {}, capTimeout: (ms: number) => Math.min(ms, 70), admitTimeout: (ms: number) => ms };
    const waits: number[] = [];
    const { result, tries } = await callWith(3, () => FENCED, { admit: () => admission, pause: async (ms) => { waits.push(ms); time = false; } });
    expect([waits, tries]).toEqual([[70], ['op-1']]);
    expect(result).toMatchObject({ takenShares: 0, notLookedAt: 3, completed: false });
  });
});
