/** Focused acceptance lane for exact-VM provider affinity and settlement. */
import { describe, expect, it } from 'vitest';
import {
  VmRecoveryProviderPolicy,
  type VmRecoveryUalDisposition,
} from '../src/vm-recovery-provider-policy.js';

function dispositions(
  ...entries: Array<readonly [string, VmRecoveryUalDisposition]>
): ReadonlyMap<string, VmRecoveryUalDisposition> {
  return new Map(entries);
}

describe('VM recovery provider policy — adversarial transitions', () => {
  it('spends a carried holder once without bypassing the considered-peer cap', () => {
    const policy = new VmRecoveryProviderPolicy();
    policy.seedProvenHolder('holder');
    expect(policy.selectNextCandidate(['fresh', 'holder'], 1)).toBe('holder');
    const reuse = policy.beginAttempt('holder')!;
    expect(reuse.kind).toBe('proven-holder-reuse');
    policy.finishAttempt(reuse, 'found', dispositions(['ual-0', 'found']));
    policy.seedProvenHolder('holder');
    expect(policy.beginAttempt('holder')).toBeUndefined();
    expect(policy.selectNextCandidate(['fresh', 'holder'], 1)).toBeUndefined();
  });

  it('revokes provider affinity on partial or incomplete per-UAL outcomes', () => {
    const peerId = '12D3KooWPolicyHolder';
    const policy = new VmRecoveryProviderPolicy();
    expect(policy.selectNextCandidate([peerId], 3)).toBe(peerId);
    const probe = policy.beginAttempt(peerId)!;
    expect(probe.kind).toBe('probe');
    policy.finishAttempt(probe, 'found', dispositions(['ual-0', 'found']));
    expect(policy.selectNextCandidate([peerId], 3)).toBe(peerId);
    const reuse = policy.beginAttempt(peerId)!;
    expect(reuse.kind).toBe('proven-holder-reuse');

    policy.finishAttempt(reuse, 'found', dispositions(
      ['ual-1', 'found'],
      ['ual-2', 'incomplete'],
    ));

    expect(policy.selectNextCandidate([peerId], 3)).toBeUndefined();

    const nextSweep = new VmRecoveryProviderPolicy();
    expect(nextSweep.selectNextCandidate([peerId], 3)).toBe(peerId);
    expect(nextSweep.beginAttempt(peerId)?.kind).toBe('probe');
  });

  it('revokes provider affinity when the aggregate response is incomplete', () => {
    const peerId = '12D3KooWAggregateIncomplete';
    const policy = new VmRecoveryProviderPolicy();
    const probe = policy.beginAttempt(peerId)!;
    policy.finishAttempt(probe, 'found', dispositions(['ual-0', 'found']));
    const reuse = policy.beginAttempt(peerId)!;
    expect(reuse.kind).toBe('proven-holder-reuse');

    policy.finishAttempt(reuse, 'incomplete', dispositions(
      ['ual-1', 'found'],
      ['ual-2', 'found'],
    ));

    expect(policy.selectNextCandidate([peerId], 3)).toBeUndefined();
  });

  it('keeps the holder of a private graph while it delivers and spends it at the first miss', () => {
    const policy = new VmRecoveryProviderPolicy(() => true);
    for (let turn = 0; turn < 5; turn += 1) {
      expect(policy.selectNextCandidate(['holder', 'other'], 3)).toBe('holder');
      policy.finishAttempt(policy.beginAttempt('holder')!, 'found', dispositions([`ual-${turn}`, 'found']));
    }
    policy.finishAttempt(policy.beginAttempt('holder')!, 'clean-absent', dispositions(['ual-5', 'clean-absent']));
    expect(policy.beginAttempt('holder')).toBeUndefined();
    expect(policy.selectNextCandidate(['holder', 'other'], 3)).toBe('other');
  });

  it('goes back to one reuse when the graph turns out to be public during the pass', () => {
    let privateGraph = true;
    const policy = new VmRecoveryProviderPolicy(() => privateGraph);
    for (let turn = 0; turn < 3; turn += 1) {
      policy.finishAttempt(policy.beginAttempt('holder')!, 'found', dispositions([`ual-${turn}`, 'found']));
    }
    privateGraph = false;
    policy.finishAttempt(policy.beginAttempt('holder')!, 'found', dispositions(['ual-3', 'found']));
    expect(policy.selectNextCandidate(['holder', 'other'], 3)).toBe('other');
  });

  it('spends proven-holder affinity once and cannot re-arm it in the same slice', () => {
    const peerId = '12D3KooWOneReusePerSlice';
    const policy = new VmRecoveryProviderPolicy();
    const probe = policy.beginAttempt(peerId)!;
    policy.finishAttempt(probe, 'found', dispositions(['ual-0', 'found']));

    const reuse = policy.beginAttempt(peerId)!;
    expect(reuse.kind).toBe('proven-holder-reuse');
    expect(policy.beginAttempt(peerId)).toBeUndefined();

    policy.finishAttempt(reuse, 'found', dispositions(
      ['ual-1', 'found'],
      ['ual-2', 'found'],
    ));
    expect(policy.selectNextCandidate([peerId], 3)).toBeUndefined();
  });

  it('settles only the exact attempt token returned by beginAttempt', () => {
    const peerId = '12D3KooWAttemptToken';
    const policy = new VmRecoveryProviderPolicy();
    const attempt = policy.beginAttempt(peerId)!;

    expect(() => policy.finishAttempt(
      { ...attempt },
      'found',
      dispositions(['ual-0', 'found']),
    )).toThrow(/not active/);

    policy.finishAttempt(attempt, 'found', dispositions(['ual-0', 'found']));
    expect(policy.selectNextCandidate([peerId], 3)).toBe(peerId);
  });

  it('does not admit a second fresh peer after the considered-peer cap is spent', () => {
    const first = '12D3KooWFirstCappedPeer';
    const second = '12D3KooWSecondCappedPeer';
    const policy = new VmRecoveryProviderPolicy();

    expect(policy.selectNextCandidate([first, second], 1)).toBe(first);
    policy.markUnavailable(first);

    expect(policy.selectNextCandidate([first, second], 1)).toBeUndefined();
  });

  it('lets a released peer be attempted again in the same slice, as a probe', () => {
    const peerId = '12D3KooWReleasedHolder';
    const policy = new VmRecoveryProviderPolicy();
    const probe = policy.beginAttempt(peerId)!;
    policy.finishAttempt(probe, 'found', dispositions(['ual-0', 'found']));
    const reuse = policy.beginAttempt(peerId)!;
    expect(reuse.kind).toBe('proven-holder-reuse');

    policy.releaseAttempt(reuse);

    // Not spent, and not a proven holder either: it has to earn reuse again.
    expect(policy.selectNextCandidate([peerId], 3)).toBe(peerId);
    const again = policy.beginAttempt(peerId)!;
    expect(again.kind).toBe('probe');
    policy.finishAttempt(again, 'found', dispositions(['ual-1', 'found']));
    expect(policy.beginAttempt(peerId)?.kind).toBe('proven-holder-reuse');
  });

  it('releases only the exact attempt token returned by beginAttempt', () => {
    const peerId = '12D3KooWReleaseToken';
    const policy = new VmRecoveryProviderPolicy();
    const attempt = policy.beginAttempt(peerId)!;
    expect(() => policy.releaseAttempt({ ...attempt })).toThrow(/not active/);
    policy.releaseAttempt(attempt);
    // Released once: the token is no longer the active attempt.
    expect(() => policy.releaseAttempt(attempt)).toThrow(/not active/);
  });

  it('passes over a deferred peer and keeps it a place inside the considered-peer cap', () => {
    const waiting = '12D3KooWDeferredWaiting';
    const others = ['12D3KooWOtherA', '12D3KooWOtherB', '12D3KooWOtherC'];
    const policy = new VmRecoveryProviderPolicy();
    const deferred = new Set([waiting]);

    // First in the order, yet not selected while deferred. Two more peers fit beside it; the third does not.
    for (const peerId of others.slice(0, 2)) {
      expect(policy.selectNextCandidate([waiting, ...others], 3, deferred)).toBe(peerId);
      policy.markUnavailable(peerId);
    }
    expect(policy.selectNextCandidate([waiting, ...others], 3, deferred)).toBeUndefined();
    // No longer deferred: it is attemptable, in the place that was kept for it.
    expect(policy.selectNextCandidate([waiting, ...others], 3)).toBe(waiting);
    expect(policy.beginAttempt(waiting)?.kind).toBe('probe');
  });

  it.each(['kept a place while deferred', 'was released after an attempt'] as const)(
    'still selects a peer that %s when a candidate the cap excludes comes before it', (how) => {
      const waiting = '12D3KooWBehindTheCap';
      const [first, second, excluded] = ['12D3KooWOtherA', '12D3KooWOtherB', '12D3KooWOtherC'];
      const policy = new VmRecoveryProviderPolicy();
      if (how === 'kept a place while deferred') {
        expect(policy.selectNextCandidate([waiting, first], 3, new Set([waiting]))).toBe(first);
      } else {
        expect(policy.selectNextCandidate([waiting], 3)).toBe(waiting);
        policy.releaseAttempt(policy.beginAttempt(waiting)!);
        expect(policy.selectNextCandidate([first], 3)).toBe(first);
      }
      policy.markUnavailable(first);
      expect(policy.selectNextCandidate([second], 3)).toBe(second);
      policy.markUnavailable(second);

      // The three places are taken. `excluded` cannot be added, and it must not hide the peer behind it.
      expect(policy.selectNextCandidate([first, second, excluded, waiting], 3)).toBe(waiting);
      // The cap itself holds: without the waiting peer nothing is selectable.
      expect(policy.selectNextCandidate([first, second, excluded], 3)).toBeUndefined();
    });

  it('keeps a place only for a deferred peer that is among the candidates offered', () => {
    const policy = new VmRecoveryProviderPolicy();
    const others = ['12D3KooWOtherA', '12D3KooWOtherB', '12D3KooWOtherC'];
    // Deferred, but not a candidate of this selection: all three places stay free.
    for (const peerId of others) {
      expect(policy.selectNextCandidate(others, 3, new Set(['12D3KooWNotACandidate']))).toBe(peerId);
      policy.markUnavailable(peerId);
    }
  });

  it('does not let a deferred peer exceed the considered-peer cap', () => {
    const late = '12D3KooWLate';
    const policy = new VmRecoveryProviderPolicy();
    expect(policy.selectNextCandidate(['12D3KooWFirst'], 1)).toBe('12D3KooWFirst');
    policy.markUnavailable('12D3KooWFirst');
    // The cap was used up before the peer was deferred: no place is kept for it.
    expect(policy.selectNextCandidate([late], 1, new Set([late]))).toBeUndefined();
    expect(policy.selectNextCandidate([late], 1)).toBeUndefined();
  });

  it('reuses an already-considered proven holder without widening the peer cap', () => {
    const holder = '12D3KooWReusableCappedHolder';
    const fresh = '12D3KooWFreshOutsideCap';
    const policy = new VmRecoveryProviderPolicy();

    expect(policy.selectNextCandidate([holder, fresh], 1)).toBe(holder);
    const probe = policy.beginAttempt(holder)!;
    policy.finishAttempt(probe, 'found', dispositions(['ual-0', 'found']));

    expect(policy.selectNextCandidate([fresh, holder], 1)).toBe(holder);
    expect(policy.beginAttempt(holder)?.kind).toBe('proven-holder-reuse');
  });
});
