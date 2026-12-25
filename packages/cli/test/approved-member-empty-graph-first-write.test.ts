// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import type { ServerResponse } from 'node:http';
import { contextGraphDataUri, contextGraphMetaUri, DKG_ONTOLOGY } from '@origintrail-official/dkg-core';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import type { DashboardDB } from '@origintrail-official/dkg-node-ui';
import { registerJoinMetadataEmptyVmSettlement, settlePrivateEmptyVmAtSubscribe } from '../src/context-graph-empty-vm-readiness.js';
import { PRIVATE_EMPTY_VM_HURRY_GAP_MS, privateEmptyVmRepeatTimers } from '../src/context-graph-empty-vm-repeat.js';
import { startContextGraphCatchupProgress } from '../src/daemon/context-graph-catchup-progress-sources.js';
import {
  endContextGraphWriteReadinessWaits,
  MAX_WAITING_WRITES,
  resumeContextGraphWriteReadinessWaits,
  writeReadinessWait,
} from '../src/daemon/context-graph-write-readiness.js';
import { resolveRequiredWriteContextGraphId } from '../src/daemon/http-utils.js';

// A member is approved into a registered private graph that holds nothing yet,
// and wants to write first. Everything below is the real thing except the
// finalized chain read, which has no chain here: the agent's metadata
// confirmation and readiness fences, the daemon's settlement and commit, and
// the write preflight every write route runs.
const proofLeaf = vi.hoisted(() => ({ attempt: vi.fn() }));
vi.mock('../../agent/dist/registered-private-empty-vm-attempt-v1.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../agent/dist/registered-private-empty-vm-attempt-v1.js')>(),
  attemptRegisteredPrivateEmptyVmV1: proofLeaf.attempt,
}));
import { DKGAgent, agentFromPrivateKey } from '@origintrail-official/dkg-agent';

const MEMBER_PEER_ID = '12D3KooWMemberOfEmptyPrivateGraph';

interface Answer { status?: number; code?: string; retryable?: boolean; error?: string }
const STILL_CATCHING_UP = {
  status: 503, code: 'CONTEXT_GRAPH_NOT_WRITABLE', retryable: true, error: expect.stringContaining('still catching it up'),
};

function captureResponse(): { res: ServerResponse; answer: Answer } {
  const answer: Answer = {};
  const res = {
    writeHead(status: number) { answer.status = status; return res; },
    end(body?: string) { if (body) Object.assign(answer, JSON.parse(body)); },
  } as unknown as ServerResponse;
  return { res, answer };
}

