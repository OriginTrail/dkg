import { describe, expect, it } from 'vitest';
import { VmRecoveryRotationPolicy, type VmRecoveryRotationTarget } from '../src/vm-recovery-rotation-policy.js';

function fixture(clock: { now: number }, maxEntries = 1000, maxAdmissionCursors = 1000) {
  return new VmRecoveryRotationPolicy({ now: () => clock.now, closed: () => false,
    peerId: () => 'local-peer', maxEntries, maxAdmissionCursors, baseBackoffMs: 60_000, maxBackoffMs: 600_000 });
}
function vmRecoveryTarget(localCgId: string, ordinal: number, kaId = String(ordinal)): VmRecoveryRotationTarget {
  return { localCgId, onChainCgId: '1', ordinal, ual: 'did:dkg:base:84532/0x1/'+kaId,
    merkleRoot: 'root-'+kaId, kaId, reason: 'no-swm' };
}

describe('VM recovery rotation policy', () => {
  it('uses its injected clock for collection deadlines and backoff admission', () => {
    const clock = { now: 1_000 };
    const policy = fixture(clock);
    const target = vmRecoveryTarget('clock', 0);
    const record = policy.prepare(target, ['peer']).record!;
    expect(record.collectionDeadlineAt).toBe(601_000);
    clock.now = 2_000;
    policy.recordAttempt(target, 'peer', record);
    expect(record.collectionDeadlineAt).toBe(602_000);
    policy.settle(target, 'peer', 'clean-absent', ['peer'], record);
    expect(record.nextRetryAt).toBeGreaterThanOrEqual(50_000);
    expect(record.nextRetryAt).toBeLessThanOrEqual(74_000);
    const retryAt = record.nextRetryAt;
    clock.now = retryAt - 1;
    expect(policy.prepare(target, ['peer']).suppressed).toBe(true);
    clock.now = retryAt;
    expect(policy.prepare(target, ['peer']).suppressed).toBe(false);
  });

  it('remembers per graph who delivered last, before the curators, within its bound', () => {
    const policy = fixture({ now: 0 }, 1, 2);
    expect(policy.privateHolders('graph-a')).toEqual([]);
    expect(policy.privateHolders('graph-a', ['curator'])).toEqual(['curator']);
    policy.noteDelivered('graph-a', 'member', 0);
    expect(policy.privateHolders('graph-a', ['curator'])).toEqual(['member', 'curator']);
    policy.noteDelivered('graph-a', 'curator', 0);
    expect(policy.privateHolders('graph-a', ['other-curator', 'curator'])).toEqual(['curator', 'other-curator']);
    policy.noteDelivered('graph-b', 'member', 0);
    policy.noteDelivered('graph-c', 'member', 0);
    expect(policy.privateHolders('graph-a')).toEqual([]); // The bound of two dropped the oldest.
    policy.forgetGraph('graph-b');
    expect(policy.privateHolders('graph-b')).toEqual([]);
    policy.clear();
    expect(policy.privateHolders('graph-c')).toEqual([]);
  });

  it('gives the first place back to the curators in the first pass that starts two minutes later', () => {
    const clock = { now: 0 };
    const policy = fixture(clock);
    policy.noteDelivered('graph', 'member', 0);
    clock.now = 119_999;
    expect(policy.privateHolders('graph', ['curator'])).toEqual(['member', 'curator']);
    clock.now = 500_000; // The same pass delivers on, long after the two minutes.
    policy.noteDelivered('graph', 'member', 0);
    expect(policy.privateHolders('graph', ['curator'])).toEqual(['curator', 'member']);
    policy.noteDelivered('graph', 'member', 500_000); // A new pass asked the curator in vain: two more minutes.
    expect(policy.privateHolders('graph', ['curator'])).toEqual(['member', 'curator']);
  });

  it('hands only the target and original installed record to execution', () => {
    const policy = fixture({ now: 0 }, 1, 2);
    const target = vmRecoveryTarget('graph-a', 0);
    const admission = policy.beginBatch([target], ['peer']);
    expect(admission.firstEligibleOrdinal).toBe(0);
    const [entry] = admission.finish(['peer'], true);
    expect(Object.keys(entry!).sort()).toEqual(['record', 'target']);
    expect(entry!.target).toBe(target);
    expect(entry!.record).toBeDefined();
    expect(entry!.record).toBe(policy.current(target));
    expect(() => admission.finish(['peer'], true)).toThrow('already finished');
  });

  it('bounds admission cursors internally and preserves recency and overflow fairness', () => {
    const clock = { now: 0 };
    const policy = fixture(clock, 1, 2);
    const admit = (graph: string) => {
      clock.now += 600_001; // A previous graph's single rotation slot can now be donated.
      const targets = [0, 1, 2].map(ordinal => vmRecoveryTarget(graph, ordinal));
      const entries = policy.beginBatch(targets, ['peer']).finish(['peer'], true);
      expect(entries).toHaveLength(1);
      return entries[0]!.target.ordinal;
    };
    expect(admit('graph-a')).toBe(0);
    expect(admit('graph-b')).toBe(0);
    expect(admit('graph-a')).toBe(1); // Retain and refresh A's cursor.
    expect(admit('graph-c')).toBe(0); // The two-cursor bound evicts older B.
    expect(admit('graph-a')).toBe(2); // A still advances fairly through overflow.
    expect(admit('graph-b')).toBe(0); // Evicted B starts a fresh admission cycle.
  });

  it('does not exponentially amplify incomplete recovery as the peer roster grows', async () => {
    const clock = { now: 100 };
    const policy = fixture(clock);
    const target = vmRecoveryTarget('incomplete-roster-growth', 0, 'growth');
    const peerA = '12D3KooWIncompleteGrowthA';
    const peerB = '12D3KooWIncompleteGrowthB';
    const peerC = '12D3KooWIncompleteGrowthC';

    const initial = policy.prepare(
      target, [peerA],
    ).record;
    policy.settle(
      target, peerA, 'incomplete', [peerA], initial,
    );
    expect(initial).toMatchObject({
      phase: 'backoff', backoffKind: 'incomplete-cycle', failures: 1,
    });

    const grownOnce = policy.prepare(
      target, [peerA, peerB],
    ).record;
    expect(grownOnce).toBe(initial);
    expect(grownOnce).toMatchObject({ phase: 'collecting', failures: 0, nextRetryAt: 0 });
    expect([...grownOnce.attemptedPeerIds]).toEqual([peerA]);
    policy.settle(
      target, peerB, 'clean-absent', [peerA, peerB], grownOnce,
    );
    expect(grownOnce).toMatchObject({
      phase: 'backoff', backoffKind: 'incomplete-cycle', failures: 1,
    });

    const grownTwice = policy.prepare(
      target, [peerA, peerB, peerC],
    ).record;
    expect(grownTwice).toBe(initial);
    expect(grownTwice).toMatchObject({ phase: 'collecting', failures: 0, nextRetryAt: 0 });
    expect([...grownTwice.attemptedPeerIds]).toEqual([peerA, peerB]);
    policy.settle(
      target, peerC, 'clean-absent', [peerA, peerB, peerC], grownTwice,
    );
    expect(grownTwice).toMatchObject({
      phase: 'backoff', backoffKind: 'incomplete-cycle', failures: 1,
    });
  });

  it('clears the complete proof cycle across capped-roster replacement and rejoin', async () => {
    const clock = { now: 100 };
    const policy = fixture(clock);
    const target = vmRecoveryTarget('rotation-replacement', 0, '81');
    const peerA = '12D3KooWRotationReplacementA';
    const peerB = '12D3KooWRotationReplacementB';
    const peerC = '12D3KooWRotationReplacementC';
    const peerD = '12D3KooWRotationReplacementD';

    const initial = policy.prepare(
      target, [peerA, peerB, peerC],
    ).record;
    for (const peerId of [peerA, peerB, peerC]) {
      policy.settle(
        target, peerId, 'clean-absent', [peerA, peerB, peerC], initial,
      );
    }
    expect(initial).toMatchObject({ phase: 'backoff', failures: 1 });

    clock.now += 1;
    const replaced = policy.prepare(
      target, [peerA, peerC, peerD],
    ).record;
    expect(replaced).toBe(initial);
    expect(replaced).toMatchObject({ phase: 'collecting', failures: 1, nextRetryAt: 0 });
    expect([...replaced.attemptedPeerIds]).toEqual([]);
    expect([...replaced.cleanAbsentPeerIds]).toEqual([]);
    expect(policy.uncreditedOrder(replaced))
      .toEqual([peerA, peerC, peerD]);
    policy.settle(
      target, peerA, 'clean-absent', [peerA, peerC, peerD], replaced,
    );
    expect([...replaced.cleanAbsentPeerIds]).toEqual([peerA]);

    clock.now += 1;
    const rejoined = policy.prepare(
      target, [peerA, peerB, peerC],
    ).record;
    expect(rejoined).toBe(initial);
    expect(rejoined).toMatchObject({ phase: 'collecting', failures: 1, nextRetryAt: 0 });
    expect([...rejoined.attemptedPeerIds]).toEqual([]);
    expect([...rejoined.cleanAbsentPeerIds]).toEqual([]);
    expect(policy.uncreditedOrder(rejoined))
      .toEqual([peerA, peerB, peerC]);
  });

  it('clears partial and active-backoff evidence on roster shrink', async () => {
    const clock = { now: 100 };
    const policy = fixture(clock);
    const peerA = '12D3KooWRotationShrinkA';
    const peerB = '12D3KooWRotationShrinkB';

    const partialTarget = vmRecoveryTarget('rotation-shrink', 0, '87');
    const partial = policy.prepare(
      partialTarget, [peerA, peerB],
    ).record;
    policy.settle(
      partialTarget, peerA, 'incomplete', [peerA, peerB], partial,
    );
    expect([...partial.attemptedPeerIds]).toEqual([peerA]);

    const shrunkPartial = policy.prepare(
      partialTarget, [peerA],
    );
    expect(shrunkPartial.suppressed).toBe(false);
    expect(shrunkPartial.record).toMatchObject({ phase: 'collecting', failures: 0 });
    expect([...shrunkPartial.record.attemptedPeerIds]).toEqual([]);
    expect([...shrunkPartial.record.cleanAbsentPeerIds]).toEqual([]);
    // A response captured against the old roster is inert after shrink.
    policy.settle(
      partialTarget, peerB, 'clean-absent', [peerA, peerB], partial,
    );
    expect([...shrunkPartial.record.cleanAbsentPeerIds]).toEqual([]);

    const backoffTarget = vmRecoveryTarget('rotation-shrink', 1, '88');
    const backoff = policy.prepare(
      backoffTarget, [peerA, peerB],
    ).record;
    for (const peerId of [peerA, peerB]) {
      policy.settle(
        backoffTarget, peerId, 'clean-absent', [peerA, peerB], backoff,
      );
    }
    expect(backoff.phase).toBe('backoff');
    const shrunkBackoff = policy.prepare(
      backoffTarget, [peerA],
    );
    expect(shrunkBackoff.suppressed).toBe(false);
    expect(shrunkBackoff.record).toMatchObject({ phase: 'collecting', failures: 1 });
    expect([...shrunkBackoff.record.attemptedPeerIds]).toEqual([]);
    expect([...shrunkBackoff.record.cleanAbsentPeerIds]).toEqual([]);
  });

  it('does not let an unconfirmed curator roster suppress the next discovery attempt', async () => {
    const clock = { now: 100 };
    const policy = fixture(clock);
    const localCgId = '0x0000000000000000000000000000000000000001/unconfirmed-curator';
    const ordinaryPeer = '12D3KooWUnconfirmedOrdinary';
    const target = vmRecoveryTarget(localCgId, 0, 'unconfirmed');
    const first = policy.prepare(
      target, [ordinaryPeer], false,
    );
    policy.settle(
      target, ordinaryPeer, 'clean-absent', [ordinaryPeer], first.record,
    );
    expect(first.record).toMatchObject({
      phase: 'collecting',
      curatorRosterConfirmed: false,
    });

    const retry = policy.prepare(
      target, [ordinaryPeer], false,
    );
    expect(retry.suppressed).toBe(false);
    expect(retry.record).toBe(first.record);
    expect(retry.record).toMatchObject({
      phase: 'collecting',
      curatorRosterConfirmed: false,
    });

    policy.settle(
      target, ordinaryPeer, 'clean-absent', [ordinaryPeer], retry.record,
    );
    const confirmed = policy.prepare(
      target, [ordinaryPeer], true,
    );
    expect(confirmed.suppressed).toBe(false);
    expect(confirmed.record).toBe(retry.record);
    expect(confirmed.record.curatorRosterConfirmed).toBe(true);
    expect([...confirmed.record.attemptedPeerIds]).toEqual([]);
    policy.settle(
      target, ordinaryPeer, 'clean-absent', [ordinaryPeer], confirmed.record,
    );
    expect(policy.prepare(
      target, [ordinaryPeer], true,
    ).suppressed).toBe(true);
  });

  it('reprobes retained peers when curator proof arrives with roster growth', async () => {
    const clock = { now: 100 };
    const policy = fixture(clock);
    const localCgId = '0x0000000000000000000000000000000000000001/proof-growth';
    const ordinaryPeer = '12D3KooWProofGrowthOrdinary';
    const curatorPeer = '12D3KooWProofGrowthCurator';
    const target = vmRecoveryTarget(localCgId, 0, 'proof-growth');
    const unconfirmed = policy.prepare(
      target, [ordinaryPeer], false,
    );
    policy.settle(
      target, ordinaryPeer, 'clean-absent', [ordinaryPeer], unconfirmed.record,
    );
    expect([...unconfirmed.record.cleanAbsentPeerIds]).toEqual([ordinaryPeer]);

    const confirmed = policy.prepare(
      target, [ordinaryPeer, curatorPeer], true,
    );
    expect(confirmed.suppressed).toBe(false);
    expect(confirmed.record).toBe(unconfirmed.record);
    expect(confirmed.record.curatorRosterConfirmed).toBe(true);
    expect([...confirmed.record.candidatePeerIds]).toEqual([ordinaryPeer, curatorPeer]);
    expect([...confirmed.record.attemptedPeerIds]).toEqual([]);
    expect([...confirmed.record.cleanAbsentPeerIds]).toEqual([]);
  });
});
