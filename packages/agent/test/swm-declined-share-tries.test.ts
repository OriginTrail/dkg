// SPDX-License-Identifier: Apache-2.0

/**
 * A share whose receiver answers "try again": the later tries have to reach it. Two real Messengers
 * with their records of sent and received messages, joined in memory; the tracking and the top-up of
 * the sender are the node's own.
 */
import {
  InMemoryMessageIdempotencyStore, InMemoryProtocolOutboxStore, PROTOCOL_SWM_UPDATE,
  type ProtocolRouter, type StreamHandler,
} from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';

import { SwmSubstrateMethods } from '../src/dkg-agent-swm-substrate.js';
import { DECLINED_SHARE_NEW_IDS_MS } from '../src/internal/declined-share-tries.js';
import { Messenger } from '../src/p2p/messenger.js';
import { createSwmAckQuorum } from '../src/swm/ack-quorum.js';
import { FANOUT_RESPONSE_RETRYABLE, executeSubstrateFanOut, type FanOutPeerRecord } from '../src/swm/substrate-fanout.js';
import {
  classifySwmFanoutPeerOutcome, createSwmFanoutPeerSelector, type SelectSwmFanoutPeersInput, type SwmFanoutPeerOutcome,
} from '../src/swm/swm-fanout-peer-selection.js';

const TAKEN = new Uint8Array();
const OP = 'share-1';
const WIRE = new Uint8Array([1, 2, 3]);
const TICK_MS = 5_000;

/**
 * A sender and its receivers, by name. `answer` is what a receiver's handler says to the share at
 * that second. The receivers of a private graph are its members, those of a public one its subscribers.
 */
function network(receivers: readonly string[], answer: (receiver: string, second: number) => Uint8Array, graph: 'private' | 'public' = 'private') {
  const startedAt = 1_700_000_000_000;
  let now = startedAt;
  const second = () => (now - startedAt) / 1_000;
  /** The seconds at which each receiver's handler saw the share. */
  const arrivals: Record<string, number[]> = Object.fromEntries(receivers.map((name) => [name, []]));
  /** What the wire does to a message; a throw after `deliver()` is a lost answer. */
  const wire = { send: async (_receiver: string, deliver: () => Promise<Uint8Array>) => deliver() };
  const messengerOf = (router: Partial<ProtocolRouter>) => new Messenger({
    router: router as ProtocolRouter,
    idempotencyStore: new InMemoryMessageIdempotencyStore({ clock: () => now }),
    outboxStore: new InMemoryProtocolOutboxStore({ backoffs: [3_600_000], maxAgeMs: 3_600_000 }),
    clock: () => now,
  });
  const inbound = new Map<string, StreamHandler>();
  for (const name of receivers) {
    messengerOf({ register: (_protocol, handler) => { inbound.set(name, handler); } })
      .register(PROTOCOL_SWM_UPDATE, async (payload) => {
        expect([...payload]).toEqual([...WIRE]);
        arrivals[name]!.push(second());
        return answer(name, second());
      });
  }
  const messenger = messengerOf({
    send: async (peerId, _protocol, data) => wire.send(peerId, async () => inbound.get(peerId)!(data, { toString: () => 'sender' } as never)),
  });
  const topUps: Promise<void>[] = [];
  const quorum = createSwmAckQuorum({
    now: () => now,
    substrateTopUp: (input) => {
      const topUp = SwmSubstrateMethods.prototype.swmSubstrateTopUp.call(sender as never, input);
      topUps.push(topUp);
      return topUp;
    },
  });
  /** By this a public graph chooses the receivers of its direct sends. */
  const choice = createSwmFanoutPeerSelector();
  const sender = {
    log: { info: vi.fn(), warn: vi.fn() }, isPeerDialable: async () => true, messenger, swmAckQuorum: quorum,
    selectSwmFanoutPeersForActiveShare: (input: SelectSwmFanoutPeersInput) => choice.select({ ...input, now }),
    recordSwmFanoutPeerRecord: (id: string, record: FanOutPeerRecord) => choice.record(id, record.peerId, classifySwmFanoutPeerOutcome(record), now),
    recordSwmFanoutPeerOutcome: (id: string, peerId: string, outcome: SwmFanoutPeerOutcome) => choice.record(id, peerId, outcome, now),
  };
  return {
    arrivals,
    quorum,
    wire,
    /** What the graph's record says of this receiver. */
    recorded: (receiver: string) => choice.get('graph', receiver, now),
    /** The first send of the share, as the node makes it. */
    async share() {
      quorum.track({ shareOperationId: OP, cgId: 'graph', expectedMembers: receivers, payload: WIRE, quorumThreshold: 1, enumerationSource: graph === 'public' ? 'topic-subscribers' : 'agent-roster' });
      const declined = quorum.declinedForNowNoter(OP)!;
      await executeSubstrateFanOut({
        contextGraphId: 'graph', protocolId: PROTOCOL_SWM_UPDATE, payload: WIRE, members: receivers, sendTimeoutMs: 15_000, substrate: messenger,
        bookkeeper: {
          recordOutcome: (_graph, { outcome, peerId }) => {
            if (outcome === 'delivered') quorum.onAck(OP, peerId);
            if (outcome === 'retryable') declined(peerId);
          },
        },
      });
    },
    /** Time goes on, with the node's tick every 5 s. */
    async pass(seconds: number) {
      for (let passed = 0; passed < seconds * 1_000; passed += TICK_MS) {
        now += TICK_MS;
        quorum.tick();
        await Promise.all(topUps.splice(0));
      }
    },
  };
}

