import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SHARED_MEMORY_DELIVERY_LOOKBACK_MS,
  sharedMemoryPeerDeliveriesFor,
} from '@origintrail-official/dkg-agent';
import {
  CATCHUP_STRAGGLER_RECHECK_MS,
  DEFAULT_CATCHUP_STRAGGLER_GRACE_MS,
  catchupPeersQuietForGrace,
  catchupPeersThatDeliveredRows,
  resolveCatchupStragglerGraceMs,
  CatchupSlots, runWaveSettlingOnProof, withCatchupSlot,
  type SettleOnProofWave, type EarlySettlement,
} from '../src/catchup-straggler-settle.js';
import { runSwmCatchupContinuations, SwmCatchupPassTracker } from '@origintrail-official/dkg-agent/dist/sync/catchup-pass-policy.js';
import { catchupWalkWaves } from '../src/catchup-walk-waves.js';

describe('the straggler grace setting', () => {
  it('is ten seconds unless set', () => {
    expect(DEFAULT_CATCHUP_STRAGGLER_GRACE_MS).toBe(10_000);
    expect(resolveCatchupStragglerGraceMs(undefined)).toBe(10_000);
  });

  it.each([
    ['0', 0],
    ['2500', 2_500],
    [' 2500 ', 2_500],
    ['120000', 120_000],
    ['999999', 120_000],
  ])('reads %j as %j milliseconds, at most one round', (raw, expected) => {
    expect(resolveCatchupStragglerGraceMs(raw)).toBe(expected);
  });

  it.each(['off', 'OFF', ' false ', 'no'])('reads %j as waiting for every peer', (raw) => {
    expect(resolveCatchupStragglerGraceMs(raw)).toBeUndefined();
  });

  it.each(['', '  ', 'soon', '-5', '1.5', '10s'])('keeps the default for %j', (raw) => {
    expect(resolveCatchupStragglerGraceMs(raw)).toBe(DEFAULT_CATCHUP_STRAGGLER_GRACE_MS);
  });
});

/** A wave whose rounds the test ends; it is proven once two rounds finished unless told otherwise. */
function controlledWave(peers: string[], overrides: Partial<EarlySettlement<string>>
  & Partial<Pick<SettleOnProofWave<string>, 'slots' | 'run'>> & { waitForAll?: boolean } = {}) {
  const { slots, run, waitForAll, ...policy } = overrides;
  const completed: string[] = [];
  const pending = new Map<string, { resolve: (round: string) => void; reject: (error: unknown) => void }>();
  const started: string[] = [];
  const left: string[][] = [];
  let outcome: 'pending' | 'settled' | 'failed' = 'pending';
  const wave: SettleOnProofWave<string> = {
    peers,
    slots: slots ?? new CatchupSlots(peers.length),
    run: run ?? ((peerId) => new Promise<string>((resolve, reject) => {
      started.push(peerId);
      pending.set(peerId, { resolve, reject });
    })),
    policy: waitForAll ? undefined : {
      completed: round => { completed.push(round); },
      settlement: queued => !queued && completed.length >= 2,
      quiet: async (peerIds) => [...peerIds],
      mayLeave: () => true,
      leave: (peerIds) => { left.push([...peerIds]); },
      graceMs: 1_000,
      ...policy,
    },
  };
  const settled = runWaveSettlingOnProof(wave);
  settled.then(() => { outcome = 'settled'; }, () => { outcome = 'failed'; });
  return {
    settled,
    completed,
    started,
    left,
    outcome: () => outcome,
    finish: async (peerId: string) => {
      pending.get(peerId)!.resolve(`round-${peerId}`);
      await vi.advanceTimersByTimeAsync(0);
    },
    fail: async (peerId: string, error: Error) => {
      pending.get(peerId)!.reject(error);
      await vi.advanceTimersByTimeAsync(0);
    },
  };
}

function hold(slots: CatchupSlots) {
  let release!: () => void;
  const done = slots.claim()!.run(() => new Promise<void>(resolve => { release = resolve; }), () => {}, error => { throw error; });
  return () => { release(); return done; };
}

