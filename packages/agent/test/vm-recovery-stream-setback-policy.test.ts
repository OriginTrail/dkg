import { describe, expect, it } from 'vitest';
import {
  VM_RECOVERY_STREAM_SETBACK_LIMITS as LIMITS,
  VmRecoveryStreamSetbackPolicy,
} from '../src/vm-recovery-stream-setback-policy.js';

const CG = '0x0000000000000000000000000000000000000001/setback-policy';
const CORE = '12D3KooWSetbackCore';
const T0 = 1_000_000;

describe('what a stream setback costs its peer in one graph\'s recovery', () => {
  it('keeps the turn for a peer that answered busy, whether or not it has served, and holds it off', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    expect(policy.heldOff(CG, CORE, T0)).toBe(false);
    expect(policy.recordSetback(CG, CORE, 'responder-busy', T0)).toEqual({ keepsTurn: true, holdOffMs: LIMITS.holdOffMs });
    expect(policy.heldOff(CG, CORE, T0)).toBe(true);
    expect(policy.heldOff(CG, CORE, T0 + LIMITS.holdOffMs - 1)).toBe(true);
    expect(policy.heldOff(CG, CORE, T0 + LIMITS.holdOffMs)).toBe(false);
  });

  it('holds off only the peer and the graph of the setback', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    policy.recordSetback(CG, CORE, 'responder-busy', T0);
    expect(policy.heldOff(CG, '12D3KooWOtherPeer', T0)).toBe(false);
    expect(policy.heldOff(`${CG}-other`, CORE, T0)).toBe(false);
  });

  it('keeps answering busy inside the streak window and rotates the peer once it is over', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    policy.recordSetback(CG, CORE, 'responder-busy', T0);
    const lastKept = T0 + LIMITS.streakWindowMs;
    expect(policy.recordSetback(CG, CORE, 'responder-busy', lastKept)).toEqual({ keepsTurn: true, holdOffMs: LIMITS.holdOffMs });
    // One millisecond later the streak is too old: no kept turn and no hold-off.
    expect(policy.recordSetback(CG, CORE, 'responder-busy', lastKept + 1)).toEqual({ keepsTurn: false, holdOffMs: 0 });
    expect(policy.heldOff(CG, CORE, lastKept + 1)).toBe(false);
    // It stays rotated however often it is asked, until it serves.
    expect(policy.recordSetback(CG, CORE, 'responder-busy', lastKept + 60_000).keepsTurn).toBe(false);
    policy.recordServed(CG, CORE, lastKept + 120_000);
    expect(policy.recordSetback(CG, CORE, 'responder-busy', lastKept + 180_000).keepsTurn).toBe(true);
  });

  it('gives a broken stream no kept turn while the peer has not served this graph', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    expect(policy.recordSetback(CG, CORE, 'stream-interrupted', T0)).toEqual({ keepsTurn: false, holdOffMs: 0 });
    expect(policy.heldOff(CG, CORE, T0)).toBe(false);
    // Service for another graph is not service for this one.
    policy.recordServed(`${CG}-other`, CORE, T0);
    expect(policy.recordSetback(CG, CORE, 'stream-interrupted', T0 + 1).keepsTurn).toBe(false);
  });

  it('keeps the turn for a broken stream of a peer that has served, a bounded number of times in a row', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    policy.recordServed(CG, CORE, T0);
    for (let broken = 1; broken <= LIMITS.maxInterruptedInStreak; broken += 1) {
      expect(policy.recordSetback(CG, CORE, 'stream-interrupted', T0 + broken)).toEqual({ keepsTurn: true, holdOffMs: LIMITS.holdOffMs });
    }
    const overLimitAt = T0 + LIMITS.maxInterruptedInStreak + 1;
    expect(policy.recordSetback(CG, CORE, 'stream-interrupted', overLimitAt)).toEqual({ keepsTurn: false, holdOffMs: 0 });
    // The rotation takes over at once: the earlier hold-off no longer applies.
    expect(policy.heldOff(CG, CORE, overLimitAt)).toBe(false);
    // A complete exchange starts a new streak.
    policy.recordServed(CG, CORE, overLimitAt + 1);
    expect(policy.recordSetback(CG, CORE, 'stream-interrupted', overLimitAt + 2).keepsTurn).toBe(true);
  });

  it('does not count busy answers against the broken-stream limit', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    policy.recordServed(CG, CORE, T0);
    for (let busy = 1; busy <= LIMITS.maxInterruptedInStreak + 3; busy += 1) {
      expect(policy.recordSetback(CG, CORE, 'responder-busy', T0 + busy).keepsTurn).toBe(true);
    }
    expect(policy.recordSetback(CG, CORE, 'stream-interrupted', T0 + 100).keepsTurn).toBe(true);
  });

  it('ends the hold-off and the streak when the peer serves', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    expect(policy.inSetbackStreak(CG, CORE, T0)).toBe(false);
    policy.recordSetback(CG, CORE, 'responder-busy', T0);
    expect(policy.inSetbackStreak(CG, CORE, T0)).toBe(true);
    // The streak outlasts the hold-off: it ends with a complete exchange, not with time.
    expect(policy.inSetbackStreak(CG, CORE, T0 + LIMITS.holdOffMs)).toBe(true);
    expect(policy.inSetbackStreak(`${CG}-other`, CORE, T0)).toBe(false);
    policy.recordServed(CG, CORE, T0 + 1);
    expect(policy.heldOff(CG, CORE, T0 + 1)).toBe(false);
    expect(policy.inSetbackStreak(CG, CORE, T0 + 1)).toBe(false);
  });

  it('no longer reports a streak nobody has touched for one streak window', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    policy.recordSetback(CG, CORE, 'responder-busy', T0);
    expect(policy.inSetbackStreak(CG, CORE, T0 + LIMITS.streakWindowMs)).toBe(true);
    expect(policy.inSetbackStreak(CG, CORE, T0 + LIMITS.streakWindowMs + 1)).toBe(false);
  });

  it('asks a busy peer again inside a fetch only when it is the last free stream peer', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    const peers = ['a', 'b', 'c', 'd'], stream = new Set(peers);
    const turn = (peerId: string, candidates: readonly string[] = [...peers, 'edge']) => policy.busyTurn(CG, peerId, candidates, stream, T0 + 1);
    // Nobody else to ask, or not a stream peer: as before.
    expect(turn('a', ['a', 'edge'])).toBeUndefined();
    expect(turn('edge')).toBeUndefined();
    for (const peerId of ['a', 'b', 'c']) {
      const { maxBusyRetries, holdOffMs } = turn(peerId)!;
      expect(maxBusyRetries).toBe(0);
      // A round is seven requests, each worth a fourth of the 17 s of pauses and the ten seconds that the BUSY took.
      expect(holdOffMs(10_000)).toBe(7 * (4_250 + 10_000));
      expect(holdOffMs(0)).toBe(7 * 4_250);
      expect(holdOffMs(60 * 60_000)).toBe(LIMITS.maxHoldOffMs);
      expect(policy.recordSetback(CG, peerId, 'responder-busy', T0, holdOffMs(10_000)))
        .toEqual({ keepsTurn: true, holdOffMs: 99_750 });
    }
    const last = turn('d')!;
    expect(last.maxBusyRetries).toBe(3);
    // Its four requests, once for each of the three others.
    expect(last.holdOffMs(17_000 + 4 * 10_000)).toBe(3 * 57_000);
    expect(policy.busyTurn(CG, 'd', ['d', 'a'], new Set(['d', 'a']), T0 + 1)!.holdOffMs(57_000)).toBe(5 * 14_250);
    expect(last.holdOffMs(1)).toBe(LIMITS.holdOffMs);
  });

  it('leaves a peer that takes turns alone also when it no longer keeps the turn, and shorter for its last candidate', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    policy.recordSetback(CG, CORE, 'responder-busy', T0, 100_000);
    // For an asset without another stream peer only the ordinary hold-off counts.
    expect(policy.heldOff(CG, CORE, T0 + LIMITS.holdOffMs - 1, true)).toBe(true);
    expect(policy.heldOff(CG, CORE, T0 + LIMITS.holdOffMs, true)).toBe(false);
    expect(policy.heldOff(CG, CORE, T0 + LIMITS.holdOffMs)).toBe(true);
    // A request for such an asset does not shorten the hold-off for the others.
    policy.recordSetback(CG, CORE, 'responder-busy', T0 + 20_000);
    expect(policy.heldOff(CG, CORE, T0 + 99_999)).toBe(true);
    expect(policy.heldOff(CG, CORE, T0 + 100_000)).toBe(false);

    for (const at of [T0 + LIMITS.streakWindowMs - 1, T0 + LIMITS.streakWindowMs + 1]) policy.recordSetback(CG, CORE, 'responder-busy', at);
    const late = T0 + LIMITS.streakWindowMs + 60_000;
    expect(policy.recordSetback(CG, CORE, 'responder-busy', late, 100_000)).toEqual({ keepsTurn: false, holdOffMs: 100_000 });
    expect(policy.heldOff(CG, CORE, late + 99_999)).toBe(true);
    expect(policy.heldOff(CG, CORE, late + 100_000)).toBe(false);
  });

  it('forgets service older than one streak window', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    policy.recordServed(CG, CORE, T0);
    const stale = T0 + LIMITS.streakWindowMs + 1;
    expect(policy.recordSetback(CG, CORE, 'stream-interrupted', stale).keepsTurn).toBe(false);
    // Up to the window the service still counts.
    const other = new VmRecoveryStreamSetbackPolicy();
    other.recordServed(CG, CORE, T0);
    expect(other.recordSetback(CG, CORE, 'stream-interrupted', T0 + LIMITS.streakWindowMs).keepsTurn).toBe(true);
  });

  it('forgets one graph or everything, restoring the ordinary rotation', () => {
    const policy = new VmRecoveryStreamSetbackPolicy();
    policy.recordServed(CG, CORE, T0);
    policy.recordSetback(CG, CORE, 'responder-busy', T0 + 1);
    policy.recordSetback(`${CG}-other`, CORE, 'responder-busy', T0 + 1);
    policy.forgetContextGraph(CG);
    expect(policy.heldOff(CG, CORE, T0 + 2)).toBe(false);
    expect(policy.recordSetback(CG, CORE, 'stream-interrupted', T0 + 2).keepsTurn).toBe(false);
    expect(policy.heldOff(`${CG}-other`, CORE, T0 + 2)).toBe(true);
    policy.clear();
    expect(policy.heldOff(`${CG}-other`, CORE, T0 + 2)).toBe(false);
  });

  it('keeps at most the configured number of peers, dropping the least recently touched', () => {
    const policy = new VmRecoveryStreamSetbackPolicy({ ...LIMITS, maxEntries: 2 });
    policy.recordSetback(CG, 'peer-1', 'responder-busy', T0);
    policy.recordSetback(CG, 'peer-2', 'responder-busy', T0);
    // Touching peer-1 again makes peer-2 the oldest.
    policy.recordSetback(CG, 'peer-1', 'responder-busy', T0 + 1);
    policy.recordSetback(CG, 'peer-3', 'responder-busy', T0 + 2);
    expect(policy.heldOff(CG, 'peer-1', T0 + 2)).toBe(true);
    expect(policy.heldOff(CG, 'peer-2', T0 + 2)).toBe(false);
    expect(policy.heldOff(CG, 'peer-3', T0 + 2)).toBe(true);
  });
});