describe('a share that its receiver declines for now', () => {
  it('reaches the receiver again after each "try again", until it takes the share', async () => {
    let declines = 2;
    const { arrivals, quorum, share, pass } = network(['member'], () => (declines-- > 0 ? FANOUT_RESPONSE_RETRYABLE : TAKEN));
    await share();
    // The whole time for which the share is tracked: the number of arrivals counts, not their time.
    await pass(300);
    expect(arrivals.member).toHaveLength(3);
    expect(quorum.stats()).toMatchObject({ completed: 1, deadlineExpired: 0, pending: 0 });
  });

  it('is not handled twice when the answer to a try was lost: that try keeps its id', async () => {
    const { arrivals, quorum, share, pass, wire } = network(['member'], (_name, second) => (second === 0 ? FANOUT_RESPONSE_RETRYABLE : TAKEN));
    await share();
    let lost = 0;
    wire.send = async (_receiver, deliver) => {
      const answer = await deliver();
      if (lost++ < 2) throw new Error('The operation timed out');
      return answer;
    };
    await pass(300);
    // Declined, then taken with the answer lost twice: the next tries get the answer that the receiver has kept.
    expect(lost).toBeGreaterThan(2);
    expect(arrivals.member).toHaveLength(2);
    expect(quorum.stats()).toMatchObject({ completed: 1, pending: 0 });
  });

  it('is not sent under a new id when it is so old that receivers would soon refuse it for good', async () => {
    const { arrivals, quorum, share, pass } = network(['member'], () => FANOUT_RESPONSE_RETRYABLE);
    await share();
    await pass(295);
    expect(arrivals.member!.length).toBeGreaterThan(5);
    // After the last new id one more try under it: at most the watchdog's half minute and a tick later.
    expect(arrivals.member!.at(-1)).toBeLessThanOrEqual(DECLINED_SHARE_NEW_IDS_MS / 1_000 + 35);
    expect(quorum.stats()).toMatchObject({ completed: 0, pending: 1 });
  });

  it('is stored within seconds when the receiver applies a list for a few seconds', async () => {
    const { arrivals, quorum, share, pass } = network(['member'], (_name, second) => (second < 3 ? FANOUT_RESPONSE_RETRYABLE : TAKEN));
    await share();
    await pass(10);
    expect(arrivals.member).toEqual([0, 5]);
    expect(quorum.stats()).toMatchObject({ completed: 1, pending: 0 });
  });

  it('is tried twice sooner, then at the usual pace, while a list takes long', async () => {
    const { arrivals, quorum, share, pass } = network(['member'], (_name, second) => (second < 100 ? FANOUT_RESPONSE_RETRYABLE : TAKEN));
    await share();
    await pass(300);
    // Sooner after 5 and 15 s; the usual tries at 30, 60, 90 and 120 s are where they would be without them.
    expect(arrivals.member).toEqual([0, 5, 15, 30, 60, 90, 120]);
    expect(quorum.stats()).toMatchObject({ completed: 1, watchdogFired: 4, pending: 0 });
  });

  it('is sent sooner only to the receiver that declined it, and to nobody once all have it', async () => {
    const { arrivals, share, pass, wire } = network(['busy', 'silent', 'calm'], (name, second) => (name === 'busy' && second < 3 ? FANOUT_RESPONSE_RETRYABLE : TAKEN));
    const sends: string[] = [];
    wire.send = async (receiver, deliver) => {
      sends.push(receiver);
      if (receiver === 'silent') throw new Error('The operation timed out');
      return deliver();
    };
    await share();
    expect([...sends].sort()).toEqual(['busy', 'calm', 'silent']);
    sends.length = 0;
    await pass(25);
    expect(sends).toEqual(['busy']);
    expect(arrivals).toEqual({ busy: [0, 5], silent: [], calm: [0] });
  });

  it('leaves a subscriber of a public graph to the usual try when the sooner ones were declined or lost', async () => {
    const { arrivals, quorum, recorded, share, pass, wire } = network(['declines', 'lost'], (_name, second) => (second < 25 ? FANOUT_RESPONSE_RETRYABLE : TAKEN), 'public');
    await share();
    wire.send = async (receiver, deliver) => {
      if (receiver === 'lost') throw new Error('The operation timed out');
      return deliver();
    };
    await pass(25);
    expect(arrivals).toEqual({ declines: [0, 5, 15], lost: [0] });
    // Their record would keep them out of the graph's direct sends for two minutes.
    expect([recorded('declines'), recorded('lost')]).toEqual([undefined, undefined]);
    wire.send = async (_receiver, deliver) => deliver();
    await pass(5);
    expect(arrivals).toEqual({ declines: [0, 5, 15, 30], lost: [0, 30] });
    expect(quorum.stats()).toMatchObject({ completed: 1, pending: 0 });
  });

  it('records a usual try that a subscriber of a public graph declines, as before', async () => {
    const { arrivals, recorded, share, pass } = network(['subscriber'], () => FANOUT_RESPONSE_RETRYABLE, 'public');
    await share();
    await pass(30);
    expect(arrivals.subscriber).toEqual([0, 5, 15, 30]);
    expect(recorded('subscriber')).toBe('nonTerminal');
  });
});
