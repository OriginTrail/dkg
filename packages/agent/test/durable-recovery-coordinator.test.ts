import { accountDurableRecoveryAction, type MutableDurableRecoveryPeerHealth } from '../src/sync/durable-recovery-peer-health.js';
import { describe, expect, it, vi } from 'vitest';
import {
  DurableRecoveryCoordinator,
  classifyDurableRecoverySlice,
  rankDurableRecoveryPeers,
  selectCanonicalDurableRecoveryManifest,
  type DurableRecoveryPeerCandidate,
} from '../src/sync/durable-recovery-coordinator.js';

const MANIFEST_A = `sha256:${'a'.repeat(64)}` as const;
const MANIFEST_B = `sha256:${'b'.repeat(64)}` as const;

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

describe('DurableRecoveryCoordinator', () => {
  it('coalesces unbound and manifest-bound triggers into one graph owner', async () => {
    const coordinator = new DurableRecoveryCoordinator<string>();
    const ownerResult = deferred<string>();
    const started = deferred<void>();
    const runOwner = vi.fn(async (owner) => {
      owner.bindManifest(MANIFEST_A);
      started.resolve();
      return ownerResult.promise;
    });

    const onConnect = coordinator.join({
      contextGraphId: 'cg',
      runOwner,
    });
    await started.promise;
    const explicit = coordinator.join({
      contextGraphId: 'cg',
      manifestDigest: MANIFEST_A,
      runOwner: vi.fn(async () => 'duplicate'),
    });
    const reconciler = coordinator.join({
      contextGraphId: 'cg',
      manifestDigest: MANIFEST_B,
      runOwner: vi.fn(async () => 'duplicate'),
    });

    expect(runOwner).toHaveBeenCalledTimes(1);
    ownerResult.resolve('terminal');
    await expect(Promise.all([onConnect, explicit, reconciler]))
      .resolves.toEqual(['terminal', 'terminal', 'terminal']);
  });

  it('creates a new owner only after the terminal owner settles', async () => {
    const coordinator = new DurableRecoveryCoordinator<number>();
    await expect(coordinator.join({
      contextGraphId: 'cg',
      manifestDigest: MANIFEST_A,
      runOwner: async () => 1,
    })).resolves.toBe(1);
    await expect(coordinator.join({
      contextGraphId: 'cg',
      manifestDigest: MANIFEST_A,
      runOwner: async () => 2,
    })).resolves.toBe(2);
  });

  it('releases both owner indexes before an immediate retry and leaves that retry owned through the old finalizer', async () => {
    const coordinator = new DurableRecoveryCoordinator<number>();
    const held = deferred<number>();
    let retry!: Promise<number>;
    const settled = vi.fn(() => {
      retry = coordinator.join({ contextGraphId: 'cg', manifestDigest: MANIFEST_A, runOwner: () => held.promise });
    });
    try {
      const first = coordinator.join({
        contextGraphId: 'cg',
        runOwner: async owner => {
          owner.bindManifest(MANIFEST_A);
          owner.settle();
          owner.settle();
          expect(settled).toHaveBeenCalledTimes(1);
          expect(() => owner.bindManifest(MANIFEST_B)).toThrow('after the durable recovery owner settled');
          return 1;
        },
        onOwnerSettled: settled,
      });
      await expect(first).resolves.toBe(1);
      const duplicate = vi.fn(async () => 3);
      const joined = coordinator.join({ contextGraphId: 'cg', manifestDigest: MANIFEST_A, runOwner: duplicate });
      expect(joined).toBe(retry);
      held.resolve(2);
      await expect(joined).resolves.toBe(2);
      expect(duplicate).not.toHaveBeenCalled();
      expect(settled).toHaveBeenCalledTimes(1);
    } finally { held.resolve(2); await retry; }
  });

  it('settles an exceptional owner once and permits a retry from the settlement callback', async () => {
    const coordinator = new DurableRecoveryCoordinator<number>();
    const failure = new Error('slice failed');
    let retry!: Promise<number>;
    const settled = vi.fn(() => {
      retry = coordinator.join({ contextGraphId: 'cg', manifestDigest: MANIFEST_A, runOwner: async () => 2 });
    });
    await expect(coordinator.join({
      contextGraphId: 'cg', manifestDigest: MANIFEST_A,
      runOwner: async () => { throw failure; }, onOwnerSettled: settled,
    })).rejects.toBe(failure);
    await expect(retry).resolves.toBe(2);
    expect(settled).toHaveBeenCalledTimes(1);
  });
});

describe('durable recovery slice outcomes', () => {
  const classify = (overrides: Partial<Parameters<typeof classifyDurableRecoverySlice>[0]>) => (
    classifyDurableRecoverySlice({
      terminalPersisted: false,
      checkpointAdvanced: false,
      manifestRebound: false,
      deniedPhases: 0,
      rejectedKcs: 0,
      dataRejectedMissingMeta: 0,
      ...overrides,
    })
  );

  it('distinguishes terminal, partial progress, no progress and incompatibility', () => {
    expect(classify({ terminalPersisted: true })).toBe('terminal');
    expect(classify({ checkpointAdvanced: true })).toBe('partial-progress');
    expect(classify({ manifestRebound: true, deniedPhases: 1 })).toBe('partial-progress');
    expect(classify({ deniedPhases: 1 })).toBe('incompatible');
    expect(classify({})).toBe('no-progress');
  });
});

