// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RpcRequestGovernor } from '@origintrail-official/dkg-chain';
import type { ContextGraphIdV1, Digest32V1, EvmAddressV1, ProtocolRouter } from '@origintrail-official/dkg-core';
import {
  RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_KIND_V1,
  RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1,
  Rfc64PublicCatalogTransportV1,
  type Rfc64PublicCatalogHeadAnnouncementV1,
  type Rfc64PublicCatalogHeadReplayRequestV1,
  type Rfc64PublicCatalogTransportOptionsV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { signedPeerWalletsOf } from '../src/private-graph-member-proof.js';
import {
  CURATOR, CURATOR_PEER, MEMBER, MEMBER_PEER, NETWORK, OTHER_PEER, memberNode, scriptedChain, stopMemberNodes,
  type GraphMember,
} from './_helpers/scripted-chain-member.js';

/**
 * The five-minute pass of two members and the curator of private graphs that
 * are not registered on chain. Each member asks the two other nodes for their
 * catalog heads, and each of these announces three before it answers. An
 * asking node waits ten seconds for the answer, the answering one works on.
 * Real agents, access checks, transport, recovery and request limiter; the
 * chain, the wire and the catalog heads are scripted.
 */

const ANSWER_TIMEOUT_MS = 10_000;
const MINUTE = 60_000;
const FIRST: GraphMember = { address: MEMBER, peerId: MEMBER_PEER };
const SECOND: GraphMember = { address: `0x${'44'.repeat(20)}` as EvmAddressV1, peerId: OTHER_PEER };
const AUTHORS = [CURATOR, FIRST.address, SECOND.address];

beforeEach(() => { vi.useFakeTimers(); });
afterEach(async () => {
  vi.useRealTimers();
  await stopMemberNodes();
});

type Handler = (data: Uint8Array, peerId: { toString(): string }) => Promise<Uint8Array>;

/** The connections between the nodes. */
function wire() {
  const handlers = new Map<string, Handler>();
  return (self: string) => ({
    register: (protocol: string, handler: Handler) => { handlers.set(`${self} ${protocol}`, handler); },
    unregister: (protocol: string) => { handlers.delete(`${self} ${protocol}`); },
    send: (peer: string, protocol: string, data: Uint8Array) => new Promise<Uint8Array>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('The operation was aborted due to timeout')), ANSWER_TIMEOUT_MS);
      handlers.get(`${peer} ${protocol}`)!(data, self).then(resolve, reject).finally(() => clearTimeout(timer));
    }),
  }) as unknown as ProtocolRouter;
}

function transport(router: ProtocolRouter, options: Partial<Rfc64PublicCatalogTransportOptionsV1>) {
  const made = new Rfc64PublicCatalogTransportV1(router, {
    controlObjects: { getVerifiedObject: async () => null },
    verifyIssuerSignature: async () => { throw new Error('no head is fetched here'); },
    onCatalogHeadAvailable: () => undefined,
    ...options,
  });
  made.start();
  return made;
}

/** One head of each author. Every node has applied them all. */
const headsOf = ({ networkId, contextGraphId, policyDigest }: Omit<Rfc64PublicCatalogHeadReplayRequestV1, 'kind'>) => AUTHORS
  .map((authorAddress, index): Rfc64PublicCatalogHeadAnnouncementV1 => ({
    kind: RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_KIND_V1, networkId, contextGraphId, policyDigest,
    subGraphName: null, authorAddress, catalogEra: '0', catalogVersion: '1',
    catalogHeadObjectDigest: `0x${String(index + 1).repeat(64)}` as Digest32V1,
    signatureVariantDigest: `0x${'9'.repeat(64)}` as Digest32V1,
  }));

// The index waits with a timer that `useFakeTimers` does not replace.
vi.mock('node:timers/promises', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:timers/promises')>(),
  setTimeout: (ms: number, value: unknown) => new Promise((resolve) => { setTimeout(resolve, ms, value); }),
}));

vi.mock('../src/rfc64/catalog-operational-applied-heads-v1.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/rfc64/catalog-operational-applied-heads-v1.js')>();
  return {
    ...actual,
    loadRfc64OperationalAppliedHeadsV1: async ({ graphs }: { graphs: readonly ContextGraphIdV1[] }) => graphs
      .flatMap((contextGraphId) => headsOf({ networkId: NETWORK, contextGraphId, policyDigest: `0x${'0'.repeat(64)}` as Digest32V1 }))
      .map((head) => ({
        contextGraphId: head.contextGraphId, scopeKey: actual.rfc64CatalogTargetScopeKeyV1(head),
        snapshot: { catalogVersion: head.catalogVersion, currentCatalogHeadDigest: head.catalogHeadObjectDigest },
      })),
  };
});

