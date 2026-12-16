import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SHARED_MEMORY_DELIVERY_LOOKBACK_MS,
  emptySharedMemorySyncResult,
  sharedMemoryPeerDeliveriesFor,
} from '@origintrail-official/dkg-agent';
import {
  DEFAULT_CATCHUP_STRAGGLER_GRACE_MS,
  catchupPeersThatDeliveredRows,
  resolveCatchupStragglerGraceMs,
  runWaveSettlingOnProof,
  sharedMemoryProvenWith,
  type SettleOnProofWave,
  type SharedMemoryRoundProof,
} from '../src/catchup-straggler-settle.js';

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
function controlledWave(peers: string[], overrides: Partial<SettleOnProofWave<string>> = {}) {
  const pending = new Map<string, { resolve: (round: string) => void; reject: (error: unknown) => void }>();
  const started: string[] = [];
  const left: string[][] = [];
  let outcome: 'pending' | 'settled' | 'failed' = 'pending';
  const wave: SettleOnProofWave<string> = {
    peers,
    concurrency: peers.length,
    run: (peerId) => new Promise<string>((resolve, reject) => {
      started.push(peerId);
      pending.set(peerId, { resolve, reject });
    }),
    provenWith: (finished) => finished.length >= 2,
    delivered: async () => [],
    mayLeave: () => true,
    leave: (peerIds) => { left.push([...peerIds]); },
    graceMs: 1_000,
    ...overrides,
  };
  const settled = runWaveSettlingOnProof(wave);
  settled.then(() => { outcome = 'settled'; }, () => { outcome = 'failed'; });
  return {
    settled,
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

describe('a wave that settles on proof', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('waits for every peer while the finished ones do not prove the graph', async () => {
    const wave = controlledWave(['a', 'b', 'c'], { provenWith: () => false });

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

  it('keeps waiting for a straggler that delivered rows of the graph', async () => {
    const delivered = vi.fn(async (peerIds: readonly string[]) => peerIds.filter((peerId) => peerId === 'c'));
    const wave = controlledWave(['a', 'b', 'c', 'd'], { delivered });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered).toHaveBeenCalledWith(['c', 'd']);
    expect(wave.outcome()).toBe('pending');

    // Once it finished, the quiet one left is left running.
    await wave.finish('c');
    expect(delivered).toHaveBeenLastCalledWith(['d']);
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b', 'round-c'], leftRunning: ['d'] });
  });

  it('keeps waiting when the agent cannot say what the stragglers delivered', async () => {
    const wave = controlledWave(['a', 'b', 'c'], {
      delivered: async () => { throw new Error('the agent is gone'); },
    });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(wave.outcome()).toBe('pending');

    await wave.finish('c');
    expect((await wave.settled).leftRunning).toEqual([]);
  });

  it('keeps waiting while a straggler may not be left', async () => {
    const delivered = vi.fn(async () => []);
    const wave = controlledWave(['a', 'b', 'c', 'd'], {
      delivered,
      mayLeave: (peerId) => peerId !== 'c',
    });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(delivered).not.toHaveBeenCalled();
    expect(wave.outcome()).toBe('pending');

    await wave.finish('c');
    expect(await wave.settled).toEqual({ rounds: ['round-a', 'round-b', 'round-c'], leftRunning: ['d'] });
  });

  it('does not start the grace before every peer of the wave was asked', async () => {
    const wave = controlledWave(['a', 'b'], { concurrency: 1, provenWith: () => true });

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
    const wave = controlledWave(['a'], { provenWith: () => true });

    await vi.advanceTimersByTimeAsync(1_000);

    expect(await wave.settled).toEqual({ rounds: [], leftRunning: ['a'] });
  });

  it('asks again when a peer finishes while the agent is being asked', async () => {
    let answer!: (peerIds: string[]) => void;
    const delivered = vi.fn()
      .mockImplementationOnce(() => new Promise<string[]>((resolve) => { answer = resolve; }))
      .mockImplementation(async () => []);
    const wave = controlledWave(['a', 'b', 'c', 'd'], { delivered });

    await wave.finish('a');
    await wave.finish('b');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(delivered).toHaveBeenCalledWith(['c', 'd']);

    await wave.finish('c');
    answer(['c']);
    await vi.advanceTimersByTimeAsync(0);

    expect(delivered).toHaveBeenCalledTimes(2);
    expect(delivered).toHaveBeenLastCalledWith(['d']);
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
      provenWith: () => { throw new Error('no proof today'); },
    });

    await wave.finish('a');

    await expect(wave.settled).rejects.toThrow('no proof today');
  });

  it('settles an empty wave at once', async () => {
    const wave = controlledWave([]);

    expect(await wave.settled).toEqual({ rounds: [], leftRunning: [] });
    expect(wave.left).toEqual([[]]);
  });
});