describe('a wave that settles on proof', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(['initial', 'continuation'] as const)('queues %s at zero capacity until a detached retry releases its slot', async mode => {
    const slots = new CatchupSlots(1);
    const release = hold(slots);
    const batches = [...catchupWalkWaves(slots, ['next'], [1], mode, () => false)];
    expect(batches).toEqual([['next']]);
    const wave = controlledWave(batches[0]!, { slots, waitForAll: mode === 'continuation' });
    expect(wave.started).toEqual([]);
    expect(wave.outcome()).toBe('pending');
    await release();
    expect(wave.started).toEqual(['next']);
    await wave.finish('next');
    expect(await wave.settled).toEqual({ rounds: ['round-next'], leftRunning: [] });
  });

  it.each([false, true])('claims the first slot before the pass deadline check (expired=%s)', async expired => {
    const slots = new CatchupSlots(2);
    const tracker = new SwmCatchupPassTracker();
    for (const id of ['a', 'b']) tracker.recordPeerRound(id,
      { snapshotsResolved: 1, snapshotsTotal: 2, manifestComplete: true }, false);
    const run = vi.fn(async (id: string) => id);
    let now = 0;
    const summary = await runSwmCatchupContinuations({
      units: [{ key: 'cg', tracker, planeProven: () => false }],
      config: { maxPasses: 2, budgetMs: 10 },
      nowMs: () => now,
      runPass: async ([candidate], end) => withCatchupSlot(slots, { now: () => now, end }, firstSlot => {
        expect(slots.available).toBe(1);
        if (expired) now = end;
        return candidate!.runStarted(() => {
          expect(tracker.continuationPasses()).toBe(1);
          now = end;
          return runWaveSettlingOnProof({
            peers: candidate!.peers, slots, firstSlot, run, deadline: { now: () => now, end },
          });
        });
      }),
    });
    expect(run.mock.calls).toEqual(expired ? [] : [['a']]);
    expect(summary.continuationPasses).toBe(expired ? 0 : 1);
    expect(slots.available).toBe(2);
  });

  it('observes each owned completion once in finish order and ignores a detached answer', async () => {
    const wave = controlledWave(['a', 'b', 'c']);
    await wave.finish('b');
    await wave.finish('a');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b'], leftRunning: ['c'] });
    expect(wave.completed).toEqual(['round-b', 'round-a']);
    await wave.finish('c');
    expect(wave.completed).toEqual(['round-b', 'round-a']);
  });

  it('returns detached capacity without polling the settled membership', async () => {
    const slots = new CatchupSlots(2);
    const quiet = vi.fn(async (peers: readonly string[]) => [...peers]);
    const previous = controlledWave(['a', 'b'], { slots, quiet, settlement: () => true });
    await vi.advanceTimersByTimeAsync(1_000);
    expect((await previous.settled).leftRunning).toEqual(['a', 'b']);
    expect(slots.available).toBe(0);
    const next = controlledWave(['c'], { slots, waitForAll: true });
    expect(next.started).toEqual([]);
    await previous.finish('a');
    expect(next.started).toEqual(['c']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(quiet).toHaveBeenCalledTimes(1);
    await next.finish('c');
    await previous.finish('b');
    expect(slots.available).toBe(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('expires queued members but waits for a continuation already running', async () => {
    const slots = new CatchupSlots(1);
    let finish!: (result: string) => void;
    const run = vi.fn(() => new Promise<string>(resolve => { finish = resolve; }));
    const wave = runWaveSettlingOnProof({
      slots, run, peers: ['a', 'b'],
      deadline: { now: () => performance.now(), end: performance.now() + 100 },
    });
    let settled = false;
    void wave.then(() => { settled = true; });
    expect(() => slots.onAvailable(() => {})).toThrow('Concurrent catch-up waves'); // b waits
    await vi.advanceTimersByTimeAsync(200);
    // At the deadline b leaves the queue while a still runs: nobody waits for a slot any more.
    expect(settled).toBe(false);
    slots.onAvailable(() => {})();
    expect(slots.available).toBe(0);
    finish('round-a');
    expect(await wave).toEqual({ rounds: ['round-a'], leftRunning: [] });
    expect(run).toHaveBeenCalledTimes(1);
    expect(slots.available).toBe(1);
  });

  it('coalesces two completions during a quiet check and rechecks on the timer', async () => {
    let answer!: (peers: string[]) => void;
    const quiet = vi.fn()
      .mockImplementationOnce(() => new Promise<string[]>(resolve => { answer = resolve; }))
      .mockResolvedValueOnce([]).mockResolvedValueOnce(['c']);
    const wave = controlledWave(['a', 'b', 'c'], { quiet, graceMs: 0, settlement: () => true });
    await vi.advanceTimersByTimeAsync(0);
    expect(quiet).toHaveBeenCalledWith(['a', 'b', 'c']);
    await wave.finish('a');
    await wave.finish('b');
    answer(['a', 'b', 'c']);
    await vi.advanceTimersByTimeAsync(0);
    expect(quiet).toHaveBeenCalledTimes(2);
    expect(quiet).toHaveBeenLastCalledWith(['c']);
    expect(wave.outcome()).toBe('pending');
    await vi.advanceTimersByTimeAsync(CATCHUP_STRAGGLER_RECHECK_MS);
    expect(quiet).toHaveBeenCalledTimes(3);
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b'], leftRunning: ['c'] });
    await wave.finish('c');
  });

  it.each([false, true])('checks proof before reusing A’s slot for B (A proved the graph: %s)', async proven => {
    const slots = new CatchupSlots(2);
    const release = hold(slots); // one detached initial peer
    const started: string[] = [];
    for (const peers of catchupWalkWaves(slots, ['A', 'B'], [2], 'retry', () => true)) {
      const wave = controlledWave(peers, { slots, run: async id => { started.push(id); return id; } });
      const { rounds } = await wave.settled;
      if (proven && rounds.includes('A')) break;
    }
    expect(started).toEqual(proven ? ['A'] : ['A', 'B']);
    expect(slots.available).toBe(1);
    await release();
  });

  it('rejects a synchronous throw in the second queued callback and releases the slot', async () => {
    const slots = new CatchupSlots(1);
    const wave = controlledWave(['a', 'b'], { slots, run: id => {
      if (id === 'b') throw new Error('cannot start');
      return Promise.resolve(id);
    } });
    await expect(wave.settled).rejects.toThrow('cannot start');
    expect(slots.available).toBe(1);
  });

  it.each(['initial', 'retry'])('checks newly dispatched peers before settling %s', async mode => {
    const slots = new CatchupSlots(2);
    const release = hold(slots);
    let reply!: (ids: string[]) => void;
    const checked: string[][] = [];
    const wave = controlledWave(['a', 'b'], {
      slots, settlement: queued => mode === 'retry' || !queued,
      quiet: async ids => {
        checked.push([...ids]);
        if (checked.length === 1) return new Promise<string[]>(resolve => { reply = resolve; });
        return ids.includes('b') ? [] : ids;
      },
    });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(wave.started).toEqual(['a']);
    expect(checked).toEqual(mode === 'retry' ? [['a']] : []);
    await release();
    expect(wave.started).toEqual(['a', 'b']);
    if (mode === 'initial') await vi.advanceTimersByTimeAsync(1_000);
    reply(['a']);
    await vi.advanceTimersByTimeAsync(0);
    expect(checked.at(-1)).toEqual(['a', 'b']);
    expect(wave.outcome()).toBe('pending');
    await wave.finish('b');
    expect(await wave.settled).toEqual({ rounds: ['round-b'], leftRunning: ['a'] });
    await wave.finish('a');
  });

  it('waits for every peer while the finished ones do not prove the graph', async () => {
    const wave = controlledWave(['a', 'b', 'c'], { settlement: () => false });

    await wave.finish('b');
    await wave.finish('a');
    await vi.advanceTimersByTimeAsync(60_000);
    expect(wave.outcome()).toBe('pending');

    await wave.finish('c');
    // Rounds come back in walk order, whatever order they finished in.
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b', 'round-c'], leftRunning: [] });
    expect(wave.left).toEqual([[]]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('hands over the round a peer it leaves still runs, which ends as that peer answers', async () => {
    let leftRounds: ReadonlyMap<string, Promise<string>> | undefined;
    const wave = controlledWave(['a', 'b', 'c'], {
      leave: (_peerIds, rounds) => { leftRounds = rounds; },
    });

    await wave.finish('c');
    await wave.finish('a');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-c'], leftRunning: ['b'] });
    expect([...leftRounds!.keys()]).toEqual(['b']);

    await wave.finish('b');
    await expect(leftRounds!.get('b')).resolves.toBe('round-b');
  });

  it('settles a grace after the finished ones prove the graph, leaving a quiet straggler running', async () => {
    const wave = controlledWave(['a', 'b', 'c']);

    await wave.finish('c');
    await wave.finish('a');
    await vi.advanceTimersByTimeAsync(999);
    expect(wave.outcome()).toBe('pending');

    await vi.advanceTimersByTimeAsync(1);
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-c'], leftRunning: ['b'] });
    expect(wave.left).toEqual([['b']]);

    // A round that ends after the wave settled changes nothing.
    await wave.finish('b');
    expect(wave.left).toEqual([['b']]);
  });

  it('takes in a straggler that finishes within the grace', async () => {
    const wave = controlledWave(['a', 'b', 'c']);

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(500);
    await wave.finish('c');

    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b', 'round-c'], leftRunning: [] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('keeps waiting for a straggler that is not quiet', async () => {
    // It delivered rows of the graph, or its round is waiting on this node.
    const quiet = vi.fn(async (peerIds: readonly string[]) => peerIds.filter((peerId) => peerId !== 'c'));
    const wave = controlledWave(['a', 'b', 'c', 'd'], { quiet });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(quiet).toHaveBeenCalledWith(['c', 'd']);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wave.outcome()).toBe('pending');

    // Once it finished, the quiet one left is left running.
    await wave.finish('c');
    expect(quiet).toHaveBeenLastCalledWith(['d']);
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b', 'round-c'], leftRunning: ['d'] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('looks again each second after the grace, and settles once every straggler went quiet', async () => {
    // A round that waited on this node asks its peer, which then leaves the request unanswered.
    const quiet = vi.fn(async (peerIds: readonly string[]) => (
      quiet.mock.calls.length < 3 ? [] : [...peerIds]
    ));
    const wave = controlledWave(['a', 'b', 'c'], { quiet });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(quiet).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(CATCHUP_STRAGGLER_RECHECK_MS);
    expect(quiet).toHaveBeenCalledTimes(2);
    expect(wave.outcome()).toBe('pending');

    await vi.advanceTimersByTimeAsync(CATCHUP_STRAGGLER_RECHECK_MS);
    expect(quiet).toHaveBeenCalledTimes(3);
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b'], leftRunning: ['c'] });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('stops looking once every peer finished', async () => {
    const quiet = vi.fn(async () => []);
    const wave = controlledWave(['a', 'b', 'c'], { quiet });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(3_000);
    await wave.finish('c');

    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b', 'round-c'], leftRunning: [] });
    expect(vi.getTimerCount()).toBe(0);
    const calls = quiet.mock.calls.length;
    await vi.advanceTimersByTimeAsync(5_000);
    expect(quiet).toHaveBeenCalledTimes(calls);
  });

  it('keeps waiting when the agent cannot say which stragglers are quiet', async () => {
    const wave = controlledWave(['a', 'b', 'c'], {
      quiet: async () => { throw new Error('the agent is gone'); },
    });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wave.outcome()).toBe('pending');

    await wave.finish('c');
    expect((await wave.settled).leftRunning).toEqual([]);
  });

  it('keeps waiting while a straggler may not be left', async () => {
    const quiet = vi.fn(async (peerIds: readonly string[]) => [...peerIds]);
    const wave = controlledWave(['a', 'b', 'c', 'd'], {
      quiet,
      mayLeave: (peerId) => peerId !== 'c',
    });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(quiet).not.toHaveBeenCalled();
    expect(wave.outcome()).toBe('pending');

    await wave.finish('c');
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b', 'round-c'], leftRunning: ['d'] });
  });

  it('does not start the grace before every peer of the wave was asked', async () => {
    const wave = controlledWave(['a', 'b'], { slots: new CatchupSlots(1), settlement: queued => !queued });

    await vi.advanceTimersByTimeAsync(5_000);
    expect(wave.started).toEqual(['a']);
    expect(wave.outcome()).toBe('pending');

    await wave.finish('a');
    expect(wave.started).toEqual(['a', 'b']);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(await wave.settled).toEqual({ rounds: ['round-a'], leftRunning: ['b'] });
  });

  it('starts the grace when its last peer is asked, though no peer has finished', async () => {
    // The short retry of one peer: what the walk holds already proves the graph.
    const wave = controlledWave(['a'], { settlement: () => true });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(await wave.settled).toEqual({ rounds: [], leftRunning: ['a'] });
  });

  it('asks again when a peer finishes while the agent is being asked', async () => {
    let answer!: (peerIds: string[]) => void;
    const quiet = vi.fn()
      .mockImplementationOnce(() => new Promise<string[]>((resolve) => { answer = resolve; }))
      .mockImplementation(async (peerIds: readonly string[]) => [...peerIds]);
    const wave = controlledWave(['a', 'b', 'c', 'd'], { quiet });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(quiet).toHaveBeenCalledWith(['c', 'd']);

    await wave.finish('c');
    answer(['d']);
    await vi.advanceTimersByTimeAsync(0);

    expect(quiet).toHaveBeenCalledTimes(2);
    expect(quiet).toHaveBeenLastCalledWith(['d']);
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b', 'round-c'], leftRunning: ['d'] });
  });

  it('fails when a round fails before the wave settled, and not after', async () => {
    const failing = controlledWave(['a', 'b', 'c']);
    await failing.fail('a', new Error('the walk broke'));
    await expect(failing.settled).rejects.toThrow('the walk broke');

    const settledFirst = controlledWave(['a', 'b', 'c']);
    await settledFirst.finish('a');
    await settledFirst.finish('b');
    await vi.advanceTimersByTimeAsync(1_000);
    await settledFirst.fail('c', new Error('too late to matter'));
    expect((await settledFirst.settled).leftRunning).toEqual(['c']);
  });

  it('fails when the proof itself throws', async () => {
    const wave = controlledWave(['a', 'b', 'c'], {
      settlement: () => { throw new Error('no proof today'); },
    });

    await wave.finish('a');

    await expect(wave.settled).rejects.toThrow('no proof today');
  });

  it('rejects and releases its slot if proof aggregation fails on the last completion', async () => {
    const slots = new CatchupSlots(1);
    const wave = controlledWave(['a'], {
      slots,
      completed: () => { throw new Error('final proof update failed'); },
    });
    await wave.finish('a');
    await expect(wave.settled).rejects.toThrow('final proof update failed');
    expect(slots.available).toBe(1);
  });

  it('settles an empty wave at once', async () => {
    const wave = controlledWave([]);

    expect(await wave.settled).toEqual({ rounds: [], leftRunning: [] });
    expect(wave.left).toEqual([[]]);
  });
});

describe('the peers that delivered rows of a graph, as the host reads them for the walk', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('names the peers the agent accepted rows from since the job started, or within the lookback before it', () => {
    const agent = {};
    const deliveries = sharedMemoryPeerDeliveriesFor(agent);
    deliveries.record('peer-long-ago', 'cg', 5);
    vi.setSystemTime(Date.now() + SHARED_MEMORY_DELIVERY_LOOKBACK_MS + 60_000);
    deliveries.record('peer-before-job', 'cg', 5);
    vi.setSystemTime(Date.now() + 60_000);
    const jobStartedAtMs = Date.now();
    deliveries.record('peer-in-job', 'cg', 5);
    deliveries.record('peer-other-graph', 'cg-other', 5);

    expect(catchupPeersThatDeliveredRows(agent, 'cg', [
      'peer-long-ago', 'peer-before-job', 'peer-in-job', 'peer-other-graph', 'peer-quiet',
    ], jobStartedAtMs)).toEqual(['peer-before-job', 'peer-in-job']);
    // Another agent's deliveries are its own.
    expect(catchupPeersThatDeliveredRows({}, 'cg', ['peer-in-job'], jobStartedAtMs)).toEqual([]);
  });
});

describe('the quiet peers of a graph, as the host reads them for the walk', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('names the peers that left a request of the graph unanswered for the grace and delivered no row of it', () => {
    const agent = {};
    const deliveries = sharedMemoryPeerDeliveriesFor(agent);
    const jobStartedAtMs = Date.now();
    deliveries.asking('peer-silent', 'cg');
    deliveries.asking('peer-delivered', 'cg');
    deliveries.asking('peer-answered', 'cg')();
    deliveries.asking('peer-other-graph', 'cg-other');
    vi.setSystemTime(Date.now() + 1_000);
    deliveries.record('peer-delivered', 'cg', 5);
    vi.setSystemTime(Date.now() + 7_000);
    deliveries.asking('peer-just-asked', 'cg');
    vi.setSystemTime(Date.now() + 2_000);
    const peers = [
      'peer-silent', 'peer-delivered', 'peer-answered', 'peer-other-graph', 'peer-just-asked', 'peer-not-asked',
    ];

    expect(catchupPeersQuietForGrace(agent, 'cg', peers, jobStartedAtMs, 10_000)).toEqual(['peer-silent']);
    // A grace of 0 still needs a request the peer has not answered.
    expect(catchupPeersQuietForGrace(agent, 'cg', peers, jobStartedAtMs, 0))
      .toEqual(['peer-silent', 'peer-just-asked']);
    // Another agent's requests are its own.
    expect(catchupPeersQuietForGrace({}, 'cg', ['peer-silent'], jobStartedAtMs, 0)).toEqual([]);
  });
});
