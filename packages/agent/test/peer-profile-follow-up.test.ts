import { afterEach, describe, expect, it, vi } from 'vitest';
import { setTimeout as wait } from 'node:timers/promises';

vi.mock('node:timers/promises', () => ({ setTimeout: vi.fn() }));
const followUps: PeerProfileFollowUp[] = [];
afterEach(() => {
  for (const followUp of followUps.splice(0)) followUp.close();
  vi.mocked(wait).mockReset();
});
import {
  PEER_PROFILE_FOLLOW_UP_DELAYS_MS,
  PeerProfileFollowUp,
  peerProfileFollowUpFor,
} from '../src/sync/peer-profile-follow-up.js';
import { PeerEventLifetime } from '../src/p2p/peer-event-lifetime.js';

const PEER = '12D3KooWPeerProfileFollowUpRemote';

/**
 * A follow-up whose abortable waits the test releases by hand. `profileAfterPulls` is how
 * many pulls the peer's profile needs to show up (Infinity: never).
 */
function harness({ profileAfterPulls = 1, connected = true, failPulls = 0 } = {}) {
  const timers: Array<{ run: () => void; delayMs: number; cleared: boolean }> = [];
  const pulls: string[] = [];
  const logs: string[] = [];
  const state = { connected, pullsDone: 0, failPulls };
  const followUp = new PeerProfileFollowUp({
    hasProfile: async () => state.pullsDone >= profileAfterPulls,
    isConnected: () => state.connected,
    pullAgents: async (peerId) => {
      pulls.push(peerId);
      if (state.failPulls > 0) {
        state.failPulls -= 1;
        throw new Error('stream reset');
      }
      state.pullsDone += 1;
    },
    logInfo: (message) => { logs.push(message); },
  });
  followUps.push(followUp);
  vi.mocked(wait).mockImplementation((delayMs, _value, options) => new Promise((resolve, reject) => {
    expect(options?.ref).toBe(false);
    const signal = options?.signal;
    const timer = { delayMs: delayMs!, cleared: false, run: () => {
      signal?.removeEventListener('abort', abort);
      resolve(undefined);
    } };
    const abort = () => {
      timer.cleared = true;
      reject(new Error('wait aborted'));
    };
    timers.push(timer);
    if (signal?.aborted) abort();
    else signal?.addEventListener('abort', abort, { once: true });
  }));
  const pending = () => timers.filter((timer) => !timer.cleared);
  /** Fire the newest pending timer and let its pull settle. */
  const fire = async () => {
    const timer = pending().at(-1);
    if (!timer) throw new Error('no pending timer');
    timer.cleared = true;
    timer.run();
    for (let turn = 0; turn < 10; turn += 1) await Promise.resolve();
  };
  return { followUp, timers, pending, fire, pulls, logs, state };
}

