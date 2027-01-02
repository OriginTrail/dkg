/** Focused integration lane for byte-aware exact-VM host recovery. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { DKGAgent } from '../src/index.js';
import type { OrdinalRecoveryTarget } from '../src/chain-reconciler.js';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { createVmRecoveryHostHarness } from './_helpers/vm-recovery-host.js';

interface RecoveryTarget extends OrdinalRecoveryTarget {
  readonly localCgId: string;
  readonly onChainCgId: string;
  readonly ordinal: number;
  readonly ual: string;
  readonly merkleRoot: string;
  readonly kaId: string;
  readonly reason: 'no-swm';
}

function recoveryTarget(
  localCgId: string,
  ordinal: number,
): RecoveryTarget {
  return {
    localCgId,
    onChainCgId: '1',
    ordinal,
    ual: `did:dkg:base:84532/0x0000000000000000000000000000000000000001/${ordinal}`,
    merkleRoot: `root-${ordinal}`,
    kaId: String(ordinal),
    reason: 'no-swm',
  };
}

async function createRecoveryHarness(options: {
  name: string;
  localCgId: string;
  peers: readonly string[];
  targetCount: number;
  unknownFootprints?: boolean;
  useRegisteredChainFootprints?: boolean;
  footprintForOrdinal?: (
    ordinal: number,
  ) => Readonly<{ byteSize: bigint; merkleLeafCount: bigint }>;
  onFetch: (
    peerId: string,
    targets: readonly RecoveryTarget[],
    recovered: Set<number>,
    signal?: AbortSignal,
  ) => 'found' | 'clean-absent' | 'incomplete';
}) {
  return createVmRecoveryHostHarness({
    ...options,
    sizingUnavailable: options.unknownFootprints,
    useRegisteredChainFootprints: options.useRegisteredChainFootprints,
    footprintForOrdinal: options.footprintForOrdinal,
    targetForOrdinal: (ordinal) => recoveryTarget(options.localCgId, ordinal),
  });
}

describe('VM recovery microbatch host — adversarial integration', () => {
  const agents: DKGAgent[] = [];

  afterEach(async () => {
    await Promise.all(agents.splice(0).map((agent) =>
      agent.stop().catch(() => undefined)));
  });

  it('rotates after spending one proven-holder reuse in the recovery slice', async () => {
    const holder = '12D3KooWExactProvenAHolder';
    const fallback = '12D3KooWExactProvenZFallback';
    const localCgId = '0x0000000000000000000000000000000000000001/proven-holder';
    const harness = await createRecoveryHarness({
      name: 'ExactVmProvenHolderBurst',
      localCgId,
      peers: [holder, fallback],
      targetCount: 4,
      unknownFootprints: true,
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);
    const result = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, harness.targets, 100, () => true,
    );

    expect(harness.fetched).toEqual([
      { peerId: holder, uals: [harness.targets[0]!.ual] },
      { peerId: holder, uals: [harness.targets[1]!.ual] },
      { peerId: fallback, uals: [harness.targets[2]!.ual] },
      { peerId: fallback, uals: [harness.targets[3]!.ual] },
    ]);
    expect(harness.maxActiveFetches()).toBe(1);
    expect(result.attemptedOrdinals).toEqual(harness.targets.map(({ ordinal }) => ordinal));
    expect([...result.outcomes.values()]).toEqual(
      harness.targets.map(() => ({ status: 'reconciled', blockNumber: 100 })),
    );
  });

  it('stops reusing a proven holder after a clean absence', async () => {
    const holder = '12D3KooWExactRevocationAHolder';
    const fallback = '12D3KooWExactRevocationZFallback';
    const localCgId = '0x0000000000000000000000000000000000000001/revoke-holder';
    const harness = await createRecoveryHarness({
      name: 'ExactVmProvenHolderRevocation',
      localCgId,
      peers: [holder, fallback],
      targetCount: 3,
      unknownFootprints: true,
      onFetch: (peerId, requested, recovered) => {
        let allFound = true;
        for (const target of requested) {
          const found = (peerId === holder && target.ordinal === 0)
            || (peerId === fallback && target.ordinal === 2);
          if (found) recovered.add(target.ordinal);
          else allFound = false;
        }
        return allFound ? 'found' : 'clean-absent';
      },
    });
    agents.push(harness.agent);
    const result = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, harness.targets, 100, () => true,
    );

    expect(harness.fetched).toEqual([
      { peerId: holder, uals: [harness.targets[0]!.ual] },
      { peerId: holder, uals: [harness.targets[1]!.ual] },
      { peerId: fallback, uals: [harness.targets[2]!.ual] },
    ]);
    expect(result.attemptedOrdinals).toEqual([0, 1, 2]);
    expect(result.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect(result.outcomes.get(1)?.status).toBe('pending');
    expect(result.outcomes.get(2)).toEqual({ status: 'reconciled', blockNumber: 100 });
  });

  it('uses one proven-holder microbatch and independently revalidates every UAL', async () => {
    const holder = '12D3KooWMicrobatchAHolder';
    const fallback = '12D3KooWMicrobatchZFallback';
    const localCgId = '0x0000000000000000000000000000000000000001/many-small';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchManySmall',
      localCgId,
      peers: [holder, fallback],
      targetCount: 8,
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);

    const result = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, harness.targets, 100, () => true,
    );

    expect(harness.fetched).toEqual([
      { peerId: holder, uals: [harness.targets[0]!.ual] },
      { peerId: holder, uals: harness.targets.slice(1).map(({ ual }) => ual) },
    ]);
    expect(result.attemptedOrdinals).toEqual(harness.targets.map(({ ordinal }) => ordinal));
    expect([...result.outcomes.values()]).toEqual(
      harness.targets.map(() => ({ status: 'reconciled', blockNumber: 100 })),
    );
    expect(harness.maxActiveFetches()).toBe(1);
  });

  it('allows only one post-probe microbatch from a proven holder in one slice', async () => {
    const holder = '12D3KooWBoundedReuseHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/bounded-reuse';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchBoundedReuse',
      localCgId,
      peers: [holder],
      targetCount: 25,
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);

    const result = await harness.run();

    expect(harness.fetched.map(({ uals }) => uals.length)).toEqual([1, 10]);
    expect(result.attemptedOrdinals).toEqual(
      Array.from({ length: 11 }, (_, ordinal) => ordinal),
    );
    expect(result.outcomes.size).toBe(11);
    expect(result.continuationOrdinal).toBe(11);
  });

  it('keeps slow exact recovery within the per-pass peer budget after cooldown expiry', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-07-20T18:00:00.000Z'));
      const peerBudget = DKGAgentBase.VM_RECONCILE_EXACT_PEER_MAX;
      const localCgId = '0x0000000000000000000000000000000000000001/slow-exact-budget';
      const peers = Array.from(
        { length: peerBudget + 1 },
        (_, index) => `12D3KooWSlowExactBudget${index}`,
      );
      const harness = await createRecoveryHarness({
        name: 'SlowExactVmPassBudget',
        localCgId,
        peers,
        targetCount: peerBudget + 1,
        unknownFootprints: true,
        onFetch: () => {
          vi.setSystemTime(Date.now() + 61_000);
          return 'incomplete';
        },
      });
      agents.push(harness.agent);

      const result = await harness.run();

      expect(harness.fetched).toHaveLength(peerBudget);
      expect(result.attemptedOrdinals).toEqual(Array.from(
        { length: peerBudget },
        (_, ordinal) => ordinal,
      ));
      expect(result.continuationOrdinal).toBe(peerBudget);
    } finally {
      vi.useRealTimers();
    }
  });

  it('settles every UAL in a clean-absent microbatch into backoff', async () => {
    const holder = '12D3KooWCleanAbsentBatchHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/clean-absent-batch';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchCleanAbsentSettlement',
      localCgId,
      peers: [holder],
      targetCount: 3,
      onFetch: (_peerId, requested, recovered) => {
        if (requested.length === 1 && requested[0]!.ordinal === 0) {
          recovered.add(0);
          return 'found';
        }
        return 'clean-absent';
      },
    });
    agents.push(harness.agent);
    const before = harness.internals.vmReconcileRotationNow();

    const result = await harness.run();

    expect(harness.fetched).toEqual([
      { peerId: holder, uals: [harness.targets[0]!.ual] },
      { peerId: holder, uals: harness.targets.slice(1).map(({ ual }) => ual) },
    ]);
    expect(result.attemptedOrdinals).toEqual([0, 1, 2]);
    expect(result.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    for (const target of harness.targets.slice(1)) {
      expect(result.outcomes.get(target.ordinal)?.status).toBe('pending');
      const record = harness.internals.vmReconcileRotationPolicy.inspection.get(
        harness.internals.vmReconcileRotationPolicy.slotKey(target),
      );
      expect(record).toMatchObject({
        phase: 'backoff',
        backoffKind: 'clean-absence',
      });
      expect(record?.cleanAbsentPeerIds).toEqual(new Set([holder]));
      expect(record?.nextRetryAt).toBeGreaterThan(before);
    }
  });

  it('enriches unknown targets through the production host before batching', async () => {
    const holder = '12D3KooWBridgeAHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/host-bridge';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchHostBridge',
      localCgId,
      peers: [holder],
      targetCount: 8,
      useRegisteredChainFootprints: true,
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);
    expect(Object.hasOwn(harness.chainAdapter, 'getKnowledgeAssetUpdateContext')).toBe(false);
    for (const target of harness.targets) {
      const kaId = BigInt(target.kaId);
      harness.chainAdapter.__registerKC({
        kaId,
        contextGraphId: harness.contextGraphId,
        merkleRootHex: `0x${(kaId + 1n).toString(16).padStart(64, '0')}`,
        chunks: [],
        byteSize: 1_024n,
        merkleLeafCount: 8,
      });
    }

    // Count the production host's reads without replacing the adapter
    // implementations: liveness, policy, and sizing all come from the actual
    // in-memory ContextGraph/KA state seeded above.
    const liveness = vi.spyOn(harness.chainAdapter, 'isContextGraphActiveOnChain');
    const policy = vi.spyOn(harness.chainAdapter, 'getContextGraphAccessPolicy');
    const updateContext = vi.spyOn(harness.chainAdapter, 'getKnowledgeAssetUpdateContext');
    const unknownTargets = harness.targets;

    await harness.internals.recoverVmReconcileBatch(
      localCgId,
      1n,
      unknownTargets,
      100,
      () => true,
    );

    // Count and subject, not arity: the one-read live authority is now handed
    // the caller's BOUNDED signal (caller abort + deadline), which the mock
    // forwards to its own point reads, so these carry a second argument.
    expect(liveness).toHaveBeenCalledTimes(1);
    expect(liveness.mock.calls[0]?.[0]).toBe(1n);
    expect(policy).toHaveBeenCalledTimes(1);
    expect(policy.mock.calls[0]?.[0]).toBe(1n);
    // The single-KA probe is already admitted before sizing. Only the
    // compatible non-prefix population (ordinals 1..7) spends bounded reads.
    expect(updateContext).toHaveBeenCalledTimes(7);
    expect(updateContext.mock.calls.map(([kaId]) => kaId)).toEqual(
      unknownTargets.slice(1).map(({ kaId }) => BigInt(kaId)),
    );
    expect(harness.fetched).toEqual([
      { peerId: holder, uals: [unknownTargets[0]!.ual] },
      { peerId: holder, uals: unknownTargets.slice(1).map(({ ual }) => ual) },
    ]);
    expect(harness.fetched[1]!.uals.length).toBeGreaterThan(1);
  });

  it('lets an unrelated older asset through after a failed round without reasking for the missing one', async () => {
    const localCgId = '0x0000000000000000000000000000000000000001/disjoint-cooldown';
    const harness = await createRecoveryHarness({
      name: 'DisjointCooldown', localCgId, peers: ['12D3KooWBridgeCooldownHolder'], targetCount: 3,
      onFetch: (_peer, requested, recovered) => {
        if (requested.some(t => t.ordinal !== 1)) return 'incomplete';
        recovered.add(1);
        return 'found';
      },
    });
    agents.push(harness.agent);
    const attempt = (...ids: number[]) => harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, ids.map(id => harness.targets[id]!), 100, () => true,
    );
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const interval = DKGAgentBase.VM_RECONCILE_SWEEP_INTERVAL_MS;
    try {
      await attempt(0);
      const prior = harness.internals.readVmReconcileActiveFetchCooldown(localCgId)?.owner;
      clock.mockReturnValue(start + Math.floor(interval / 2));
      harness.internals.vmReconcileRotationPolicy.clear();
      const successful = attempt(0, 1);
      const active = harness.internals.readVmReconcileActiveFetchCooldown(localCgId)?.owner;
      expect(active).toBeDefined();
      expect(active).not.toBe(prior);
      await successful;
      harness.internals.vmReconcileRotationPolicy.clear();
      await attempt(0);
      await attempt(2);
      harness.internals.vmReconcileRotationPolicy.clear();
      await attempt(0, 2);
      expect(harness.fetched.flatMap(({ uals }) => uals)).toEqual(harness.targets.map(t => t.ual));
      clock.mockReturnValue(start + interval + 1);
      await attempt(0, 2);
      expect(harness.fetched.flatMap(({ uals }) => uals)).toEqual([0, 1, 2, 0].map(i => harness.targets[i]!.ual));
    } finally { clock.mockRestore(); }
  });

  it('owns a scoped retry across pruning of the previous deadline', async () => {
    const localCgId = '0x0000000000000000000000000000000000000001/pruned';
    const harness = await createRecoveryHarness({
      name: 'Pruned', localCgId, peers: ['12D3KooWBridgeCooldownHolder'], targetCount: 2,
      onFetch: () => 'incomplete',
    });
    agents.push(harness.agent);
    const attempt = (id: number) => harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, [harness.targets[id]!], 100, () => true,
    );
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const interval = DKGAgentBase.VM_RECONCILE_SWEEP_INTERVAL_MS;
    try {
      await attempt(0);
      const prior = harness.internals.readVmReconcileActiveFetchCooldown(localCgId)?.owner;
      clock.mockReturnValue(start + interval - 1);
      const pending = attempt(1);
      const current = harness.internals.readVmReconcileActiveFetchCooldown(localCgId)?.owner;
      expect(current).toBeDefined();
      expect(current).not.toBe(prior);
      clock.mockReturnValue(start + interval + 1);
      harness.internals.pruneVmReconcileState(Date.now());
      expect(harness.internals.readVmReconcileActiveFetchCooldown(localCgId)?.owner).toBe(current);
      await Promise.all([pending, attempt(1)]);
      harness.internals.vmReconcileRotationPolicy.clear();
      await attempt(1);
      expect(harness.fetched.flatMap(({ uals }) => uals)).toEqual(harness.targets.map(t => t.ual));
    } finally { clock.mockRestore(); }
  });

  it('retries only the first failed slice between two expiry times', async () => {
    const localCgId = '0x0000000000000000000000000000000000000001/staggered';
    const harness = await createRecoveryHarness({
      name: 'Staggered', localCgId, peers: ['12D3KooWBridgeCooldownHolder'], targetCount: 2,
      onFetch: () => 'incomplete',
    });
    agents.push(harness.agent);
    const attempt = (...ids: number[]) => harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, ids.map(id => harness.targets[id]!), 100, () => true,
    );
    const start = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(start);
    const interval = DKGAgentBase.VM_RECONCILE_SWEEP_INTERVAL_MS;
    try {
      await attempt(0);
      clock.mockReturnValue(start + Math.floor(interval / 2));
      await attempt(1);
      // Isolate the slice gate from longer, independent provider backoff.
      harness.internals.vmReconcileRotationPolicy.clear();
      clock.mockReturnValue(start + interval + 1);
      const mixed = await attempt(0, 1);
      expect(mixed.heldBackOrdinal).toBe(1);
      expect(harness.fetched.flatMap(({ uals }) => uals)).toEqual([0, 1, 0].map(i => harness.targets[i]!.ual));
    } finally { clock.mockRestore(); }
  });

  it('does not perform optional footprint RPCs while exact recovery is cooling down', async () => {
    const holder = '12D3KooWBridgeCooldownHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/host-bridge-cooldown';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchHostBridgeCooldown',
      localCgId,
      peers: [holder],
      targetCount: 3,
      onFetch: () => 'incomplete',
    });
    agents.push(harness.agent);
    const unknownTargets = harness.targets;
    harness.internals.installVmReconcileActiveFetchCooldown(localCgId, Date.now());
    const liveness = vi.spyOn(harness.chainAdapter, 'isContextGraphActiveOnChain');
    const policy = vi.spyOn(harness.chainAdapter, 'getContextGraphAccessPolicy');
    const updateContext = vi.spyOn(harness.chainAdapter, 'getKnowledgeAssetUpdateContext');

    const result = await harness.internals.recoverVmReconcileBatch(
      localCgId,
      1n,
      unknownTargets,
      100,
      () => true,
    );

    expect(result).toMatchObject({
      attemptedOrdinals: [],
      continuationOrdinal: 0,
      cooldownOnly: true,
    });
    expect(liveness).not.toHaveBeenCalled();
    expect(policy).not.toHaveBeenCalled();
    expect(updateContext).not.toHaveBeenCalled();
    expect(harness.fetched).toEqual([]);
  });

  it('requests ten 100-triple KAs as one probe followed by one nine-asset batch', async () => {
    const holder = '12D3KooWExactCountSmallHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-count-small';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchExactCountSmall',
      localCgId,
      peers: [holder],
      targetCount: 10,
      footprintForOrdinal: () => ({ byteSize: 8_192n, merkleLeafCount: 100n }),
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);

    const result = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, harness.targets, 100, () => true,
    );

    expect(harness.fetched.map(({ uals }) => uals.length)).toEqual([1, 9]);
    expect(result.attemptedOrdinals).toEqual(harness.targets.map(({ ordinal }) => ordinal));
  });

  it('requests one 500-triple probe and one eight-asset batch, then yields', async () => {
    const holder = '12D3KooWExactCountMediumHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/exact-count-medium';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchExactCountMedium',
      localCgId,
      peers: [holder],
      targetCount: 10,
      footprintForOrdinal: () => ({ byteSize: 32_768n, merkleLeafCount: 500n }),
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);

    const result = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, harness.targets, 100, () => true,
    );

    expect(harness.fetched.map(({ uals }) => uals.length)).toEqual([1, 8]);
    expect(result.attemptedOrdinals).toEqual(
      harness.targets.slice(0, 9).map(({ ordinal }) => ordinal),
    );
    expect(result.continuationOrdinal).toBe(9);
  });

  it('commits found members but rotates unresolved members without false absence', async () => {
    const holder = '12D3KooWPartialAHolder';
    const fallback = '12D3KooWPartialZFallback';
    const localCgId = '0x0000000000000000000000000000000000000001/partial';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchPartialCoverage',
      localCgId,
      peers: [holder, fallback],
      targetCount: 6,
      onFetch: (peerId, requested, recovered) => {
        if (peerId === holder) {
          for (const target of requested) {
            if (target.ordinal <= 2) recovered.add(target.ordinal);
          }
          // Aggregate transfer success is intentionally insufficient evidence
          // that every requested UAL was present.
          return 'found';
        }
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);

    const first = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, harness.targets, 100, () => true,
    );

    expect(harness.fetched).toEqual([
      { peerId: holder, uals: [harness.targets[0]!.ual] },
      { peerId: holder, uals: harness.targets.slice(1).map(({ ual }) => ual) },
    ]);
    expect(first.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect(first.outcomes.get(1)).toEqual({ status: 'reconciled', blockNumber: 100 });
    expect(first.outcomes.get(2)).toEqual({ status: 'reconciled', blockNumber: 100 });
    for (const ordinal of [3, 4, 5]) {
      expect(first.outcomes.get(ordinal)).toMatchObject({ status: 'pending' });
    }

    // A later bounded sweep supplies only the still-pending set. Rotation
    // evidence retained by #2183 selects the next provider; recovered members
    // are neither re-requested nor falsely credited as absent.
    const unresolved = [3, 4, 5].map((ordinal) => {
      const outcome = first.outcomes.get(ordinal);
      if (outcome?.status !== 'pending' || !outcome.recovery) {
        throw new Error(`expected pending recovery target for ordinal ${ordinal}`);
      }
      return outcome.recovery as RecoveryTarget;
    });
    const second = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, unresolved, 100, () => true,
    );

    expect(harness.fetched.slice(2)).toEqual([
      { peerId: fallback, uals: [unresolved[0]!.ual] },
      { peerId: fallback, uals: unresolved.slice(1).map(({ ual }) => ual) },
    ]);
    expect(second.attemptedOrdinals).toEqual(unresolved.map(({ ordinal }) => ordinal));
    expect([...second.outcomes.values()]).toEqual(
      unresolved.map(() => ({ status: 'reconciled', blockNumber: 100 })),
    );
  });

  it('revokes a proven-holder hint after an incomplete microbatch response', async () => {
    const holder = '12D3KooWIncompleteAHolder';
    const fallback = '12D3KooWIncompleteZFallback';
    const localCgId = '0x0000000000000000000000000000000000000001/incomplete';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchIncompleteRevocation',
      localCgId,
      peers: [holder, fallback],
      targetCount: 5,
      onFetch: (peerId, requested, recovered) => {
        if (peerId === holder && requested.length === 1 && requested[0]!.ordinal === 0) {
          recovered.add(0);
          return 'found';
        }
        if (peerId === holder) return 'incomplete';
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);

    const first = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, harness.targets, 100, () => true,
    );

    expect(harness.fetched).toEqual([
      { peerId: holder, uals: [harness.targets[0]!.ual] },
      { peerId: holder, uals: harness.targets.slice(1).map(({ ual }) => ual) },
    ]);
    expect(first.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    for (const ordinal of [1, 2, 3, 4]) {
      expect(first.outcomes.get(ordinal)).toMatchObject({ status: 'pending' });
    }

    const unresolved = [1, 2, 3, 4].map((ordinal) => {
      const outcome = first.outcomes.get(ordinal);
      if (outcome?.status !== 'pending' || !outcome.recovery) {
        throw new Error(`expected pending recovery target for ordinal ${ordinal}`);
      }
      return outcome.recovery as RecoveryTarget;
    });
    const second = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, unresolved, 100, () => true,
    );

    // The old successful probe must not leave a stale holder preference after
    // the multi-UAL request becomes incomplete. The next sweep starts with the
    // unresolved set at the fallback and can establish a new local hint there.
    expect(harness.fetched.slice(2)).toEqual([
      { peerId: fallback, uals: [unresolved[0]!.ual] },
      { peerId: fallback, uals: unresolved.slice(1).map(({ ual }) => ual) },
    ]);
    expect(second.attemptedOrdinals).toEqual(unresolved.map(({ ordinal }) => ordinal));
    expect([...second.outcomes.values()]).toEqual(
      unresolved.map(() => ({ status: 'reconciled', blockNumber: 100 })),
    );
  });

  it('revokes a proven-holder hint when the reuse transport throws', async () => {
    const holder = '12D3KooWThrowingAHolder';
    const fallback = '12D3KooWThrowingZFallback';
    const localCgId = '0x0000000000000000000000000000000000000001/throwing-reuse';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchThrownReuseRevocation',
      localCgId,
      peers: [holder, fallback],
      targetCount: 5,
      onFetch: (peerId, requested, recovered) => {
        if (peerId === holder && requested.length === 1 && requested[0]!.ordinal === 0) {
          recovered.add(0);
          return 'found';
        }
        if (peerId === holder) throw new Error('stream reset');
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);

    const first = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, harness.targets, 100, () => true,
    );

    expect(harness.fetched).toEqual([
      { peerId: holder, uals: [harness.targets[0]!.ual] },
      { peerId: holder, uals: harness.targets.slice(1).map(({ ual }) => ual) },
    ]);
    expect(first.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
    const unresolved = harness.targets.slice(1).map((target) => {
      const outcome = first.outcomes.get(target.ordinal);
      if (outcome?.status !== 'pending' || !outcome.recovery) {
        throw new Error(`expected pending recovery target for ordinal ${target.ordinal}`);
      }
      return outcome.recovery as RecoveryTarget;
    });

    const second = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, unresolved, 100, () => true,
    );

    expect(harness.fetched.slice(2)).toEqual([
      { peerId: fallback, uals: [unresolved[0]!.ual] },
      { peerId: fallback, uals: unresolved.slice(1).map(({ ual }) => ual) },
    ]);
    expect(second.attemptedOrdinals).toEqual(unresolved.map(({ ordinal }) => ordinal));
    expect([...second.outcomes.values()]).toEqual(
      unresolved.map(() => ({ status: 'reconciled', blockNumber: 100 })),
    );
  });

  it('stops after lifecycle abort without installing outcomes or starting another batch', async () => {
    const controller = new AbortController();
    const localCgId = '0x0000000000000000000000000000000000000001/abort';
    let reconcileCalls = 0;
    const harness = await createRecoveryHarness({
      name: 'MicrobatchAbort',
      localCgId,
      peers: ['12D3KooWMicrobatchAbortHolder'],
      targetCount: 5,
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) recovered.add(target.ordinal);
        controller.abort();
        return 'found';
      },
    });
    agents.push(harness.agent);
    harness.internals.reconcileChainOrdinal = async () => {
      reconcileCalls += 1;
      return { status: 'reconciled', blockNumber: 100 };
    };

    const result = await harness.internals.recoverVmReconcileBatch(
      localCgId,
      1n,
      harness.targets,
      100,
      () => true,
      controller.signal,
    );

    expect(harness.fetched).toEqual([
      { peerId: '12D3KooWMicrobatchAbortHolder', uals: [harness.targets[0]!.ual] },
    ]);
    expect(reconcileCalls).toBe(0);
    expect(result.outcomes.size).toBe(0);
    expect(result.attemptedOrdinals).toEqual([]);
    expect(result.hasImmediateRecoveryWork).toBe(false);
  });

  it('re-verifies a fetched batch side by side and gives each target its own result', async () => {
    const holder = '12D3KooWPostFetchBatchHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/post-fetch-batch';
    // The holder serves the probe and, of the seven that follow, only the odd ordinals.
    const served = new Set([0, 1, 3, 5, 7]);
    const harness = await createRecoveryHarness({
      name: 'MicrobatchPostFetch',
      localCgId,
      peers: [holder],
      targetCount: 8,
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) if (served.has(target.ordinal)) recovered.add(target.ordinal);
        return requested.every((target) => served.has(target.ordinal)) ? 'found' : 'incomplete';
      },
    });
    agents.push(harness.agent);
    // The re-verification is where each target's chain reads are issued. The
    // lower the ordinal, the longer it takes, so a batch finishes in an order
    // that is not its target order.
    const reverify = harness.internals.reconcileChainOrdinal;
    const finished: number[] = [];
    let active = 0;
    let maxActive = 0;
    harness.internals.reconcileChainOrdinal = async (cg, onChainCgId, ordinal, headBlock, options) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      try {
        await new Promise<void>((resolve) => { setTimeout(resolve, (8 - ordinal) * 3); });
        return await reverify(cg, onChainCgId, ordinal, headBlock, options);
      } finally {
        active -= 1;
        finished.push(ordinal);
      }
    };

    const result = await harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, harness.targets, 100, () => true,
    );

    expect(harness.fetched).toEqual([
      { peerId: holder, uals: [harness.targets[0]!.ual] },
      { peerId: holder, uals: harness.targets.slice(1).map(({ ual }) => ual) },
    ]);
    // Bounded like the scan, and the seven did not finish in target order.
    expect(maxActive).toBe(DKGAgentBase.VM_RECONCILE_ORDINAL_CONCURRENCY);
    expect(finished.slice(1)).not.toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect([...finished].sort((a, b) => a - b)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    for (const target of harness.targets) {
      const outcome = result.outcomes.get(target.ordinal);
      const record = harness.internals.vmReconcileRotationPolicy.inspection.get(
        harness.internals.vmReconcileRotationPolicy.slotKey(target),
      );
      if (served.has(target.ordinal)) {
        expect(outcome).toEqual({ status: 'reconciled', blockNumber: 100 });
        // A recovered target's rotation record is cleared.
        expect(record).toBeUndefined();
      } else {
        // A target the holder did not serve stays pending, as itself, and
        // keeps its rotation record with this holder marked as asked.
        expect(outcome).toMatchObject({
          status: 'pending',
          recovery: { ordinal: target.ordinal, ual: target.ual, kaId: target.kaId },
        });
        expect(record).toBeDefined();
        expect([...record!.attemptedPeerIds]).toEqual([holder]);
      }
    }
  });

  it('stops re-verifying after a target throws and waits for the targets in flight', async () => {
    const peerId = '12D3KooWPostFetchFailureHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/post-fetch-failure';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchPostFetchFailure',
      localCgId,
      peers: [peerId],
      targetCount: 7,
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);
    const reverify = harness.internals.reconcileChainOrdinal;
    const started: number[] = [];
    const finished: number[] = [];
    let releaseSiblings!: () => void;
    const siblingGate = new Promise<void>((resolve) => { releaseSiblings = resolve; });
    harness.internals.reconcileChainOrdinal = async (cg, onChainCgId, ordinal, headBlock, options) => {
      started.push(ordinal);
      if (ordinal === 0) throw new Error('re-verification of ordinal 0 failed');
      await siblingGate;
      finished.push(ordinal);
      return reverify(cg, onChainCgId, ordinal, headBlock, options);
    };

    let settled = false;
    const batch = harness.internals.executeVmRecoveryBatch({
      localCgId,
      onChainCgId: 1n,
      peerId,
      attempts: harness.targets.map((target) => ({
        entry: { target, record: undefined },
        installedRecord: undefined,
        candidatePeerIds: [peerId],
      })),
      unavailablePeerIds: [],
      headBlock: 100,
      isRecoveryCurrent: () => true,
      ctx: createOperationContext('system'),
    }).finally(() => { settled = true; });
    batch.catch(() => undefined);

    await vi.waitFor(() => expect(started).toEqual([0, 1, 2, 3, 4]));
    await new Promise<void>((resolve) => { setImmediate(resolve); });
    // Ordinal 0 threw. The four beside it are still running, so the batch has
    // not settled, and the two that had not started never do.
    expect(settled).toBe(false);
    expect(finished).toEqual([]);

    releaseSiblings();
    await expect(batch).rejects.toThrow('re-verification of ordinal 0 failed');
    expect([...finished].sort((a, b) => a - b)).toEqual([1, 2, 3, 4]);
    expect(started).toEqual([0, 1, 2, 3, 4]);
  });

  it('reports a batch whose lifecycle ended during re-verification as stale', async () => {
    const peerId = '12D3KooWPostFetchStaleHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/post-fetch-stale';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchPostFetchStale',
      localCgId,
      peers: [peerId],
      targetCount: 2,
      onFetch: (_peerId, requested, recovered) => {
        for (const target of requested) recovered.add(target.ordinal);
        return 'found';
      },
    });
    agents.push(harness.agent);
    let current = true;
    const reverify = harness.internals.reconcileChainOrdinal;
    harness.internals.reconcileChainOrdinal = async (cg, onChainCgId, ordinal, headBlock, options) => {
      current = false;
      return reverify(cg, onChainCgId, ordinal, headBlock, options);
    };

    const result = await harness.internals.executeVmRecoveryBatch({
      localCgId,
      onChainCgId: 1n,
      peerId,
      attempts: harness.targets.map((target) => ({
        entry: { target, record: undefined },
        installedRecord: undefined,
        candidatePeerIds: [peerId],
      })),
      unavailablePeerIds: [],
      headBlock: 100,
      isRecoveryCurrent: () => current,
      ctx: createOperationContext('system'),
    });

    expect(result).toEqual({ kind: 'stale-after-attempt' });
  });

  it('retains no attempt evidence when stale at executor entry', async () => {
    const peerId = '12D3KooWStaleExecutorHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/stale-entry';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchStaleEntry',
      localCgId,
      peers: [peerId],
      targetCount: 1,
      onFetch: () => {
        throw new Error('stale executor must not fetch');
      },
    });
    agents.push(harness.agent);
    const target = harness.targets[0]!;
    const replication = vi.spyOn(
      harness.agent as unknown as { emitReplication(event: unknown): void },
      'emitReplication',
    );

    const result = await harness.internals.executeVmRecoveryBatch({
      localCgId,
      onChainCgId: 1n,
      peerId,
      attempts: [{
        entry: { target, record: undefined },
        installedRecord: undefined,
        candidatePeerIds: [peerId],
      }],
      unavailablePeerIds: [],
      headBlock: 100,
      isRecoveryCurrent: () => false,
      ctx: createOperationContext('system'),
    });

    expect(result).toEqual({ kind: 'not-started-stale' });
    expect(harness.fetched).toEqual([]);
    expect(harness.internals.vmReconcileRotationPolicy.inspection.size).toBe(0);
    expect(replication).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps the replacement cooldown after stale cleanup (prior pause: %s)', async priorPause => {
    const peerId = '12D3KooWReplacementCooldownHolder';
    const localCgId = '0x0000000000000000000000000000000000000001/replacement-cooldown';
    const harness = await createRecoveryHarness({
      name: 'MicrobatchReplacementCooldown',
      localCgId,
      peers: [peerId],
      targetCount: 3,
      onFetch: () => 'incomplete',
    });
    agents.push(harness.agent);
    const attempt = (ordinal: number, current = () => true) => harness.internals.recoverVmReconcileBatch(
      localCgId, 1n, [harness.targets[ordinal]!], 100, current,
    );
    if (priorPause) {
      await attempt(0);
      expect(harness.fetched.flatMap(({ uals }) => uals)).toEqual([harness.targets[0]!.ual]);
      harness.internals.vmReconcileRotationPolicy.clear();
    }
    const previousOwner = harness.internals.readVmReconcileActiveFetchCooldown(localCgId)?.owner;
    expect(previousOwner !== undefined).toBe(priorPause);
    let enteredProtocolWait!: () => void;
    const protocolWaitEntered = new Promise<void>((resolve) => {
      enteredProtocolWait = resolve;
    });
    let releaseProtocolWait!: () => void;
    const protocolWaitRelease = new Promise<void>((resolve) => {
      releaseProtocolWait = resolve;
    });
    harness.internals.waitForSyncProtocol = async () => {
      enteredProtocolWait();
      await protocolWaitRelease;
      return true;
    };
    let firstLifecycleCurrent = true;

    const staleAttempt = attempt(1, () => firstLifecycleCurrent);
    await protocolWaitEntered;
    const staleOwner = harness.internals.readVmReconcileActiveFetchCooldown(localCgId)?.owner;
    expect(staleOwner).toBeDefined();
    expect(staleOwner).not.toBe(previousOwner);

    firstLifecycleCurrent = false;
    harness.internals.clearVmReconcileActiveFetchCooldown(localCgId);
    expect(harness.internals.shouldRunVmReconcileActiveFetch(localCgId)).toBe(true);
    const replacementCooldown = harness.internals.readVmReconcileActiveFetchCooldown(localCgId);
    const replacementOwner = replacementCooldown?.owner;
    const replacementTimestamp = replacementCooldown?.startedAt;
    expect(replacementOwner).toBeDefined();
    expect(replacementOwner).not.toBe(staleOwner);

    releaseProtocolWait();
    const result = await staleAttempt;

    expect(result.attemptedOrdinals).toEqual([]);
    // Restoring the first lifecycle's scoped pause would incorrectly admit ordinal 2.
    await expect(attempt(2)).resolves.toMatchObject({
      attemptedOrdinals: [], continuationOrdinal: 2, cooldownOnly: true,
    });
    expect(harness.fetched).toHaveLength(priorPause ? 1 : 0);
    expect(harness.internals.readVmReconcileActiveFetchCooldown(localCgId))
      .toEqual({ owner: replacementOwner, startedAt: replacementTimestamp });
  });
});