/** Announce this node's heads to the asking peer. */
async function announceHeads(from: Rfc64PublicCatalogTransportV1, peerId: string, request: Readonly<Rfc64PublicCatalogHeadReplayRequestV1>) {
  const manifest: Rfc64PublicCatalogHeadAnnouncementV1[] = [];
  for (const announcement of headsOf(request)) {
    await from.announceCatalogHead(peerId, announcement).then(() => { manifest.push(announcement); }, () => undefined);
  }
  return { announced: manifest.length, failed: AUTHORS.length - manifest.length, manifest };
}

interface Load {
  /** Chain requests a second that are left for these graphs. */
  readonly requestsPerSecond?: number;
  /** How long a member's node takes for one answer besides its chain requests. */
  readonly answerMs?: number;
}

async function network(graphCount: number, { requestsPerSecond = 10, answerMs = 0 }: Load = {}) {
  const graphs = Array.from({ length: graphCount }, (_, index) => `members-only-${index}` as ContextGraphIdV1);
  const router = wire();
  const answers = { late: 0, given: 0 };
  /** The questions of the current pass: how many still wait for an answer, who asked whom, and who got one from whom. */
  const questions = { open: 0, asked: new Set<string>(), answered: new Set<string>() };

  const curator = transport(router(CURATOR_PEER), {
    // The curator's own list needs no lookup of the name.
    authorizeCatalogOperation: async ({ policyDigest }) => ({ accessPolicy: 1, policyDigest }),
    onCatalogHeadReplayRequested: (request, peerId) => ({
      status: 'admitted', newlyQueued: true, completion: announceHeads(curator, peerId, request),
    }) as never,
  });

  const member = async (self: GraphMember, other: GraphMember) => {
    const chain = scriptedChain();
    const limiter = new RpcRequestGovernor({
      startupJitterMs: 0, maxQueueSize: 10_000, maxRequestsPerSecond: requestsPerSecond, burstRequests: requestsPerSecond * 2,
    });
    const { agent, registry } = await memberNode(chain, { graphs, self, others: [other] });
    chain.admit = () => limiter.acquire('foreground');
    vi.spyOn(agent, 'readAcceptedRfc64CatalogAccessSnapshotV1')
      .mockImplementation((graph) => registry.lookup(NETWORK, graph as ContextGraphIdV1) as never);
    const internals = agent as never as Record<string, unknown> & {
      tryQueueRfc64CatalogHeadReplayV1(peerId: string, request: unknown): never;
      subscribedContextGraphs: Map<string, object>;
    };
    const own = transport(router(self.peerId), {
      authorizeCatalogOperation: (input) => registry.authorize(input),
      onCatalogHeadReplayRequested: (request, peerId) => internals.tryQueueRfc64CatalogHeadReplayV1(peerId, request),
    });
    vi.spyOn(agent as never as { reannounceRfc64CatalogHeadsToPeerV1(): unknown }, 'reannounceRfc64CatalogHeadsToPeerV1')
      .mockImplementation((async (peerId: string, request: never) => {
        answers.given += 1;
        if (answerMs > 0) await new Promise((resolve) => { setTimeout(resolve, answerMs); });
        return announceHeads(own, peerId, request);
      }) as never);
    vi.spyOn(internals as never as { rfc64PublicCatalogServiceV1: unknown }, 'rfc64PublicCatalogServiceV1', 'get').mockReturnValue({
      acceptedPolicySnapshot: (networkId: never, graph: never) => registry.lookup(networkId, graph),
      acceptAuthoritativePolicySnapshot: (input: never) => registry.acceptAuthoritativeCurrent(input),
      deactivateReceiverContextGraph: () => undefined,
      whenReceiverIdleForContextGraph: async () => undefined,
      requestCatalogHeadReplay: async ({ remotePeerId, contextGraphId, signal }: {
        remotePeerId: string; contextGraphId: ContextGraphIdV1; signal?: AbortSignal;
      }) => {
        questions.open += 1;
        questions.asked.add(`${self.peerId} ${remotePeerId} ${contextGraphId}`);
        return own.requestCatalogHeadReplay(remotePeerId, {
          kind: RFC64_PUBLIC_CATALOG_HEAD_REPLAY_KIND_V1, networkId: NETWORK, contextGraphId,
          policyDigest: registry.lookup(NETWORK, contextGraphId)!.policyDigest,
        }, { signal }).then((completion) => {
          questions.answered.add(`${self.peerId} ${remotePeerId} ${contextGraphId}`);
          return completion;
        }, (error: Error) => {
          if (/timeout/u.test(error.message)) answers.late += 1;
          throw error;
        }).finally(() => { questions.open -= 1; });
      },
    });
    Reflect.set(agent, 'rfc64PersistenceV1', { graphs });
    Reflect.set(agent, 'node', { libp2p: { getPeers: () => [CURATOR_PEER, other.peerId] } });
    Reflect.set(agent.config, 'networkIdentity', { chainId: NETWORK });
    for (const name of ['promoteRfc64OwnerSignedSwmInventoriesV1', 'queueSharedMemoryGossipSubscription',
      'scheduleRfc64AuthorityAcceptedPeerCatchupV1', 'requestRfc64OwedShareInventoryDrainV1']) {
      vi.spyOn(internals as never as Record<string, () => unknown>, name).mockImplementation(() => undefined);
    }
    // As after the other member's first signed request for the graph.
    for (const graph of graphs) signedPeerWalletsOf(agent).note(graph, other.peerId, other.address);
    for (const graph of graphs) internals.subscribedContextGraphs.set(graph, { subscribed: true, syncMode: 'always-on' });
    return {
      chain,
      /** As the refresh loop does it: one lookup of all names, and then each graph. */
      pass: async () => {
        const refresh = agent as never as {
          createRfc64CatalogAuthorityRefreshRequestsV1(graphs: readonly string[], signal: AbortSignal): Promise<Map<string, never>>;
        };
        const requests = await refresh.createRfc64CatalogAuthorityRefreshRequestsV1(graphs, new AbortController().signal);
        for (const [graph, request] of requests) await agent.reconcileRfc64CatalogAccessAuthorityV1(graph, undefined, request);
      },
    };
  };
  const members = [await member(FIRST, SECOND), await member(SECOND, FIRST)];
  setInterval(() => { for (const { chain } of members) chain.pass(1); }, 1_000);
  return {
    members, answers,
    /**
     * One pass of both members and the five minutes after it: the chain requests of the busier
     * member in each minute, what was still open or answered after the first one, and what was asked in all. */
    pass: async () => {
      questions.asked.clear();
      questions.answered.clear();
      let running = members.length;
      for (const { pass } of members) void pass().then(() => { running -= 1; });
      const perMinute: number[] = [];
      let afterFirst = {};
      for (let minute = 0; minute < 5; minute += 1) {
        const before = members.map(({ chain }) => chain.requests);
        await vi.advanceTimersByTimeAsync(MINUTE);
        perMinute.push(Math.max(...members.map(({ chain }, index) => chain.requests - before[index]!)));
        if (minute === 0) afterFirst = { running, open: questions.open, answered: questions.answered.size };
      }
      return { perMinute, afterFirst, asked: questions.asked.size, open: questions.open };
    },
  };
}