describe('durable recovery peer ranking', () => {
  const candidate = (
    peerId: string,
    input: {
      manifestDigest?: typeof MANIFEST_A | typeof MANIFEST_B;
      offset?: number;
      updatedAtMs?: number;
      lastSuccessfulTransportAtMs?: number;
      attempts?: number;
      timeouts?: number;
      resets?: number;
      discoveryRank?: number;
    },
  ): DurableRecoveryPeerCandidate => ({
    peer: peerId,
    peerId,
    discoveryRank: input.discoveryRank ?? 0,
    ...(input.offset === undefined
      ? {}
      : {
          checkpoint: {
            offset: input.offset,
            updatedAtMs: input.updatedAtMs ?? 0,
            expiresAtMs: Number.MAX_SAFE_INTEGER,
            ...(input.manifestDigest ? { manifestDigest: input.manifestDigest } : {}),
          },
        }),
    health: {
      attempts: input.attempts ?? 0,
      successfulSlices: 0,
      recentTimeouts: input.timeouts ?? 0,
      recentTransportResets: input.resets ?? 0,
      ...(input.lastSuccessfulTransportAtMs === undefined
        ? {}
        : { lastSuccessfulTransportAtMs: input.lastSuccessfulTransportAtMs }),
    },
  });

  it('prefers the canonical manifest and greatest safe prefix before transport history', () => {
    const peers = [
      candidate('zero', {
        manifestDigest: MANIFEST_A,
        offset: 0,
        lastSuccessfulTransportAtMs: 500,
      }),
      candidate('wrong-generation', {
        manifestDigest: MANIFEST_B,
        offset: 5_000_000,
        lastSuccessfulTransportAtMs: 900,
      }),
      candidate('y1s97WVs', {
        manifestDigest: MANIFEST_A,
        offset: 4_191_706,
        lastSuccessfulTransportAtMs: 100,
        attempts: 4,
        timeouts: 2,
      }),
    ];

    expect(rankDurableRecoveryPeers(peers, MANIFEST_A).map(({ peerId }) => peerId))
      .toEqual(['y1s97WVs', 'zero', 'wrong-generation']);
  });

  it('uses success recency then failure rate when safe prefixes tie', () => {
    const peers = [
      candidate('unstable', {
        manifestDigest: MANIFEST_A,
        offset: 100,
        lastSuccessfulTransportAtMs: 10,
        attempts: 4,
        resets: 3,
      }),
      candidate('recent', {
        manifestDigest: MANIFEST_A,
        offset: 100,
        lastSuccessfulTransportAtMs: 20,
        attempts: 4,
        timeouts: 3,
      }),
      candidate('stable', {
        manifestDigest: MANIFEST_A,
        offset: 100,
        lastSuccessfulTransportAtMs: 10,
        attempts: 4,
        timeouts: 1,
      }),
    ];

    expect(rankDurableRecoveryPeers(peers, MANIFEST_A).map(({ peerId }) => peerId))
      .toEqual(['recent', 'stable', 'unstable']);
  });

  it('selects the manifest attached to the greatest verified prefix', () => {
    expect(selectCanonicalDurableRecoveryManifest([
      candidate('old', { manifestDigest: MANIFEST_A, offset: 90, updatedAtMs: 20 }),
      candidate('new', { manifestDigest: MANIFEST_B, offset: 100, updatedAtMs: 10 }),
    ])).toBe(MANIFEST_B);
  });
});


it('preserves partial penalties, retry neutrality, terminal decay and peer ranking', () => {
  const health = (): MutableDurableRecoveryPeerHealth => ({ attempts: 8, successfulSlices: 0, recentTimeouts: 4, recentTransportResets: 4 });
  const row = health();
  {
    accountDurableRecoveryAction(row, 'partial-progress', { timedOutPhases: 2, failedPeers: 1 }, 100);
    expect(row).toMatchObject({ successfulSlices: 1, recentTimeouts: 5, recentTransportResets: 5 });
    accountDurableRecoveryAction(row, 'unchanged', { timedOutPhases: 2, failedPeers: 1 }, 200);
    expect(row).toMatchObject({ successfulSlices: 1, recentTimeouts: 5, recentTransportResets: 5, lastSuccessfulTransportAtMs: 100 });
    accountDurableRecoveryAction(row, 'failure', { timedOutPhases: 1, failedPeers: 1 }, 300);
    accountDurableRecoveryAction(row, 'success', { timedOutPhases: 1, failedPeers: 1 }, 400);
    accountDurableRecoveryAction(row, 'terminal', { timedOutPhases: 1, failedPeers: 1 }, 500);
  }
  expect(row).toEqual({ attempts: 8, successfulSlices: 3, recentTimeouts: 4, recentTransportResets: 4, lastSuccessfulTransportAtMs: 500 });
  const candidates = [
    { peer: 'older', peerId: 'older', discoveryRank: 0, health: { ...row, lastSuccessfulTransportAtMs: 400 } },
    { peer: 'recovered', peerId: 'recovered', discoveryRank: 1, health: row },
  ];
  expect(rankDurableRecoveryPeers(candidates).map(row => row.peerId)).toEqual(['recovered', 'older']);
});