describe('peer profile follow-up', () => {
  it('does nothing when the pull already brought the peer\'s own profile', async () => {
    const h = harness({ profileAfterPulls: 0 });
    await h.followUp.observePull(PEER);
    expect(h.timers).toEqual([]);
    expect(h.pulls).toEqual([]);
  });

  it('pulls again after the first delay and stops once the profile is there', async () => {
    const h = harness({ profileAfterPulls: 1 });
    await h.followUp.observePull(PEER);
    expect(h.pending().map((timer) => timer.delayMs)).toEqual([PEER_PROFILE_FOLLOW_UP_DELAYS_MS[0]]);
    expect(h.pulls).toEqual([]);

    await h.fire();
    expect(h.pulls).toEqual([PEER]);
    expect(h.pending()).toEqual([]);
    expect(h.logs).toEqual([`Pulled the own profile of ${PEER.slice(-8)} with follow-up pull 1 of its agents graph`]);
    // The episode is over: the next pull without the profile may start another.
    await h.followUp.observePull(PEER);
    expect(h.pending()).toEqual([]);
  });

  it('gives up after one pull per delay when the profile never shows up', async () => {
    const h = harness({ profileAfterPulls: Infinity });
    await h.followUp.observePull(PEER);
    for (const delayMs of PEER_PROFILE_FOLLOW_UP_DELAYS_MS) {
      expect(h.pending().map((timer) => timer.delayMs)).toEqual([delayMs]);
      await h.fire();
    }
    expect(h.pulls).toHaveLength(PEER_PROFILE_FOLLOW_UP_DELAYS_MS.length);
    expect(h.pending()).toEqual([]);
    expect(h.logs.at(-1)).toBe(
      `Agents graph of ${PEER.slice(-8)} still lacks the peer's own profile after ${PEER_PROFILE_FOLLOW_UP_DELAYS_MS.length} follow-up pull(s)`,
    );
    // Later passes without the profile start no other episode for that peer; another peer still gets one.
    await h.followUp.observePull(PEER);
    expect(h.pending()).toEqual([]);
    await h.followUp.observePull('12D3KooWPeerProfileFollowUpOther');
    expect(h.pending()).toHaveLength(1);
  });

  it('counts a failed pull as an attempt and tries again', async () => {
    const h = harness({ profileAfterPulls: 1, failPulls: 1 });
    await h.followUp.observePull(PEER);
    await h.fire();
    expect(h.pulls).toEqual([PEER]);
    expect(h.pending().map((timer) => timer.delayMs)).toEqual([PEER_PROFILE_FOLLOW_UP_DELAYS_MS[1]]);
    await h.fire();
    expect(h.pulls).toEqual([PEER, PEER]);
    expect(h.pending()).toEqual([]);
  });

  it('ends the episode without a pull once the peer is gone', async () => {
    const h = harness({ profileAfterPulls: 1 });
    await h.followUp.observePull(PEER);
    h.state.connected = false;
    await h.fire();
    expect(h.pulls).toEqual([]);
    expect(h.pending()).toEqual([]);
  });

  it('runs one episode per peer at a time', async () => {
    const h = harness({ profileAfterPulls: 1 });
    await Promise.all([h.followUp.observePull(PEER), h.followUp.observePull(PEER)]);
    await h.followUp.observePull(PEER);
    expect(h.pending()).toHaveLength(1);
    await h.followUp.observePull('12D3KooWPeerProfileFollowUpOther');
    expect(h.pending()).toHaveLength(2);
  });

  it('cancels pending pulls on close and starts nothing afterwards', async () => {
    const h = harness({ profileAfterPulls: 1 });
    await h.followUp.observePull(PEER);
    const [timer] = h.pending();
    h.followUp.close();
    expect(timer.cleared).toBe(true);
    timer.run();
    await Promise.resolve();
    await h.followUp.observePull(PEER);
    expect(h.pulls).toEqual([]);
    expect(h.pending()).toEqual([]);
  });

  it('a store that cannot be read starts no episode', async () => {
    const pulls: string[] = [];
    const followUp = new PeerProfileFollowUp({
      hasProfile: async () => { throw new Error('store closed'); },
      isConnected: () => true,
      pullAgents: async (peerId) => { pulls.push(peerId); },
      logInfo: () => {},
    });
    await followUp.observePull(PEER);
    expect(pulls).toEqual([]);
    expect(wait).not.toHaveBeenCalled();
  });

  it('keeps one follow-up per peer sync session and closes it with the session', async () => {
    const h = harness({ profileAfterPulls: Infinity });
    const create = () => h.followUp;
    const session = new PeerEventLifetime();
    const followUp = peerProfileFollowUpFor(session, create);
    expect(peerProfileFollowUpFor(session, create)).toBe(followUp);
    await followUp.observePull(PEER);
    expect(h.pending()).toHaveLength(1);
    session.close();
    expect(h.pending()).toHaveLength(0);
    await followUp.observePull(PEER);
    expect(h.timers).toHaveLength(1);
    // A session closed before first use gets a follow-up that is closed already.
    const closed = new PeerEventLifetime();
    closed.close();
    const lateHarness = harness();
    const late = peerProfileFollowUpFor(closed, () => lateHarness.followUp);
    expect(late).not.toBe(followUp);
    await late.observePull(PEER);
    expect(lateHarness.timers).toHaveLength(0);
  });
});
