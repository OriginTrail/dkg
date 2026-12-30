import { describe, expect, it, vi } from 'vitest';
import { VmRecoveryRotationPolicy, type VmRecoveryRotationTarget } from '../src/vm-recovery-rotation-policy.js';
import { createVmRecoveryHostHarness } from './_helpers/vm-recovery-host.js';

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

  it('keeps the other peers asked but no proof across capped-roster replacement and rejoin', async () => {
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
    expect([...replaced.attemptedPeerIds]).toEqual([peerA, peerC]);
    expect([...replaced.cleanAbsentPeerIds]).toEqual([]);
    expect(policy.uncreditedOrder(replaced)).toEqual([peerD]);
    policy.settle(
      target, peerD, 'clean-absent', [peerA, peerC, peerD], replaced,
    );
    // The answers of peers from two rosters are no proof that nobody has it.
    expect(replaced).toMatchObject({ phase: 'backoff', backoffKind: 'incomplete-cycle' });
    expect([...replaced.cleanAbsentPeerIds]).toEqual([peerD]);

    clock.now += 1;
    const rejoined = policy.prepare(
      target, [peerA, peerB, peerC],
    ).record;
    expect(rejoined).toBe(initial);
    expect(rejoined).toMatchObject({ phase: 'collecting', nextRetryAt: 0 });
    expect([...rejoined.attemptedPeerIds]).toEqual([peerA, peerC]);
    expect([...rejoined.cleanAbsentPeerIds]).toEqual([]);
    // The one that is back may be the only holder: it is asked at once.
    expect(policy.uncreditedOrder(rejoined)).toEqual([peerB]);
  });

  it('never completes a proof by roster shrink, and lets a running pause go on', async () => {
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
    expect([...shrunkPartial.record.attemptedPeerIds]).toEqual([peerA]);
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
    expect(shrunkBackoff.suppressed).toBe(true);
    expect(shrunkBackoff.record).toMatchObject({ phase: 'backoff', failures: 1 });
    expect([...shrunkBackoff.record.cleanAbsentPeerIds]).toEqual([]);
    // It ends when a peer joins, and at its time in any case. Then all of them are asked.
    expect(policy.prepare(backoffTarget, [peerA, peerB])).toMatchObject({ suppressed: false, record: { phase: 'collecting' } });
    expect(policy.uncreditedOrder(backoff)).toEqual([peerB]);
    policy.settle(backoffTarget, peerB, 'clean-absent', [peerA, peerB], backoff);
    expect(policy.prepare(backoffTarget, [peerA]).suppressed).toBe(true);
    clock.now = backoff.nextRetryAt;
    expect(policy.prepare(backoffTarget, [peerA]).suppressed).toBe(false);
    expect(policy.uncreditedOrder(backoff)).toEqual([peerA]);
  });

  it('asks all the other peers for a new asset again when one leaves', () => {
    const clock = { now: 100 };
    const policy = fixture(clock);
    const target = vmRecoveryTarget('rotation-new-asset', 0, '89');
    policy.newAssets.noteEvent(target.kaId);
    const record = policy.prepare(target, ['peer-a', 'peer-b', 'peer-c']).record!;
    policy.settle(target, 'peer-a', 'clean-absent', ['peer-a', 'peer-b', 'peer-c'], record);
    policy.prepare(target, ['peer-a', 'peer-b']);
    expect(policy.uncreditedOrder(record)).toEqual(['peer-a', 'peer-b']);
    // Ten minutes after the event it is like any other.
    clock.now += 600_000;
    const later = policy.prepare(target, ['peer-a', 'peer-b']).record ?? policy.prepare(target, ['peer-a', 'peer-b']).record!;
    policy.settle(target, 'peer-a', 'clean-absent', ['peer-a', 'peer-b'], later);
    policy.prepare(target, ['peer-a']);
    expect([...later.attemptedPeerIds]).toEqual(['peer-a']);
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

type Answer = 'found' | 'clean-absent' | 'incomplete';
const MINUTE = 60_000;

/** One sweep as the host runs it: each target asks its next peer, and an exhausted one settles without a peer. */
function sweep(policy: VmRecoveryRotationPolicy, targets: readonly VmRecoveryRotationTarget[], peers: readonly string[],
  answer: (peer: string, target: VmRecoveryRotationTarget) => Answer, confirmed = false): string[] {
  const asked: string[] = [];
  const admission = policy.beginBatch(targets, peers);
  if (admission.firstEligibleOrdinal === undefined) return asked;
  for (const { target, record } of admission.finish(peers, confirmed)) {
    if (!record) continue;
    const peer = policy.uncreditedOrder(record)[0];
    if (peer !== undefined) {
      asked.push(peer);
      policy.recordAttempt(target, peer, record);
      if (answer(peer, target) === 'found') { policy.forget(target); continue; }
    }
    policy.settle(target, peer, peer === undefined ? 'incomplete' : answer(peer, target), peers, record);
  }
  return asked;
}

describe('VM recovery rotation while the curator roster is unconfirmed', () => {
  it('asks the only known holder again after the normal pause when it was asked too early', () => {
    const clock = { now: 0 };
    const policy = fixture(clock);
    const target = vmRecoveryTarget('early', 0);
    const askedAt: number[] = [];
    // The holder has the asset ten seconds after the first question.
    for (; clock.now <= 10 * MINUTE && askedAt.length < 2; clock.now += 1_000) {
      if (sweep(policy, [target], ['core'], () => (clock.now >= 10_000 ? 'found' : 'clean-absent')).length) askedAt.push(clock.now);
    }
    expect(askedAt).toHaveLength(2);
    expect(askedAt[0]).toBe(0);
    expect(askedAt[1]).toBeGreaterThanOrEqual(48_000);
    expect(askedAt[1]).toBeLessThanOrEqual(73_000);
    expect(policy.current(target), 'nothing is left to ask for').toBeUndefined();
  });

  it.each(['clean-absent', 'incomplete'] as const)('waits longer after each round of "%s", up to the maximum', (answer) => {
    const clock = { now: 0 };
    const policy = fixture(clock);
    const target = vmRecoveryTarget('never', 0);
    const askedAt: number[] = [];
    for (; clock.now < 180 * MINUTE; clock.now += 1_000) {
      if (sweep(policy, [target], ['core'], () => answer).length) askedAt.push(clock.now);
    }
    const pauses = askedAt.slice(1).map((at, index) => at - askedAt[index]!);
    for (const [index, pause] of pauses.entries()) {
      const nominal = Math.min(20 * MINUTE, MINUTE * 3 ** index);
      expect(pause, `pause ${index + 1}`).toBeGreaterThanOrEqual(nominal * 0.8);
      expect(pause, `pause ${index + 1}`).toBeLessThanOrEqual(Math.min(20 * MINUTE, nominal * 1.2) + 1_000);
    }
    const inHour = (hour: number) => askedAt.filter((at) => Math.floor(at / (60 * MINUTE)) === hour).length;
    expect(inHour(0)).toBeLessThanOrEqual(7);
    expect(inHour(1)).toBeLessThanOrEqual(4);
    expect(inHour(2)).toBeLessThanOrEqual(4);
  });

  it('keeps the longest pause while the slots are full, and lets every asset have its turn', () => {
    const clock = { now: 0 };
    const policy = fixture(clock, 3);
    const targets = [0, 1, 2, 3, 4, 5].map((ordinal) => vmRecoveryTarget('full', ordinal));
    const askedFor = new Set<number>();
    let questions = 0;
    for (; clock.now < 60 * MINUTE; clock.now += MINUTE) {
      questions += sweep(policy, targets, ['core'], (_peer, target) => { askedFor.add(target.ordinal); return 'clean-absent'; }).length;
    }
    // Three slots, each free again every ten minutes; the first two filled before the cache was full.
    expect(questions).toBeLessThanOrEqual(3 * 6 + 2);
    expect([...askedFor].sort()).toEqual([0, 1, 2, 3, 4, 5]);
  });

  /** One question per missing peer and second, as passes that follow each other at once ask them. */
  function peersOf(policy: VmRecoveryRotationPolicy, clock: { now: number }, target: VmRecoveryRotationTarget, answer: Answer) {
    const asked: Array<{ at: number; peer: string }> = [];
    return { asked, runUntil: (untilMs: number, peers: (at: number) => readonly string[]) => {
      for (; clock.now < untilMs; clock.now += 1_000) {
        for (const peer of sweep(policy, [target], peers(clock.now), () => answer)) asked.push({ at: clock.now, peer });
      }
    } };
  }

  it('asks every known peer once, in turn, before it pauses, and a new peer at once', () => {
    const clock = { now: 0 };
    const policy = fixture(clock);
    const target = vmRecoveryTarget('several', 0);
    const absent = () => 'clean-absent' as const;
    const next = (peers: string[]) => { clock.now += 1_000; return sweep(policy, [target], peers, absent); };
    expect([next(['a', 'b']), next(['a', 'b']), next(['a', 'b'])]).toEqual([['a'], ['b'], []]);
    expect(policy.takeUnconfirmedPause('several')).toMatchObject({ assets: 1, peers: 2, rounds: 1 });
    const pauseEnd = policy.current(target)!.nextRetryAt;
    expect([next(['a', 'b', 'c']), next(['a', 'b', 'c'])]).toEqual([['c'], []]);
    // Only the new peer was asked: that is no second round, and the others are asked again when they would have been.
    expect(policy.current(target)).toMatchObject({ phase: 'collecting', nextRetryAt: pauseEnd });
    expect(policy.takeUnconfirmedPause('several'), 'no new pause').toBeUndefined();
  });

  it.each(['clean-absent', 'incomplete'] as const)('asks the first peer again as soon when others join each minute ("%s")', (answer) => {
    const timesOfFirst = (joiners: number) => {
      const clock = { now: 0 };
      const run = peersOf(fixture(clock), clock, vmRecoveryTarget('joiners', 0), answer);
      run.runUntil(60 * MINUTE, (at) => ['a', 'b', 'c', 'd', 'e'].slice(0, 1 + Math.min(joiners, Math.floor(at / MINUTE))));
      return run.asked.filter(({ peer }) => peer === 'a').map(({ at }) => at);
    };
    const alone = timesOfFirst(0);
    const joined = timesOfFirst(4);
    expect(alone[1]).toBeLessThanOrEqual(73_000);
    expect(joined).toHaveLength(alone.length);
    // A pause begins when the last peer of the round was asked, one second for each peer later.
    for (const [index, at] of joined.entries()) expect(at - alone[index]!).toBeLessThanOrEqual(index * 5_000);
  });

  it('neither lengthens nor cuts short the pauses when peers leave', () => {
    const timesOfFirst = (leavers: number) => {
      const clock = { now: 0 };
      const run = peersOf(fixture(clock), clock, vmRecoveryTarget('leavers', 0), 'clean-absent');
      run.runUntil(30 * MINUTE, (at) => ['a', 'b', 'c', 'd', 'e'].slice(0, 5 - Math.min(leavers, Math.floor(at / 10_000))));
      return run.asked.filter(({ peer }) => peer === 'a').map(({ at }) => at);
    };
    const stay = timesOfFirst(0);
    const leave = timesOfFirst(4);
    expect(stay[1]).toBeLessThanOrEqual(78_000);
    expect(leave).toHaveLength(stay.length);
    // A pause begins when the last peer of the round was asked, and later rounds have only one.
    for (const [index, at] of leave.entries()) expect(Math.abs(at - stay[index]!)).toBeLessThanOrEqual(index * 5_000);
  });

  it.each([[5, 'incomplete'], [5, 'clean-absent'], [15, 'incomplete'], [15, 'clean-absent']] as const)(
    'does not start over when the only peer drops every %i minutes ("%s")', (period, answer) => {
      const clock = { now: 0 };
      const run = peersOf(fixture(clock), clock, vmRecoveryTarget('drops', 0), answer);
      run.runUntil(6 * 60 * MINUTE, (at) => (at % (period * MINUTE) >= (period - 1) * MINUTE ? [] : ['a']));
      // After the first hour only when the peer is back: the pause is longer than the time it stays.
      const later = run.asked.filter(({ at }) => at >= 60 * MINUTE);
      expect(later.length).toBeLessThanOrEqual(5 * 60 / period);
    },
  );

  it('gives a roster that becomes confirmed its own first pause', () => {
    const clock = { now: 0 };
    const policy = fixture(clock);
    const target = vmRecoveryTarget('confirmed-later', 0);
    for (; clock.now < 60 * MINUTE; clock.now += MINUTE) sweep(policy, [target], ['core'], () => 'clean-absent');
    expect(sweep(policy, [target], ['core'], () => 'clean-absent', true)).toEqual(['core']);
    const record = policy.current(target)!;
    expect(record).toMatchObject({ phase: 'backoff', failures: 1 });
    expect(record.nextRetryAt - clock.now).toBeLessThanOrEqual(72_000);
    expect(policy.takeUnconfirmedPause('confirmed-later')).toBeUndefined();
  });

  it('reports a pause once per graph with all assets that wait, and one that went missing meanwhile', () => {
    const clock = { now: 0 };
    const policy = fixture(clock);
    const [first, second, third, late] = [0, 1, 2, 3].map((ordinal) => vmRecoveryTarget('many', ordinal));
    const report = (graph: string, ...targets: VmRecoveryRotationTarget[]) => {
      sweep(policy, targets, ['core'], () => 'clean-absent');
      return policy.takeUnconfirmedPause(graph);
    };
    expect(report('many', first!, second!)).toMatchObject({ assets: 2, rounds: 1 });
    clock.now += 1_000;
    expect(report('many', first!, second!), 'the same pause').toBeUndefined();
    expect(report('many', third!), 'another asset of the graph in the same round').toBeUndefined();
    expect(report('other', vmRecoveryTarget('other', 0)), 'another graph').toMatchObject({ assets: 1, rounds: 1 });
    clock.now += 80_000;
    expect(report('many', first!, second!), 'the next round').toMatchObject({ assets: 2, rounds: 2 });
    clock.now += 1_000;
    expect(report('many', late!), 'an asset in its first round').toMatchObject({ assets: 3, rounds: 1 });
  });

  it('the host looks for the curator in every pass, asks the holder again after the pause and logs the wait', async () => {
    const localCgId = '0x0000000000000000000000000000000000000001/early-question';
    let holds = false;
    const h = await createVmRecoveryHostHarness({
      name: 'ExactVmEarlyQuestion', localCgId, peers: ['12D3KooWOnlyHolder'], targetCount: 1,
      targetForOrdinal: (ordinal) => vmRecoveryTarget(localCgId, ordinal),
      onFetch: (_peer, targets, recovered) => {
        if (!holds) return 'clean-absent';
        for (const target of targets) recovered.add(target.ordinal);
        return 'found';
      },
    });
    try {
      let lookups = 0;
      h.internals.resolveCuratorPeerIdsForCg = async () => {
        lookups += 1;
        return { peerIds: [], curatorIsLocal: false, legacyTripleResolved: false, lookupFailed: true };
      };
      let now = 1_000;
      h.internals.vmReconcileRotationNow = () => now;
      const info = vi.spyOn((h.agent as unknown as { log: { info: (...args: unknown[]) => void } }).log, 'info');
      const waits = () => info.mock.calls.map((call) => String(call[1])).filter((line) => line.includes(' waits: '));
      const pass = async () => { h.internals.clearVmReconcileActiveFetchCooldown(localCgId); return h.run(); };

      await pass();
      now += 30_000;
      await pass();
      expect(h.fetched).toHaveLength(1);
      expect(lookups).toBe(2);
      expect(waits(), 'one line for the two passes of a pause').toHaveLength(1);
      expect(waits()[0]).toMatch(/could not be resolved \(assets=1 peers=1 rounds=1 retryInMs=\d+ retryAt=\d{4}-\d\d-\d\dT/);

      now += 45_000;
      await pass();
      expect(h.fetched).toHaveLength(2);
      expect(waits(), 'another line for the next round').toHaveLength(2);
      expect(waits()[1]).toContain('rounds=2 ');

      holds = true;
      now += 220_000;
      const result = await pass();
      expect(h.fetched).toHaveLength(3);
      expect(result.outcomes.get(0)).toEqual({ status: 'reconciled', blockNumber: 100 });
      expect(waits()).toHaveLength(2);
    } finally {
      await h.agent.stop();
    }
  });

  it('the host keeps the pause for the peers already asked when another peer connects during a fetch', async () => {
    const localCgId = '0x0000000000000000000000000000000000000001/joins-during-fetch';
    const [first, second, third] = ['12D3KooWFirst', '12D3KooWSecond', '12D3KooWThird'] as const;
    const connected: string[] = [first];
    const h = await createVmRecoveryHostHarness({
      name: 'ExactVmJoinDuringFetch', localCgId, peers: [first], targetCount: 1,
      targetForOrdinal: (ordinal) => vmRecoveryTarget(localCgId, ordinal),
      onFetch: (peerId) => {
        if (peerId === second && !connected.includes(third)) connected.push(third);
        return 'clean-absent';
      },
    });
    try {
      h.internals.node.libp2p.getConnections = () =>
        connected.map((peerId) => ({ remotePeer: { toString: () => peerId } }));
      h.internals.resolveCuratorPeerIdsForCg = async () => (
        { peerIds: [], curatorIsLocal: false, legacyTripleResolved: false, lookupFailed: true });
      let now = 1_000;
      h.internals.vmReconcileRotationNow = () => now;
      const pass = async () => { h.internals.clearVmReconcileActiveFetchCooldown(localCgId); return h.run(); };
      const asked = () => h.fetched.map(({ peerId }) => peerId);
      const record = () => [...h.internals.vmReconcileRotationPolicy.inspection.values()][0]!;

      await pass();
      expect(asked()).toEqual([first]);
      const pauseEndsAt = record().nextRetryAt;
      expect(pauseEndsAt).toBeGreaterThan(now + 40_000);

      connected.push(second);
      now += 10_000;
      await pass();
      expect(connected, 'the third peer connected while the second was asked').toEqual([first, second, third]);
      expect(asked()).toEqual([first, second]);
      expect(record().curatorRosterConfirmed).toBe(false);
      expect(record().nextRetryAt).toBe(pauseEndsAt);

      for (let sweeps = 0; sweeps < 3; sweeps += 1) {
        now += 10_000;
        await pass();
        expect(asked(), 'only the new peer is asked within the pause').toEqual([first, second, third]);
      }

      now = pauseEndsAt;
      await pass();
      expect(asked(), 'the next round begins when the pause ends').toHaveLength(4);
    } finally {
      await h.agent.stop();
    }
  });
});
