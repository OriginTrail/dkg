// SPDX-License-Identifier: Apache-2.0

/**
 * What the agent wires into its store of root writes into a private graph that
 * a peer declined for now (`swm/pending-root-shares.ts`): which peers of a
 * share are kept once its delivery tracking ends, or when their answer comes
 * after it ended, how a kept share is sent, and when nothing is kept. The store itself is in
 * `swm-pending-root-shares.test.ts`; the receiver's side is in
 * `rfc64-private-root-apply-pending.test.ts` and, in the publisher,
 * `workspace-handler-legacy-apply-pending.test.ts`.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { createCapturedWorkspaceGossipPayload } from '@origintrail-official/dkg-publisher';
import {
  GOSSIP_ENVELOPE_FRESHNESS_MS,
  GOSSIP_TYPE_WORKSPACE_PUBLISH,
  computeGossipSigningPayload,
  createOperationContext,
  decodeGossipEnvelope,
} from '@origintrail-official/dkg-core';
import { localGossipSigner } from '../src/external-author-signing.js';
import { peekPendingRootShares } from '../src/swm/pending-root-shares.js';
import {
  DELIVERED, PEER_A, PEER_B, PEER_C, QUEUED, REFUSED, RETRY_LATER, agentWith, type ShareAnswer,
} from './_helpers/swm-share-fanout-agent.js';

const PRIVATE_GRAPH = 'test-cg/private-root-declined-for-now';
/** The ack quorum's hard deadline: a share's delivery tracking ends then at the latest. */
const TRACKING_ENDS_MS = 5 * 60_000;

interface Wired {
  started: boolean;
  isPrivateContextGraph(contextGraphId: string): Promise<boolean>;
  messenger: {
    sendReliable: (peerId: string, protocolId: string) => Promise<unknown>;
    sendRequestOwned?: (peerId: string, protocolId: string, payload: Uint8Array, opts?: { messageId?: string }) => Promise<unknown>;
  };
  getOrCreateSwmAckQuorum(): { tick(nowMs?: number): void };
}

/** A running author of a private graph whose members' peers answer its shares as `answer` says. */
async function privateGraphAuthor(answer: (peerId: string) => ShareAnswer | Promise<ShareAnswer>) {
  const target = await agentWith({ subscribers: [], followers: [], graph: PRIVATE_GRAPH, answer });
  const wired = target.host as unknown as Wired;
  const isPrivate = vi.fn(async (_contextGraphId: string) => true);
  wired.isPrivateContextGraph = isPrivate;
  // A kept share is sent apart from the fan-out, by a send that never queues.
  const resent: Array<{ peerId: string; messageId: string }> = [];
  /** The envelopes those sends carried, in order. */
  const resentWires: Uint8Array[] = [];
  const send = wired.messenger.sendReliable;
  wired.messenger.sendRequestOwned = async (peerId, protocolId, payload, opts) => {
    resent.push({ peerId, messageId: opts?.messageId ?? '' });
    resentWires.push(payload);
    return send(peerId, protocolId);
  };
  wired.started = true;
  let shares = 0;
  /**
   * Start a write into the graph's root (or `subGraphName`) for the members on
   * `peers`, by a roster that names every member's peer unless `complete` is
   * false (the write then goes by gossip as well); resolves with its operation
   * id while its sends may still wait for answers.
   */
  const start = async (peers: string[], subGraphName: string | null = null, complete = true): Promise<string> => {
    shares += 1;
    const shareOperationId = `root-write-${shares}`;
    await target.agent.publishWorkspaceGossip(
      PRIVATE_GRAPH,
      createCapturedWorkspaceGossipPayload(
        new Uint8Array([4, 5, 6, shares]),
        { source: 'agent-roster', members: peers, complete },
        { kind: 'known', subGraphName },
      ),
      createOperationContext('share'),
      null,
      shareOperationId,
    );
    return shareOperationId;
  };
  /** A write, as {@link start} makes it; resolves with its operation id once its sends are answered. */
  const write = async (peers: string[], subGraphName: string | null = null): Promise<string> => {
    const shareOperationId = await start(peers, subGraphName);
    await target.agent.awaitInFlightSubstrateFanOuts();
    return shareOperationId;
  };
  /** End every share's delivery tracking, as its hard deadline does, and let what that starts settle. */
  const endTracking = async (): Promise<void> => {
    isPrivate.mockClear();
    wired.getOrCreateSwmAckQuorum().tick(Date.now() + TRACKING_ENDS_MS);
    await new Promise((resolve) => { setImmediate(resolve); });
  };
  return { ...target, wired, isPrivate, resent, resentWires, start, write, endTracking };
}