const FLEET_ZERO = {
  snapshotPlaneIncomplete: 0,
  fetchedMetaTriples: 0,
  fetchedDataTriples: 0,
  insertedMetaTriples: 0,
  insertedDataTriples: 0,
  bytesReceived: 0,
  resumedPhases: 0,
  timedOutPhases: 0,
  completedPhases: 0,
  checkpointAdvances: 0,
  emptyResponses: 0,
  droppedDataTriples: 0,
  failedPeers: 0,
  failedPhases: 0,
  deferredBackpressure: 0,
  deniedPhases: 0,
  continuationPasses: 0,
  replayPhaseBytesReceived: 0,
  snapshotPhaseBytesReceived: 0,
};

const nothingYet = (hasAuthority = false) => ({
  evidence: { verifiedDataPeers: 0, emptyPeers: 0, authorityEmptyPeers: 0 },
  diagnostics: { ...FLEET_ZERO },
  authorityAnswered: false,
  hasAuthority,
});

function emptyRound(authorityAnswered = false): SharedMemoryRoundProof {
  return {
    evidence: { verifiedDataPeers: 0, emptyPeers: 1 },
    payload: { ...emptySharedMemorySyncResult(), emptyResponses: 1, completedPhases: 2 },
    authorityAnswered,
  };
}

describe('whether the finished rounds prove a public graph\'s shared memory', () => {
  it('proves it once the finished peers answered clean and empty', () => {
    expect(sharedMemoryProvenWith(nothingYet(), [emptyRound(), null, emptyRound()])).toBe(true);
  });

  it('does not prove it with no round', () => {
    expect(sharedMemoryProvenWith(nothingYet(), [])).toBe(false);
    expect(sharedMemoryProvenWith(nothingYet(), [null])).toBe(false);
  });

  it('does not prove it past a peer whose answer is incomplete', () => {
    const incomplete: SharedMemoryRoundProof = {
      evidence: { verifiedDataPeers: 0, emptyPeers: 0, incompleteResponders: 1 },
      payload: { ...emptySharedMemorySyncResult(), timedOutPhases: 1 },
      authorityAnswered: false,
    };

    expect(sharedMemoryProvenWith(nothingYet(), [emptyRound(), incomplete])).toBe(false);
  });

  it('does not prove an empty graph while its plane authority has not answered', () => {
    expect(sharedMemoryProvenWith(nothingYet(true), [emptyRound(), emptyRound()])).toBe(false);
    expect(sharedMemoryProvenWith(nothingYet(true), [emptyRound(), emptyRound(true)])).toBe(true);
    expect(sharedMemoryProvenWith({ ...nothingYet(true), authorityAnswered: true }, [emptyRound()])).toBe(true);
  });

  it('does not change what the walk holds', () => {
    const before = nothingYet();

    sharedMemoryProvenWith(before, [emptyRound(), emptyRound()]);

    expect(before.evidence).toEqual({ verifiedDataPeers: 0, emptyPeers: 0, authorityEmptyPeers: 0 });
    expect(before.diagnostics).toEqual(FLEET_ZERO);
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