describe('a pass over private graphs that are not registered', () => {
  it.each([
    { graphs: 1, requestsPerSecond: 10, atMost: 30 },
    { graphs: 10, requestsPerSecond: 10, atMost: 100 },
    { graphs: 1, requestsPerSecond: 2, atMost: 20 },
    { graphs: 10, requestsPerSecond: 2, atMost: 20 },
  ])('is over within a minute, with every answer in time: %j', async ({ graphs, requestsPerSecond, atMost }) => {
    const net = await network(graphs, { requestsPerSecond });
    for (let pass = 1; pass <= 4; pass += 1) {
      const { perMinute: [first, ...later], afterFirst } = await net.pass();
      // Both members have an answer from the two other nodes for each graph.
      expect(afterFirst).toEqual({ running: 0, open: 0, answered: 4 * graphs });
      expect(first).toBeLessThanOrEqual(atMost);
      expect(later).toEqual([0, 0, 0, 0]);
      // Each of the two members asked the other one once for each graph.
      expect(net.answers).toEqual({ late: 0, given: pass * 2 * graphs });
    }
  }, 60_000);

  it('ends by itself also when a node takes longer for its answers than the asking one waits', async () => {
    const net = await network(10, { answerMs: 12_000 });
    for (let pass = 1; pass <= 8; pass += 1) {
      const before = net.answers.given;
      const { perMinute, asked, open } = await net.pass();
      // Every pass asks both other nodes for each graph again, also the slow one.
      expect(asked).toBe(40);
      expect(perMinute.reduce((sum, requests) => sum + requests, 0)).toBeLessThanOrEqual(130);
      // Twenty questions. Most were asked again, and that mostly picks up the answer that is still being made.
      expect(net.answers.given - before).toBeLessThanOrEqual(45);
      // The other member refused the very first questions. Until it has answered each of them, or their schedule
      // is used up, the requests overlap with the next passes.
      if (pass > 6) expect([perMinute.at(-1), open]).toEqual([0, 0]);
    }
    expect(net.answers.late).toBeGreaterThan(0);
  }, 60_000);
});