/** An answer the test gives later. */
function laterAnswer(): { promise: Promise<ShareAnswer>; give(answer: ShareAnswer): void } {
  let give!: (answer: ShareAnswer) => void;
  const promise = new Promise<ShareAnswer>((resolve) => { give = resolve; });
  return { promise, give };
}

describe('a root write into a private graph that a member declined for now', () => {
  it('is kept for that member once its tracking ends, and reaches it after the member settles its authority', async () => {
    let settled = false;
    const { agent, wired, resent, write, endTracking } = await privateGraphAuthor(
      (peerId) => (peerId === PEER_A && !settled ? RETRY_LATER : DELIVERED),
    );
    try {
      const op = await write([PEER_A, PEER_B]);
      // PEER_B took the write; PEER_A cannot settle its authority over the graph yet.
      expect(agent.getSwmAckQuorumRecordSnapshotForTests(op)).toMatchObject({ acked: [PEER_B] });
      expect(peekPendingRootShares(agent)?.size ?? 0).toBe(0);

      await endTracking();
      await vi.waitFor(() => expect(peekPendingRootShares(agent)?.snapshot()).toMatchObject([
        { shareOperationId: op, contextGraphId: PRIVATE_GRAPH, peers: [PEER_A] },
      ]));
      const kept = peekPendingRootShares(agent)!;

      // Still unsettled: declined for now again, and kept.
      await kept.tick();
      expect(resent).toEqual([{ peerId: PEER_A, messageId: `swm-owed-${op}-${PEER_A}-1` }]);
      expect(kept.size).toBe(1);

      // Settled with the root scope on its member lane: the member takes the write.
      settled = true;
      const delivered = agent.getSwmSubstrateFanoutStats().delivered[PRIVATE_GRAPH] ?? 0;
      await kept.tick();
      expect(resent.map((sent) => sent.messageId)).toEqual([
        `swm-owed-${op}-${PEER_A}-1`,
        `swm-owed-${op}-${PEER_A}-2`,
      ]);
      expect(kept.size).toBe(0);
      await agent.awaitInFlightSubstrateFanOuts();
      expect(agent.getSwmSubstrateFanoutStats().delivered[PRIVATE_GRAPH]).toBe(delivered + 1);
    } finally {
      agent.stopOwedPublicSharesV1();
      wired.started = false;
    }
  });

  it('is kept for a member that declined it for now only when the tracking sent it again', async () => {
    // PEER_A cannot be reached at first and PEER_B not at all: the outbox holds
    // the write for both. PEER_C declines it for now. Sent again by the
    // tracking, the write reaches PEER_A, which declines it for now, and PEER_C
    // declines it for good.
    let sentAgain = false;
    const { agent, wired, write, endTracking } = await privateGraphAuthor((peerId) => {
      if (peerId === PEER_B) return QUEUED;
      if (peerId === PEER_A) return sentAgain ? RETRY_LATER : QUEUED;
      return sentAgain ? REFUSED : RETRY_LATER;
    });
    try {
      const op = await write([PEER_A, PEER_B, PEER_C]);
      expect(agent.getSwmAckQuorumRecordSnapshotForTests(op)).toMatchObject({ acked: [] });
      sentAgain = true;
      await agent.invokeSwmSubstrateTopUpForTests({
        shareOperationId: op,
        cgId: PRIVATE_GRAPH,
        payload: new Uint8Array([4, 5, 6, 1]),
        missingPeers: [PEER_A, PEER_B, PEER_C],
      });
      expect(agent.getSwmAckQuorumRecordSnapshotForTests(op)).toMatchObject({ expectedMembers: [PEER_A, PEER_B], acked: [] });
      await endTracking();
      await vi.waitFor(() => expect(peekPendingRootShares(agent)?.snapshot()).toMatchObject([
        { shareOperationId: op, contextGraphId: PRIVATE_GRAPH, peers: [PEER_A] },
      ]));
    } finally {
      agent.stopOwedPublicSharesV1();
      wired.started = false;
    }
  });

  it('is kept for a member whose answer to the first send comes after the tracking completed', async () => {
    // A roster that does not name every member's peer: the write goes by gossip
    // as well, and its tracking completes once nine members in ten took it.
    // The tenth declines it for now only after that.
    const roster = [PEER_A, PEER_B, ...Array.from({ length: 8 }, (_, index) => `${PEER_C.slice(0, -1)}${index + 1}`)];
    const tenth = roster[9]!;
    const late = laterAnswer();
    let askedTenth = 0;
    const { agent, wired, resent, start } = await privateGraphAuthor((peerId) => {
      if (peerId !== tenth) return DELIVERED;
      askedTenth += 1;
      return askedTenth === 1 ? late.promise : DELIVERED;
    });
    try {
      const op = await start(roster, null, false);
      await vi.waitFor(() => expect(agent.getSwmAckQuorumRecordSnapshotForTests(op)).toBeUndefined());
      expect(askedTenth).toBe(1);
      await new Promise((resolve) => { setImmediate(resolve); });
      expect(peekPendingRootShares(agent)?.size ?? 0).toBe(0);
      late.give(RETRY_LATER);
      await agent.awaitInFlightSubstrateFanOuts();
      await vi.waitFor(() => expect(peekPendingRootShares(agent)?.snapshot()).toMatchObject([
        { shareOperationId: op, contextGraphId: PRIVATE_GRAPH, peers: [tenth] },
      ]));
      const kept = peekPendingRootShares(agent)!;
      await kept.tick();
      expect(resent).toEqual([{ peerId: tenth, messageId: `swm-owed-${op}-${tenth}-1` }]);
      expect(kept.size).toBe(0);
    } finally {
      agent.stopOwedPublicSharesV1();
      wired.started = false;
    }
  });

  it('is kept for a member whose answer to a resend of the tracking comes after its hard deadline', async () => {
    // PEER_A cannot be reached at first. The tracking's resend reaches it, and
    // it declines the write for now, but its answer comes only after the
    // tracking ended.
    const late = laterAnswer();
    let asked = 0;
    const { agent, wired, resent, write, endTracking } = await privateGraphAuthor(() => {
      asked += 1;
      if (asked === 1) return QUEUED;
      return asked === 2 ? late.promise : DELIVERED;
    });
    try {
      const op = await write([PEER_A]);
      wired.getOrCreateSwmAckQuorum().tick(Date.now() + 30_000);
      await vi.waitFor(() => expect(asked).toBe(2));
      await endTracking();
      expect(agent.getSwmAckQuorumRecordSnapshotForTests(op)).toBeUndefined();
      expect(peekPendingRootShares(agent)?.size ?? 0).toBe(0);
      late.give(RETRY_LATER);
      await vi.waitFor(() => expect(peekPendingRootShares(agent)?.snapshot()).toMatchObject([
        { shareOperationId: op, contextGraphId: PRIVATE_GRAPH, peers: [PEER_A] },
      ]));
      const kept = peekPendingRootShares(agent)!;
      await kept.tick();
      expect(resent).toEqual([{ peerId: PEER_A, messageId: `swm-owed-${op}-${PEER_A}-1` }]);
      expect(kept.size).toBe(0);
    } finally {
      agent.stopOwedPublicSharesV1();
      wired.started = false;
    }
  });

  it('is not kept for a member that declined it for good, took it, or took it from a later send', async () => {
    let settled = false;
    const { agent, wired, isPrivate, write, endTracking } = await privateGraphAuthor((peerId) => {
      if (peerId === PEER_B) return REFUSED;
      return peerId === PEER_A && !settled ? RETRY_LATER : DELIVERED;
    });
    try {
      // PEER_B declined it for good; PEER_A took it from the tracking's own resend.
      const op = await write([PEER_A, PEER_B]);
      expect(agent.getSwmAckQuorumRecordSnapshotForTests(op)).toMatchObject({ expectedMembers: [PEER_A], acked: [] });
      settled = true;
      await agent.invokeSwmSubstrateTopUpForTests({
        shareOperationId: op,
        cgId: PRIVATE_GRAPH,
        payload: new Uint8Array([4, 5, 6, 1]),
        missingPeers: [PEER_A],
      });
      expect(agent.getSwmAckQuorumRecordSnapshotForTests(op)).toBeUndefined();
      await endTracking();
      expect(peekPendingRootShares(agent)?.size ?? 0).toBe(0);
      expect(isPrivate).not.toHaveBeenCalled();
    } finally {
      agent.stopOwedPublicSharesV1();
      wired.started = false;
    }
  });

  it('is kept only for a root write into a private graph on a running node', async () => {
    const { agent, wired, isPrivate, write, endTracking } = await privateGraphAuthor(() => RETRY_LATER);
    try {
      // A write into a named sub-graph is never kept here.
      await write([PEER_A], 'reports');
      await endTracking();
      expect(peekPendingRootShares(agent)?.size ?? 0).toBe(0);
      expect(isPrivate).not.toHaveBeenCalled();

      // A graph that is not private.
      isPrivate.mockResolvedValue(false);
      await write([PEER_A]);
      await endTracking();
      expect(isPrivate).toHaveBeenCalledWith(PRIVATE_GRAPH);
      expect(peekPendingRootShares(agent)?.size ?? 0).toBe(0);

      // A node that stops.
      isPrivate.mockResolvedValue(true);
      await write([PEER_A]);
      wired.started = false;
      await endTracking();
      expect(isPrivate).not.toHaveBeenCalled();
      expect(peekPendingRootShares(agent)?.size ?? 0).toBe(0);

      // A graph whose access policy cannot be read counts as private.
      wired.started = true;
      isPrivate.mockRejectedValue(new Error('store unavailable'));
      const op = await write([PEER_A]);
      await endTracking();
      await vi.waitFor(() => expect(peekPendingRootShares(agent)?.snapshot()).toMatchObject([{ shareOperationId: op }]));

      // Stopping drops what is kept, and keeps nothing until the node starts again.
      agent.stopOwedPublicSharesV1();
      expect(peekPendingRootShares(agent)?.closed).toBe(true);
      expect(peekPendingRootShares(agent)?.size).toBe(0);
      agent.reopenOwedPublicSharesV1();
      expect(peekPendingRootShares(agent)?.closed).toBe(false);
    } finally {
      agent.stopOwedPublicSharesV1();
      wired.started = false;
    }
  });

  it('is not kept when the node stops, or stops and starts again, while the graph\'s policy is read', async () => {
    const { agent, wired, isPrivate, write, endTracking } = await privateGraphAuthor(() => RETRY_LATER);
    try {
      for (const startsAgain of [false, true]) {
        agent.reopenOwedPublicSharesV1();
        await write([PEER_A]);
        let policyRead!: (isPrivate: boolean) => void;
        isPrivate.mockImplementationOnce(() => new Promise((resolve) => { policyRead = resolve; }));
        await endTracking();
        expect(isPrivate).toHaveBeenCalledTimes(1);
        agent.stopOwedPublicSharesV1();
        if (startsAgain) agent.reopenOwedPublicSharesV1();
        policyRead(true);
        await new Promise((resolve) => { setImmediate(resolve); });
        expect(peekPendingRootShares(agent)?.size ?? 0).toBe(0);
      }
    } finally {
      agent.stopOwedPublicSharesV1();
      wired.started = false;
    }
  });

  it('is signed again by its author once its envelope grows old: the envelope sent is fresh, carries the same payload and verifies as the author\'s', async () => {
    let settled = false;
    const { agent, wired, resentWires, endTracking } = await privateGraphAuthor(
      (peerId) => (peerId === PEER_A && !settled ? RETRY_LATER : DELIVERED),
    );
    const wallet = ethers.Wallet.createRandom();
    const signer = localGossipSigner(wallet.address, wallet.privateKey);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const sharedAt = Date.parse('2026-12-11T23:30:00.000Z');
      vi.setSystemTime(sharedAt);
      await agent.publishWorkspaceGossip(
        PRIVATE_GRAPH,
        createCapturedWorkspaceGossipPayload(
          new Uint8Array([7, 8, 9]),
          { source: 'agent-roster', members: [PEER_A], complete: true },
          { kind: 'known', subGraphName: null },
        ),
        createOperationContext('share'),
        signer,
        'signed-root-write',
      );
      await agent.awaitInFlightSubstrateFanOuts();
      await endTracking();
      await vi.waitFor(() => expect(peekPendingRootShares(agent)?.snapshot()).toMatchObject([
        { shareOperationId: 'signed-root-write', signedAt: sharedAt, peers: [PEER_A] },
      ]));
      const kept = peekPendingRootShares(agent)!;
      const shared = decodeGossipEnvelope(kept.snapshot()[0]!.wire);
      expect(shared.agentAddress).toBe(wallet.address);

      // PEER_A settles its authority after the envelope grew too old for receivers.
      settled = true;
      const sentAt = sharedAt + 6 * 60_000;
      vi.setSystemTime(sentAt);
      await kept.tick();
      expect(resentWires).toHaveLength(1);
      const envelope = decodeGossipEnvelope(resentWires[0]!);
      expect(Date.parse(envelope.timestamp)).toBe(sentAt);
      expect(sentAt - sharedAt).toBeGreaterThan(GOSSIP_ENVELOPE_FRESHNESS_MS);
      expect([...envelope.payload]).toEqual([...shared.payload]);
      expect(envelope.agentAddress).toBe(wallet.address);
      const signingPayload = computeGossipSigningPayload(GOSSIP_TYPE_WORKSPACE_PUBLISH, PRIVATE_GRAPH, envelope.timestamp, envelope.payload);
      expect(ethers.verifyMessage(signingPayload, ethers.hexlify(envelope.signature))).toBe(wallet.address);
      expect(kept.size).toBe(0);
    } finally {
      vi.useRealTimers();
      agent.stopOwedPublicSharesV1();
      wired.started = false;
    }
  });
});