describe('first write of an approved member into an empty registered private graph', () => {
  const originalWait = { ...writeReadinessWait };
  const stops: Array<() => void> = [];
  beforeEach(() => { writeReadinessWait.pollMs = 5; });
  afterEach(() => {
    for (const stop of stops.splice(0)) stop();
    resumeContextGraphWriteReadinessWaits();
    Object.assign(writeReadinessWait, originalWait);
    proofLeaf.attempt.mockReset();
  });

  /** The member's node right after the curator's approval notice: subscribed, no metadata. */
  async function approvedMemberNode() {
    const chain = new MockChainAdapter();
    // Created, never started: no network is needed for what follows.
    const node = await DKGAgent.create({
      name: `EmptyPrivateFirstWrite-${Math.random().toString(36).slice(2)}`,
      chainAdapter: chain,
      rfc64CatalogActivation: { enabled: false },
    });
    const internals = node as unknown as {
      localAgents: Map<string, unknown>;
      defaultAgentAddress?: string;
      localApprovedAgentByCG: Map<string, string>;
      gossip: unknown;
      refreshMetaSyncedFlags(contextGraphIds: Iterable<string>): Promise<void>;
    };
    Object.defineProperty(node, 'peerId', { value: MEMBER_PEER_ID, configurable: true });
    internals.gossip = {
      subscribe() {}, unsubscribe() {}, onMessage() {}, async publish() {}, getSubscribers: () => [],
    };
    const member = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, 'member');
    internals.localAgents.set(member.agentAddress, member);
    internals.defaultAgentAddress = member.agentAddress;
    const curator = ethers.Wallet.createRandom().address;
    const contextGraphId = `${curator}/empty-private-first-write`;
    const { contextGraphId: onChainId } = await chain.createOnChainContextGraph({
      accessPolicy: 1,
      publishPolicy: 0,
      participantAgents: [curator, member.agentAddress],
      nameHash: ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)),
    });

    // What the join-approved handler leaves behind.
    node.subscribeToContextGraph(contextGraphId, { deferSharedMemoryGossipSubscribe: true });
    node.markContextGraphSubscriptionState(contextGraphId, { pendingMeta: true, metaSynced: false, synced: false });
    internals.localApprovedAgentByCG.set(contextGraphId, member.agentAddress.toLowerCase());

    // The daemon's side, wired as at start-up.
    let readiness: Record<string, unknown> | null = null;
    const dashboard = {
      getContextGraphReadinessProvenance: () => readiness,
      setContextGraphReadinessProvenance: (_id: string, next: Record<string, unknown>) => { readiness = next; },
    } as unknown as DashboardDB;
    const log = vi.fn();
    registerJoinMetadataEmptyVmSettlement({ agent: node, dashboard, log });
    stops.push(startContextGraphCatchupProgress(node));

    // The chain read would find the member in the roster and no Knowledge
    // Asset; the agent then fences that answer on the metadata it was read for.
    proofLeaf.attempt.mockImplementation(async (
      _agent: unknown, bindings: { readMetadataRevision(): string },
    ) => ({ proven: true as const, metadataRevision: bindings.readMetadataRevision(), onChainId }));

    /** The curator's metadata reaches the store. */
    const storeCuratorMetadata = async () => {
      const subject = contextGraphDataUri(contextGraphId);
      const graph = contextGraphMetaUri(contextGraphId);
      const delegation = `did:dkg:agent-delegation:${contextGraphId}:${member.agentAddress.toLowerCase()}`;
      await node.store.insert([
        { subject, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph },
        { subject, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph },
        { subject, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: `did:dkg:agent:${curator}`, graph },
        { subject, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: `did:dkg:agent:${curator}`, graph },
        { subject, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${curator}"`, graph },
        { subject, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${member.agentAddress}"`, graph },
        { subject, predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`, object: `"${onChainId.toString()}"`, graph },
        { subject: delegation, predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT, object: `"${member.agentAddress.toLowerCase()}"`, graph },
        { subject: delegation, predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, object: `"${Date.now() - 1_000}"`, graph },
        { subject: delegation, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, object: `"${MEMBER_PEER_ID}"`, graph },
      ]);
    };
    /** The post-approval sync stores the curator's metadata, then confirms it. */
    const receiveCuratorMetadata = async () => {
      await storeCuratorMetadata();
      await internals.refreshMetaSyncedFlags([contextGraphId]);
    };

    /** The preflight of a write route, for the token of the member's agent or another one. */
    const answerTo = async (callerAgentAddress = member.agentAddress): Promise<Answer | 'accepted'> => {
      const { res, answer } = captureResponse();
      const accepted = await resolveRequiredWriteContextGraphId(node, contextGraphId, res, {
        callerAgentAddress,
        allowLocalExactFallback: false,
      });
      return accepted === contextGraphId ? 'accepted' : answer;
    };
    const write = async () => {
      const answer = await answerTo();
      return answer === 'accepted' ? answer : answer.code;
    };

    return {
      contextGraphId, member: member.agentAddress.toLowerCase(), log, write, answerTo, receiveCuratorMetadata, storeCuratorMetadata,
      agent: node, dashboard, onChainId,
      candidateAuthority: {
        outcome: 'allowed', source: 'registered-chain', reason: 'chain-participant', metadataBootstrap: 'eligible',
      } as const,
      hasConfirmedMeta: () => node.hasConfirmedMetaState(contextGraphId),
      subscription: () => node.getSubscribedContextGraphs().get(contextGraphId),
      readiness: () => readiness,
    };
  }

  it('is accepted once the curator metadata has arrived, without a second subscribe', async () => {
    const node = await approvedMemberNode();
    expect(await node.write()).toBe('CONTEXT_GRAPH_NOT_FOUND');

    // No subscribe call is made here at all: by the time the metadata arrives,
    // the member's own subscribe request and its catch-up job are long over.
    await node.receiveCuratorMetadata();

    await vi.waitFor(() => expect(node.subscription()).toMatchObject({ synced: true }), { timeout: 5_000 });
    expect(node.subscription()).toMatchObject({
      subscribed: true, metaSynced: true, pendingMeta: false, sharedMemorySynced: false,
    });
    expect(node.readiness()).toMatchObject({ durableVerified: true, sharedMemoryVerified: false });
    expect(proofLeaf.attempt.mock.calls.at(-1)?.slice(2, 4)).toEqual([node.contextGraphId, node.member]);
    expect(await node.write()).toBe('accepted');
    expect(node.log).not.toHaveBeenCalled();
  });

  it('stays refused while the chain does not prove the graph empty for this member', async () => {
    const node = await approvedMemberNode();
    proofLeaf.attempt.mockImplementation(async () => ({ proven: false as const }));

    await node.receiveCuratorMetadata();

    await vi.waitFor(() => expect(proofLeaf.attempt).toHaveBeenCalled());
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(node.subscription()).toMatchObject({ subscribed: true, synced: false, metaSynced: true });
    writeReadinessWait.timeoutMs = 50;
    expect(await node.answerTo()).toMatchObject(STILL_CATCHING_UP);
  });

  describe('when the metadata comes after every one-shot attempt', () => {
    const realTimers = { set: privateEmptyVmRepeatTimers.set, clear: privateEmptyVmRepeatTimers.clear };
    let armed: Array<{ callback: () => void; delayMs: number }>;

    beforeEach(() => {
      armed = [];
      privateEmptyVmRepeatTimers.set = (callback, delayMs) => {
        const handle = { callback, delayMs };
        armed.push(handle);
        return handle;
      };
      privateEmptyVmRepeatTimers.clear = (handle) => {
        armed = armed.filter((entry) => entry !== handle);
      };
    });
    afterEach(() => {
      privateEmptyVmRepeatTimers.set = realTimers.set;
      privateEmptyVmRepeatTimers.clear = realTimers.clear;
      vi.restoreAllMocks();
    });

    /** The chain read holds once the metadata is there; until then the attempt says so. */
    function holdsOnceMetadataIsConfirmed(onChainMetadata: () => Promise<boolean>, onChainId: bigint) {
      proofLeaf.attempt.mockImplementation(async (
        _agent: unknown, bindings: { readMetadataRevision(): string },
      ) => (await onChainMetadata()
        ? { proven: true as const, metadataRevision: bindings.readMetadataRevision(), onChainId }
        : { proven: false as const, stage: 'metadata-not-yet-confirmed' }));
    }

    describe('and a write comes between two attempts', () => {
      let ahead: number;
      beforeEach(() => {
        ahead = 0;
        const realNow = Date.now.bind(Date);
        vi.spyOn(Date, 'now').mockImplementation(() => realNow() + ahead);
      });
      const UNPROVEN = { proven: false as const, retry: 'later' as const, stage: 'finalized-zero-proof-false' };

      /** The curator's metadata is here, the attempt it started ended unproven, and the repeat is armed. */
      async function pausedMemberNode() {
        const node = await approvedMemberNode();
        const proven = proofLeaf.attempt.getMockImplementation()!;
        proofLeaf.attempt.mockImplementation(async () => UNPROVEN);
        await node.receiveCuratorMetadata();
        await vi.waitFor(() => expect(armed.map((repeat) => repeat.delayMs)).toEqual([15_000]), { timeout: 5_000 });
        expect(proofLeaf.attempt).toHaveBeenCalledTimes(1);
        return { ...node, proveFromNowOn: () => { proofLeaf.attempt.mockImplementation(proven); } };
      }

      it('waits, and goes through once the attempt it starts has proven the graph', async () => {
        const node = await pausedMemberNode();
        node.proveFromNowOn();
        const written = node.answerTo();

        ahead = PRIVATE_EMPTY_VM_HURRY_GAP_MS;

        expect(await written).toBe('accepted');
        expect(proofLeaf.attempt).toHaveBeenCalledTimes(2);
        expect(node.subscription()).toMatchObject({ synced: true });
        expect(armed).toEqual([]);
      });

      it('is refused as not writable yet, retryable, when the bound passes first', async () => {
        const node = await pausedMemberNode();
        const written = node.answerTo();
        ahead = PRIVATE_EMPTY_VM_HURRY_GAP_MS;
        await vi.waitFor(() => expect(proofLeaf.attempt).toHaveBeenCalledTimes(2), { timeout: 5_000 });
        await vi.waitFor(() => expect(armed).toHaveLength(1), { timeout: 5_000 });

        ahead += writeReadinessWait.timeoutMs;

        expect(await written).toMatchObject(STILL_CATCHING_UP);
        // The repeat keeps the rest of its time, and the write had its one attempt.
        expect(armed[0]!.delayMs).toBeLessThanOrEqual(15_000 - PRIVATE_EMPTY_VM_HURRY_GAP_MS);
        expect(proofLeaf.attempt).toHaveBeenCalledTimes(2);
      });

      it('waits along while the first attempt still tries again by itself, and starts none of its own', async () => {
        const node = await approvedMemberNode();
        const proven = proofLeaf.attempt.getMockImplementation()!;
        // What the agent answers when the metadata changed during the proof: ask again in moments.
        proofLeaf.attempt.mockImplementation(async () => ({
          proven: false as const, retry: 'soon' as const, stage: 'post-proof-metadata-changed',
        }));
        await node.receiveCuratorMetadata();
        await vi.waitFor(() => expect(proofLeaf.attempt).toHaveBeenCalled(), { timeout: 5_000 });

        // The bound passes before that has led anywhere: no repeat is armed yet that the write could bring forward.
        writeReadinessWait.timeoutMs = 50;
        expect(await node.answerTo()).toMatchObject(STILL_CATCHING_UP);
        expect(armed).toEqual([]);

        // A write within whose bound it does lead somewhere goes through.
        writeReadinessWait.timeoutMs = originalWait.timeoutMs;
        proofLeaf.attempt.mockImplementation(proven);
        expect(await node.answerTo()).toBe('accepted');
        expect(node.subscription()).toMatchObject({ synced: true });
        expect(armed).toEqual([]);
      });

      it('starts one attempt for as many writes as may wait, and the rest are refused at once', async () => {
        const node = await pausedMemberNode();
        node.proveFromNowOn();
        const refused: unknown[] = [];
        const writes = Array.from({ length: MAX_WAITING_WRITES + 4 }, () => node.answerTo().then((answer) => {
          if (answer !== 'accepted') refused.push(answer);
          return answer;
        }));
        await vi.waitFor(() => expect(refused).toHaveLength(4), { timeout: 10_000 });
        for (const answer of refused) expect(answer).toMatchObject(STILL_CATCHING_UP);
        expect(proofLeaf.attempt).toHaveBeenCalledTimes(1);

        ahead = PRIVATE_EMPTY_VM_HURRY_GAP_MS;

        expect((await Promise.all(writes)).filter((answer) => answer === 'accepted')).toHaveLength(MAX_WAITING_WRITES);
        expect(proofLeaf.attempt).toHaveBeenCalledTimes(2);
      });

      it('refuses a caller that is no member at once, and starts nothing for it', async () => {
        const node = await pausedMemberNode();
        ahead = PRIVATE_EMPTY_VM_HURRY_GAP_MS;

        // One that waited would do so for 20 s, past this test's own limit.
        expect(await node.answerTo(ethers.Wallet.createRandom().address)).toMatchObject({ code: 'CONTEXT_GRAPH_NOT_FOUND' });

        expect(proofLeaf.attempt).toHaveBeenCalledTimes(1);
        expect(armed).toHaveLength(1);
      });

      it('is refused as before once an attempt has ended the repeats for good, and the next write at once', async () => {
        const node = await pausedMemberNode();
        proofLeaf.attempt.mockImplementation(async () => ({ proven: false, retry: 'never', stage: 'finalized-not-empty' }));
        const written = node.answerTo();
        ahead = PRIVATE_EMPTY_VM_HURRY_GAP_MS;

        const notSynced = { status: 400, code: 'CONTEXT_GRAPH_NOT_WRITABLE', error: expect.stringContaining('not locally synced') };
        expect(await written).toMatchObject(notSynced);
        expect(proofLeaf.attempt).toHaveBeenCalledTimes(2);
        expect(armed).toEqual([]);
        expect(await node.answerTo()).toMatchObject(notSynced);
        expect(proofLeaf.attempt).toHaveBeenCalledTimes(2);
      });

      it('stops waiting when the daemon shuts down', async () => {
        const node = await pausedMemberNode();
        const written = node.answerTo();
        ahead = PRIVATE_EMPTY_VM_HURRY_GAP_MS;
        // The write waits: it started the attempt.
        await vi.waitFor(() => expect(proofLeaf.attempt).toHaveBeenCalledTimes(2), { timeout: 5_000 });

        endContextGraphWriteReadinessWaits();

        expect(await written).toMatchObject({
          status: 503, code: 'CONTEXT_GRAPH_NOT_WRITABLE', retryable: true, error: expect.stringContaining('shutting down'),
        });
      });
    });

    it('is synced by the repeat, without a second subscribe, and can then write', async () => {
      const node = await approvedMemberNode();
      holdsOnceMetadataIsConfirmed(() => node.hasConfirmedMeta(), node.onChainId);

      // The member's subscribe finds no metadata yet, and ends unproven.
      expect(await settlePrivateEmptyVmAtSubscribe(
        node.agent, node.dashboard, node.contextGraphId, node.candidateAuthority, node.member,
      )).toBe(false);
      expect(armed.map((repeat) => repeat.delayMs)).toEqual([15_000]);
      expect(await node.write()).toBe('CONTEXT_GRAPH_NOT_FOUND');

      // The first repeat is still too early.
      armed.shift()!.callback();
      await vi.waitFor(() => expect(armed.map((repeat) => repeat.delayMs)).toEqual([30_000]));
      expect(node.subscription()).toMatchObject({ synced: false });

      // The metadata reaches the store without anything announcing it.
      await node.storeCuratorMetadata();
      armed.shift()!.callback();

      await vi.waitFor(() => expect(node.subscription()).toMatchObject({ synced: true }), { timeout: 5_000 });
      expect(node.subscription()).toMatchObject({
        subscribed: true, metaSynced: true, pendingMeta: false, sharedMemorySynced: false,
      });
      expect(node.readiness()).toMatchObject({ durableVerified: true, sharedMemoryVerified: false });
      expect(await node.write()).toBe('accepted');
      expect(armed).toEqual([]);
    });

    it('stays refused while the proof does not hold, and stops at the bound', async () => {
      const node = await approvedMemberNode();
      proofLeaf.attempt.mockImplementation(async () => ({ proven: false as const, stage: 'finalized-zero-proof-false' }));

      await settlePrivateEmptyVmAtSubscribe(
        node.agent, node.dashboard, node.contextGraphId, node.candidateAuthority, node.member,
      );
      const info = vi.spyOn(console, 'info').mockImplementation(() => {});
      for (let repeat = 0; repeat < 9; repeat += 1) {
        await vi.waitFor(() => expect(armed).toHaveLength(1));
        armed.shift()!.callback();
      }

      await vi.waitFor(() => expect(info.mock.calls.some(([line]) => String(line).includes('still not proven after 9'))).toBe(true));
      expect(armed).toEqual([]);
      expect(proofLeaf.attempt).toHaveBeenCalledTimes(10);
      expect(node.subscription()).toMatchObject({ subscribed: true, synced: false });
      expect(await node.write()).not.toBe('accepted');
    });
  });
});
