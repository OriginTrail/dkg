import { describe, expect, it } from 'vitest';
import { ethers } from 'ethers';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { startOxigraphSparqlEndpoint } from '../../storage/test/helpers/oxigraph-sparql-endpoint.js';
import {
  DKG_ONTOLOGY,
  PeerResolver,
  StubNetworkStateRegistry,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  type OperationContext,
} from '@origintrail-official/dkg-core';
import { BlazegraphStore, SparqlHttpStore, OxigraphStore, OxigraphWorkerStore, type TripleStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  resolveApprovedMemberAcceptanceDecision,
  unprovenApprovedMemberAcceptance,
  type ApprovedMemberAcceptance,
} from '../src/internal/context-graph-authority/approved-member-acceptance.js';
import { ContextGraphResolveMethods } from '../src/dkg-agent-cg-resolve.js';
import { WorkspaceCryptoMethods } from '../src/dkg-agent-crypto.js';
import { SYNC_TOTAL_TIMEOUT_MS } from '../src/dkg-agent-constants.js';
import { ContextGraphMetaProjection } from '../src/context-graph-meta-projection.js';
import {
  buildAuthoritativePrivateMetaAskQuery,
  hasAuthoritativePrivateMetaDefinition,
} from '../src/context-graph-private-meta-proof.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import {
  fetchSyncPages,
  type SyncPageFetchOptions,
} from '../src/sync/requester/page-fetch.js';
import { getSyncCheckpointKey, MemorySyncCheckpointStore } from '../src/sync/checkpoint/state.js';
import { signedDelegationQuads, TEST_DEPLOYMENT } from './_helpers/signed-delegation.js';

const CURATOR_PEER_ID = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';

function noop(): void {}

function operationContext(): OperationContext {
  return { kind: 'sync', id: 'cg-refresh-test', startedAt: Date.now() } as never;
}

async function runDirectlyWithBackpressure<T>(
  _ctx: OperationContext,
  _contextGraphId: string,
  _lane: 'durable',
  _label: string,
  work: () => Promise<T>,
): Promise<T> {
  return work();
}

function authoritativePrivateMetaQuads(contextGraphId: string): Quad[] {
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
  return [
    {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.RDF_TYPE,
      object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
      graph: metaGraph,
    },
    {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
      object: '"PRIVATE"',
      graph: metaGraph,
    },
    {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_CREATOR,
      object: `did:dkg:agent:${CURATOR_PEER_ID}`,
      graph: metaGraph,
    },
    {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_CURATOR,
      object: 'did:dkg:agent:0x0000000000000000000000000000000000000001',
      graph: metaGraph,
    },
  ];
}

function activeMemberMetaQuads(
  contextGraphId: string,
  approvedAgentAddress: string,
  peerId: string,
  opKey: string,
  nowMs: number,
): Quad[] {
  const metaGraph = contextGraphMetaGraphUri(contextGraphId);
  const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
  const normalizedAgent = approvedAgentAddress.toLowerCase();
  const delegation = `did:dkg:agent-delegation:${contextGraphId}:${normalizedAgent}`;
  return [
    {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
      object: `"${normalizedAgent}"`,
      graph: metaGraph,
    },
    {
      subject: delegation,
      predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT,
      object: `"${normalizedAgent}"`,
      graph: metaGraph,
    },
    {
      subject: delegation,
      predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT,
      object: `"${nowMs - 1_000}"`,
      graph: metaGraph,
    },
    {
      subject: delegation,
      predicate: DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT,
      object: `"${nowMs + 60_000}"`,
      graph: metaGraph,
    },
    {
      subject: delegation,
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER,
      object: `"${peerId}"`,
      graph: metaGraph,
    },
    {
      subject: delegation,
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY,
      object: `"${opKey.toLowerCase()}"`,
      graph: metaGraph,
    },
  ];
}

describe('authoritative private metadata proof', () => {
  it('keeps fetched-quad evaluation and the generated store query in lockstep', async () => {
    const cases = [
      {
        name: 'complete private definition',
        mutate: (quads: Quad[]) => quads,
        expected: true,
      },
      {
        name: 'normalized private policy whitespace',
        mutate: (quads: Quad[]) => quads.map((quad) => (
          quad.predicate === DKG_ONTOLOGY.DKG_ACCESS_POLICY
            ? { ...quad, object: '"  PrIvAtE  "' }
            : quad
        )),
        expected: true,
      },
      {
        name: 'missing curator',
        mutate: (quads: Quad[]) => quads.filter(
          (quad) => quad.predicate !== DKG_ONTOLOGY.DKG_CURATOR,
        ),
        expected: false,
      },
      {
        name: 'public policy',
        mutate: (quads: Quad[]) => quads.map((quad) => (
          quad.predicate === DKG_ONTOLOGY.DKG_ACCESS_POLICY
            ? { ...quad, object: '"public"' }
            : quad
        )),
        expected: false,
      },
      {
        name: 'literal creator DID',
        mutate: (quads: Quad[]) => quads.map((quad) => (
          quad.predicate === DKG_ONTOLOGY.DKG_CREATOR
            ? { ...quad, object: `"did:dkg:agent:${CURATOR_PEER_ID}"` }
            : quad
        )),
        expected: false,
      },
    ];

    for (const [index, proofCase] of cases.entries()) {
      const contextGraphId = `private/proof-parity-${index}`;
      const quads = proofCase.mutate(authoritativePrivateMetaQuads(contextGraphId));
      const store = new OxigraphStore();
      try {
        await store.insert(quads);
        const queryResult = await store.query(
          buildAuthoritativePrivateMetaAskQuery(contextGraphId),
        );
        expect(queryResult.type, proofCase.name).toBe('boolean');
        if (queryResult.type !== 'boolean') throw new Error('expected boolean ASK result');
        expect(
          hasAuthoritativePrivateMetaDefinition(contextGraphId, quads),
          proofCase.name,
        ).toBe(proofCase.expected);
        expect(queryResult.value, proofCase.name).toBe(proofCase.expected);
      } finally {
        await store.close();
      }
    }
  });

  it('requires a current approved member delegation matching this peer or operational key', async () => {
    const approvedAgentAddress = '0x00000000000000000000000000000000000000A1';
    const expectedPeerId = '12D3KooWCurrentApprovedMemberPeer';
    const expectedOpKey = '0x00000000000000000000000000000000000000B2';
    const nowMs = 1_784_000_000_000;
    const cases = [
      {
        name: 'active peer and key binding',
        mutate: (quads: Quad[]) => quads,
        expected: true,
      },
      {
        name: 'peer binding alone is sufficient',
        mutate: (quads: Quad[]) => quads.filter(
          (quad) => quad.predicate !== DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY,
        ),
        expected: true,
      },
      {
        name: 'operational-key binding alone is sufficient',
        mutate: (quads: Quad[]) => quads.filter(
          (quad) => quad.predicate !== DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER,
        ),
        expected: true,
      },
      {
        name: 'agent is not approved',
        mutate: (quads: Quad[]) => quads.filter(
          (quad) => quad.predicate !== DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
        ),
        expected: false,
      },
      {
        name: 'agent is revoked',
        mutate: (quads: Quad[]) => [...quads, {
          subject: contextGraphDataGraphUri('private/member-proof-4'),
          predicate: DKG_ONTOLOGY.DKG_REVOKED_AGENT,
          object: `"${approvedAgentAddress.toLowerCase()}"`,
          graph: contextGraphMetaGraphUri('private/member-proof-4'),
        }],
        expected: false,
      },
      {
        name: 'delegation is expired',
        mutate: (quads: Quad[]) => quads.map((quad) => (
          quad.predicate === DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT
            ? { ...quad, object: `"${nowMs}"` }
            : quad
        )),
        expected: false,
      },
      {
        name: 'delegation is not active yet',
        mutate: (quads: Quad[]) => quads.map((quad) => (
          quad.predicate === DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT
            ? { ...quad, object: `"${nowMs + 1}"` }
            : quad
        )),
        expected: false,
      },
      {
        name: 'delegation belongs to another agent',
        mutate: (quads: Quad[]) => quads.map((quad) => (
          quad.predicate === DKG_ONTOLOGY.DKG_DELEGATION_AGENT
            ? { ...quad, object: '"0x00000000000000000000000000000000000000ff"' }
            : quad
        )),
        expected: false,
      },
      {
        name: 'delegation matches neither local credential',
        mutate: (quads: Quad[]) => quads.map((quad) => {
          if (quad.predicate === DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER) {
            return { ...quad, object: '"12D3KooWAnotherPeer"' };
          }
          if (quad.predicate === DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY) {
            return {
              ...quad,
              object: '"0x00000000000000000000000000000000000000ff"',
            };
          }
          return quad;
        }),
        expected: false,
      },
    ];

    for (const [index, proofCase] of cases.entries()) {
      const contextGraphId = `private/member-proof-${index}`;
      const quads = proofCase.mutate([
        ...authoritativePrivateMetaQuads(contextGraphId),
        ...activeMemberMetaQuads(
          contextGraphId,
          approvedAgentAddress,
          expectedPeerId,
          expectedOpKey,
          nowMs,
        ),
      ]);
      const memberProof = {
        approvedAgentAddress,
        expectedDelegateePeerId: expectedPeerId,
        expectedDelegateeOpKey: expectedOpKey,
        nowMs,
      };
      const store = new OxigraphStore();
      try {
        await store.insert(quads);
        const result = await store.query(
          buildAuthoritativePrivateMetaAskQuery(contextGraphId, memberProof),
        );
        expect(result.type, proofCase.name).toBe('boolean');
        if (result.type !== 'boolean') throw new Error('expected boolean ASK result');
        expect(
          hasAuthoritativePrivateMetaDefinition(contextGraphId, quads, memberProof),
          proofCase.name,
        ).toBe(proofCase.expected);
        expect(result.value, proofCase.name).toBe(proofCase.expected);
      } finally {
        await store.close();
      }
    }
  });
});

describe('refreshMetaFromCurator', () => {
  it('resolves a restarted curator by peer ID without trusting resolver status alone', async () => {
    const directHint = `/ip4/127.0.0.1/tcp/9090/p2p/${CURATOR_PEER_ID}`;
    const recoveryStages: Array<{ peerId: string; kind: string; address?: string }> = [];
    const connectPeerIds: string[] = [];
    const warnings: string[] = [];
    let fetched = false;
    const network = {
      localId: 'local-peer',
      localAddresses: [],
      isStarted: true,
      start: async () => undefined,
      stop: async () => undefined,
      dialProtocol: async () => { throw new Error('not used by curator refresh'); },
      handle: async () => undefined,
      unhandle: async () => undefined,
      getConnections: () => [],
      addKnownAddresses: async () => undefined,
      tryConnectRecoveryStage: async (
        peerId: string,
        stage: { kind: string; address?: string },
      ) => {
        recoveryStages.push({
          peerId,
          kind: stage.kind,
          ...(stage.address === undefined ? {} : { address: stage.address }),
        });
        // A transport attempt is not proof of a usable connection. Leave the
        // connection set empty so PeerResolver must reject this false success.
        return true;
      },
      connectPeer: async (peerId: string) => {
        connectPeerIds.push(peerId);
      },
    };
    const peerResolver = new PeerResolver({
      network: network as never,
      registry: new StubNetworkStateRegistry(),
      agentDirectory: { findRelayForPeer: async () => null },
    });
    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      node: {
        libp2p: {
          getConnections: network.getConnections,
        },
      },
      peerResolver,
      fetchSyncPages: async () => { fetched = true; throw new Error('unexpected fetch'); },
      syncCheckpoints: new Map<string, number>(),
      log: {
        warn: (_ctx: OperationContext, message: string) => { warnings.push(message); },
        info: noop,
      },
    };

    const refreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      'unit-test-cg',
      {
        trustedCuratorPeerId: CURATOR_PEER_ID,
        curatorDialAddressHint: directHint,
        force: true,
      },
    );

    expect(recoveryStages).toEqual([{
      peerId: CURATOR_PEER_ID,
      kind: 'hint',
      address: directHint,
    }, {
      peerId: CURATOR_PEER_ID,
      kind: 'cached',
    }]);
    expect(connectPeerIds).toEqual([CURATOR_PEER_ID]);
    expect(refreshed).toBe(false);
    expect(fetched).toBe(false);
    expect(warnings).toEqual([]);
  });

  it('cancels a pending resolver connection before metadata fetch', async () => {
    const controller = new AbortController();
    let releaseResolverStart: () => void = noop;
    const resolverStarted = new Promise<void>((resolve) => { releaseResolverStart = resolve; });
    let resolverCalls = 0;
    let fetchCalls = 0;

    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      resolveCuratorPeerId: async () => CURATOR_PEER_ID,
      node: {
        libp2p: {
          getConnections: () => [],
        },
      },
      peerResolver: {
        connect: async (_peerId: string, options: { signal?: AbortSignal }) => {
          resolverCalls += 1;
          releaseResolverStart();
          return new Promise<never>((_resolve, reject) => {
            const abort = () => reject(new DOMException('Aborted', 'AbortError'));
            if (options.signal?.aborted) abort();
            else options.signal?.addEventListener('abort', abort, { once: true });
          });
        },
      },
      fetchSyncPages: async () => {
        fetchCalls += 1;
        throw new Error('should not fetch after cancellation');
      },
      log: {
        warn: () => undefined,
        info: () => undefined,
      },
    };

    const refreshed = ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      'unit-test-cg',
      { signal: controller.signal },
    );

    await resolverStarted;
    controller.abort();
    await expect(refreshed).rejects.toMatchObject({ name: 'AbortError' });
    expect(resolverCalls).toBe(1);
    expect(fetchCalls).toBe(0);
  });

  it.each(['direct hint', 'circuit hint', 'no hint', 'malformed hint'])(
    'accepts an authoritative public snapshot after the resolver connects with %s',
    async (connectionPath) => {
      const contextGraphId = 'public/authoritative-curator-snapshot';
      const metaGraph = contextGraphMetaGraphUri(contextGraphId);
      const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
      const directHint = `/ip4/127.0.0.1/tcp/9090/p2p/${CURATOR_PEER_ID}`;
      const relayAddress = '/ip4/127.0.0.1/tcp/9091/p2p/12D3KooWNmCF7BxTYPjtTkTi3xHY4qHdRogqY2PxHrLpm8MFTWxq';
      const circuitHint = `${relayAddress}/p2p-circuit/p2p/${CURATOR_PEER_ID}`;
      const addressHint = connectionPath === 'direct hint' ? directHint
        : connectionPath === 'circuit hint' ? circuitHint
          : connectionPath === 'malformed hint' ? 'invalid address' : undefined;
      const snapshot: Quad[] = [{
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.RDF_TYPE,
        object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
        graph: metaGraph,
      }, {
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
        object: '"public"',
        graph: metaGraph,
      }];
      let replacementUpdate = "";
      let connected = false;
      let resolverCalls = 0;
      let passedHint: string | undefined;
      const agent = {
        metaRefreshTimestamps: new Map<string, number>(),
        runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
        peerId: 'local-peer',
        node: {
          libp2p: {
            getConnections: () => connected
              ? [{ remotePeer: { toString: () => CURATOR_PEER_ID } }]
              : [],
          },
        },
        peerResolver: {
          connect: async (_peerId: string, options: { recovery?: { verifiedInitialAddress?: string } }) => {
            resolverCalls += 1;
            passedHint = options.recovery?.verifiedInitialAddress;
            connected = true;
            return { status: 'connected' as const, resolvedAddresses: [] };
          },
        },
        fetchSyncPages: async () => ({
          quads: snapshot,
          checkpointKey: 'public-authoritative-snapshot',
          resumedFromOffset: 0,
          completed: true,
        }),
        store: {
        atomicSparqlModify: true,
          insert: async () => { throw new Error('Unexpected staging write'); },
          update: async (sparql: string) => { replacementUpdate = sparql; },
          dropGraph: async () => undefined,
        },
        oversizeTombstoneLog: { record: noop },
        invalidateListContextGraphsCache: noop,
        contextGraphMetaProjection: { markDirty: noop },
        syncCheckpoints: new Map<string, number>(),
        log: { warn: noop, info: noop },
      };

      const refreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
        agent as never,
        contextGraphId,
        {
          trustedCuratorPeerId: CURATOR_PEER_ID,
          force: true,
          ...(addressHint === undefined ? {} : { curatorDialAddressHint: addressHint }),
        },
      );

      expect(refreshed).toBe(true);
      expect(replacementUpdate).toContain(DKG_ONTOLOGY.DKG_CONTEXT_GRAPH);
      expect(passedHint).toBe(connectionPath === 'direct hint' ? directHint
        : connectionPath === 'circuit hint' ? circuitHint : undefined);
      expect(resolverCalls).toBe(1);
    },
  );

  it('rejects a public-only snapshot when private member proof was required', async () => {
    const contextGraphId = 'private/member-proof-cannot-use-public-snapshot';
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const snapshot: Quad[] = [{
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.RDF_TYPE,
      object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
      graph: metaGraph,
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
      object: '"public"',
      graph: metaGraph,
    }];
    let targetMutated = false;
    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      node: {
        libp2p: {
          getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
        },
      },
      discovery: {},
      fetchSyncPages: async () => ({
        quads: snapshot,
        checkpointKey: 'member-proof-public-snapshot',
        resumedFromOffset: 0,
        completed: true,
      }),
      store: {
        atomicSparqlModify: true,
        insert: async () => { targetMutated = true; },
        update: async () => { targetMutated = true; },
        dropGraph: async () => { targetMutated = true; },
      },
      oversizeTombstoneLog: { record: noop },
      invalidateListContextGraphsCache: noop,
      contextGraphMetaProjection: { markDirty: noop },
      syncCheckpoints: new Map<string, number>(),
      log: { warn: noop, info: noop },
    };

    const refreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      {
        trustedCuratorPeerId: CURATOR_PEER_ID,
        force: true,
        approvedMember: unprovenApprovedMemberAcceptance({
          approvedAgentAddress: '0x00000000000000000000000000000000000000A1',
          expectedDelegateePeerId: 'local-peer',
        }),
      },
    );

    expect(refreshed).toBe(false);
    expect(targetMutated).toBe(false);
  });

  describe('public graph after a join approval (#2827)', () => {
    const contextGraphId = '0x1111111111111111111111111111111111111111/public-p2p-join';
    const memberAddress = '0x00000000000000000000000000000000000000a1';
    const curatorAddress = '0x00000000000000000000000000000000000000c1';

    function publicSnapshotWithMember(options: { includeMember: boolean }): Quad[] {
      const metaGraph = contextGraphMetaGraphUri(contextGraphId);
      const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
      const delegation = `did:dkg:agent-delegation:${contextGraphId}:${memberAddress}`;
      const root: Quad[] = [{
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.RDF_TYPE,
        object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
        graph: metaGraph,
      }, {
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
        object: '"public"',
        graph: metaGraph,
      }, {
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
        object: `"${curatorAddress}"`,
        graph: metaGraph,
      }];
      if (!options.includeMember) return root;
      return [...root, {
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
        object: `"${memberAddress}"`,
        graph: metaGraph,
      }, {
        subject: delegation,
        predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT,
        object: `"${memberAddress}"`,
        graph: metaGraph,
      }, {
        subject: delegation,
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER,
        object: '"local-peer"',
        graph: metaGraph,
      }, {
        subject: delegation,
        predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT,
        object: `"${Date.now() - 60_000}"`,
        graph: metaGraph,
      }];
    }

    const memberProof = { approvedAgentAddress: memberAddress, expectedDelegateePeerId: 'local-peer' };
    // A public acceptance comes only from the resolver, here over a stubbed
    // SWM transport authority that the test can flip.
    async function publicAcceptance(isPublicNow: () => boolean = () => true): Promise<ApprovedMemberAcceptance> {
      const acceptance = await resolveApprovedMemberAcceptanceDecision(
        memberProof,
        async () => (isPublicNow()
          ? { kind: 'plaintext' as const }
          : { kind: 'private-roster' as const, participantAgents: [memberAddress] }),
      );
      expect(acceptance.accessPolicy).toBe('public');
      return acceptance;
    }

    function privateSnapshotWithMember(): Quad[] {
      return [
        ...authoritativePrivateMetaQuads(contextGraphId),
        // The proof pins no operational key, so the peer binding decides.
        ...activeMemberMetaQuads(
          contextGraphId,
          memberAddress,
          'local-peer',
          '0x00000000000000000000000000000000000000d1',
          Date.now(),
        ),
      ];
    }

    async function refreshAfterApproval(
      snapshot: Quad[],
      member: 'public' | 'unproven' | 'legacy-member-proof' | ApprovedMemberAcceptance,
      hooks: {
        duringFetch?: () => void;
        /** Sees each write of the staged replacement, in order. */
        onStoreWrite?: (operation: 'insert' | 'update' | 'dropGraph') => void;
        /** A real store executes the staged transaction. */
        store?: TripleStore;
        onWarning?: (...args: unknown[]) => void;
      } = {},
    ): Promise<{ refreshed: boolean; mutated: boolean }> {
      const proof = memberProof;
      const approvedMember = typeof member !== 'string'
        ? member
        : member === 'public'
          ? await publicAcceptance()
          : unprovenApprovedMemberAcceptance(proof);
      let mutated = false;
      const agent = {
        metaRefreshTimestamps: new Map<string, number>(),
        runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
        peerId: 'local-peer',
        node: {
          libp2p: {
            getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
          },
        },
        discovery: {},
        fetchSyncPages: async () => {
          hooks.duringFetch?.();
          return {
            quads: snapshot,
            checkpointKey: 'public-join-snapshot',
            resumedFromOffset: 0,
            completed: true,
          };
        },
        store: hooks.store ?? {
          atomicSparqlModify: true,
          insert: async () => { mutated = true; hooks.onStoreWrite?.('insert'); },
          update: async () => { mutated = true; hooks.onStoreWrite?.('update'); },
          dropGraph: async () => { mutated = true; hooks.onStoreWrite?.('dropGraph'); },
        },
        oversizeTombstoneLog: { record: noop },
        invalidateListContextGraphsCache: noop,
        contextGraphMetaProjection: { markDirty: noop },
        syncCheckpoints: new Map<string, number>(),
        log: { warn: hooks.onWarning ?? noop, info: noop },
      };
      const refreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
        agent as never,
        contextGraphId,
        {
          trustedCuratorPeerId: CURATOR_PEER_ID,
          force: true,
          ...(member === 'legacy-member-proof'
            ? { memberProof: proof }
            : { approvedMember }),
        },
      );
      return { refreshed, mutated };
    }

    it('installs the curator allowlist when the authenticated policy is public and the snapshot proves the member', async () => {
      const result = await refreshAfterApproval(publicSnapshotWithMember({ includeMember: true }), 'public');
      expect(result.refreshed).toBe(true);
      expect(result.mutated).toBe(true);
    });

    it('keeps rejecting a public snapshot while the policy is unproven (no downgrade)', async () => {
      // Private, unknown, or unreadable authority all arrive as `unproven`.
      const result = await refreshAfterApproval(publicSnapshotWithMember({ includeMember: true }), 'unproven');
      expect(result.refreshed).toBe(false);
      expect(result.mutated).toBe(false);
    });

    it('keeps the deprecated memberProof option private-only, so an old caller cannot accept a public snapshot', async () => {
      // An old-style proof carries no authenticated policy: it must neither be
      // ignored (that would drop the member requirement) nor admit public.
      const result = await refreshAfterApproval(publicSnapshotWithMember({ includeMember: true }), 'legacy-member-proof');
      expect(result.refreshed).toBe(false);
      expect(result.mutated).toBe(false);
    });

    it('never installs a private definition under a public acceptance', async () => {
      // The admitted definition must agree with the authority SWM transport
      // uses, or the member would store private and refuse plaintext shares.
      const underPublic = await refreshAfterApproval(privateSnapshotWithMember(), 'public');
      expect(underPublic).toEqual({ refreshed: false, mutated: false });
      // The same snapshot is exactly what an unproven acceptance admits.
      const underUnproven = await refreshAfterApproval(privateSnapshotWithMember(), 'unproven');
      expect(underUnproven).toEqual({ refreshed: true, mutated: true });
    });

    it('does not install a public snapshot once the public authority stops holding during the fetch', async () => {
      let publicNow = true;
      const acceptance = await publicAcceptance(() => publicNow);
      const result = await refreshAfterApproval(
        publicSnapshotWithMember({ includeMember: true }),
        acceptance,
        // The name is registered private while the curator fetch is in flight.
        { duringFetch: () => { publicNow = false; } },
      );
      expect(result).toEqual({ refreshed: false, mutated: false });
    });

    it('refuses a store without declared atomic modify before any staging or authority mutation', async () => {
      const store = new OxigraphStore();
      try {
        Object.defineProperty(store, 'atomicSparqlModify', { value: undefined });
        let writes = 0;
        const insert = store.insert.bind(store);
        const update = store.update.bind(store);
        store.insert = async (...args) => { writes += 1; return insert(...args); };
        store.update = async (...args) => { writes += 1; return update(...args); };
        const result = await refreshAfterApproval(publicSnapshotWithMember({ includeMember: true }), 'public', { store });
        expect(result.refreshed).toBe(false);
        expect(writes).toBe(0);
        expect(await store.countQuads()).toBe(0);
      } finally { await store.close(); }
    });

    // HTTP adapters use the hermetic Oxigraph endpoint unless explicitly pointed
    // at a native engine. Required native Blazegraph qualification lives in test-live.
    it.each(['embedded', 'worker', 'http', 'blazegraph'].flatMap(backend => [true, false].map(accepted => ({
      backend, accepted,
      engine: backend === 'blazegraph' && process.env.BLAZEGRAPH_TEST_URL ? 'native Blazegraph'
        : backend === 'http' && process.env.CURATOR_META_NATIVE_QUERY_URL ? 'native Oxigraph' : 'embedded Oxigraph',
    }))))(
      'keeps prepared metadata invisible with $backend adapter over $engine while activation waits, accepted=$accepted', async ({ backend, accepted }) => {
      const endpoint = backend === 'http' || backend === 'blazegraph' ? await startOxigraphSparqlEndpoint() : undefined;
      const store = backend === 'embedded' ? new OxigraphStore() : backend === 'worker' ? new OxigraphWorkerStore()
        : backend === 'blazegraph' ? new BlazegraphStore(process.env.BLAZEGRAPH_TEST_URL ?? endpoint!.queryEndpoint)
        : new SparqlHttpStore({ queryEndpoint: process.env.CURATOR_META_NATIVE_QUERY_URL ?? endpoint!.queryEndpoint,
          updateEndpoint: process.env.CURATOR_META_NATIVE_UPDATE_URL ?? endpoint!.updateEndpoint, consistencyProfile: 'atomic-update' });
      const root = contextGraphDataGraphUri(contextGraphId);
      const meta = contextGraphMetaGraphUri(contextGraphId);
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let reached!: () => void;
      const waiting = new Promise<void>(resolve => { reached = resolve; });
      let reads = 0;
      const acceptance = await resolveApprovedMemberAcceptanceDecision(memberProof, async () => {
        if (++reads === 3) { reached(); await gate; }
        return reads >= 3 && !accepted
          ? { kind: 'private-roster' as const, participantAgents: [memberAddress] }
          : { kind: 'plaintext' as const };
      });
      let running: ReturnType<typeof refreshAfterApproval> | undefined;
      const warnings: unknown[] = [];
      try {
        await store.insert([...publicSnapshotWithMember({ includeMember: true }), { subject: root, predicate: DKG_ONTOLOGY.SCHEMA_NAME, object: '"Old"', graph: meta }]);
        running = refreshAfterApproval([
          ...publicSnapshotWithMember({ includeMember: true }),
          { subject: root, predicate: DKG_ONTOLOGY.SCHEMA_NAME, object: '"New 日本語 č"', graph: meta },
        ], acceptance, { store, onWarning: (...args) => { warnings.push(args); } });
        await Promise.race([waiting, running.then(result => {
          throw new Error(`Refresh ended before activation: ${JSON.stringify({ result, reads, warnings })}`);
        })]);
        const query = `SELECT ?g ?name WHERE { GRAPH ?g { <${root}> <${DKG_ONTOLOGY.SCHEMA_NAME}> ?name } }`;
        const engine = new DKGQueryEngine(store);
        // Even the raw adapter holds no unpublished triples. Caller dataset
        // rewrites and graph enumeration are not needed to hide the payload.
        expect((await engine.query(query)).bindings).toEqual([{ g: meta, name: '"Old"' }]);
        expect(await store.query(query)).toMatchObject({ type: 'bindings', bindings: [{ g: meta, name: '"Old"' }] });
        release();
        expect((await running).refreshed, JSON.stringify(warnings)).toBe(accepted);
        expect((await engine.query(query)).bindings).toEqual([{ g: meta, name: accepted ? '"New 日本語 č"' : '"Old"' }]);
        expect(await store.query(`ASK { GRAPH <${meta}> { <${root}> <${DKG_ONTOLOGY.RDF_TYPE}> <${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}> } }`)).toMatchObject({ type: 'boolean', value: true });
        expect((await store.listGraphs()).filter(graph => graph.startsWith(root))).toEqual([meta]);
      } finally { release(); await running; await store.dropGraph(meta); await store.close(); await endpoint?.close(); }
    });

    it('leaves the whole projection unchanged when the public authority stops holding before the atomic projection update', async () => {
      const store = new OxigraphStore();
      try {
        const metaGraph = contextGraphMetaGraphUri(contextGraphId);
        const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
        const delegation = `did:dkg:agent-delegation:${contextGraphId}:${memberAddress}`;
        // The current root already allows the member, through an older
        // delegatee than the snapshot names. A delegation written without the
        // root would move that live authorization on its own.
        await store.insert([
          { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${memberAddress}"`, graph: metaGraph },
          { subject: delegation, predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT, object: `"${memberAddress}"`, graph: metaGraph },
          { subject: delegation, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, object: '"old-peer"', graph: metaGraph },
        ]);
        const query = store.query.bind(store);
        const readProjection = async () => {
          const result = await query(`SELECT ?s ?p ?o WHERE { GRAPH <${metaGraph}> { ?s ?p ?o } }`);
          return result.type === 'bindings'
            ? result.bindings.map((row) => JSON.stringify(row)).sort()
            : [];
        };
        const before = await readProjection();
        expect(before).toHaveLength(3);

        let reads = 0;
        const acceptance = await publicAcceptance(() => ++reads < 3);
        const replacedSubjects: string[] = [];
        const replaceSubject = store.replaceSubject.bind(store);
        store.replaceSubject = async (graph, subject, quads, options) => {
          replacedSubjects.push(subject);
          return replaceSubject(graph, subject, quads, options);
        };
        const result = await refreshAfterApproval(
          publicSnapshotWithMember({ includeMember: true }),
          acceptance,
          { store },
        );
        expect(result.refreshed).toBe(false);
        expect(replacedSubjects).toEqual([]);
        expect(await readProjection()).toEqual(before);
      } finally {
        await store.close();
      }
    });

    it('does not install a private snapshot once the graph turns public during the fetch', async () => {
      let publicNow = false;
      const unproven = await resolveApprovedMemberAcceptanceDecision(
        memberProof,
        async () => (publicNow
          ? { kind: 'plaintext' as const }
          : { kind: 'unavailable' as const, reason: 'chain-access-policy-timeout' as const }),
      );
      expect(unproven.accessPolicy).toBe('unproven');
      // The authority read timed out at first, then resolves registered public
      // while the curator fetch is in flight.
      const result = await refreshAfterApproval(privateSnapshotWithMember(), unproven, {
        duringFetch: () => { publicNow = true; },
      });
      expect(result).toEqual({ refreshed: false, mutated: false });
    });

    it('rejects a public snapshot that does not yet prove the approved member', async () => {
      const result = await refreshAfterApproval(publicSnapshotWithMember({ includeMember: false }), 'public');
      expect(result.refreshed).toBe(false);
      expect(result.mutated).toBe(false);
    });
  });

  it('uses a trusted join-approved curator directly and bypasses the auth-probe cooldown', async () => {
    const contextGraphId = 'private/trusted-curator-bootstrap';
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const inserted = [{
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.RDF_TYPE,
      object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
      graph: metaGraph,
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
      object: '"private"',
      graph: metaGraph,
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_CREATOR,
      object: `did:dkg:agent:${CURATOR_PEER_ID}`,
      graph: metaGraph,
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_CURATOR,
      object: 'did:dkg:agent:0x0000000000000000000000000000000000000001',
      graph: metaGraph,
    }, {
      // The common response parser permits CG-prefixed graphs. The trusted
      // control-plane refresh must still discard data-plane content.
      subject: 'urn:payload',
      predicate: 'urn:value',
      object: 'unsafe',
      graph: `did:dkg:context-graph:${contextGraphId}/_shared_memory`,
    }];
    let resolved = false;
    let fetchPeer: string | undefined;
    let fetchDeadline: number | undefined;
    let forceFreshSession: boolean | undefined;
    let replacementUpdate = '';
    const agent = {
      // A recent auth-driven refresh would suppress a normal call.
      metaRefreshTimestamps: new Map([[contextGraphId, Date.now()]]),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      resolveCuratorPeerId: async () => {
        resolved = true;
        return 'wrong-peer';
      },
      node: {
        libp2p: {
          getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
        },
      },
      discovery: {},
      fetchSyncPages: async (...args: unknown[]) => {
        const peerId = args[1] as string;
        fetchPeer = peerId;
        fetchDeadline = args[6] as number;
        forceFreshSession = (args[7] as SyncPageFetchOptions | undefined)?.forceFreshSession;
        return {
          quads: inserted,
          checkpointKey: 'trusted-meta-checkpoint',
          resumedFromOffset: 0,
          completed: true,
        };
      },
      store: {
        atomicSparqlModify: true,
        insert: async () => { throw new Error('Unexpected staging write'); },
        update: async (sparql: string) => { replacementUpdate = sparql; },
        dropGraph: async () => undefined,
      },
      oversizeTombstoneLog: { record: noop },
      invalidateListContextGraphsCache: noop,
      contextGraphMetaProjection: { markDirty: noop },
      syncCheckpoints: new Map([['trusted-meta-checkpoint', 1]]),
      log: {
        warn: () => undefined,
        info: () => undefined,
      },
    };

    const refreshStartedAt = Date.now();
    const refreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );

    expect(refreshed).toBe(true);
    expect(resolved).toBe(false);
    expect(fetchPeer).toBe(CURATOR_PEER_ID);
    expect(fetchDeadline).toBeGreaterThanOrEqual(
      refreshStartedAt + SYNC_TOTAL_TIMEOUT_MS - 100,
    );
    expect(forceFreshSession).toBe(true);
    expect(replacementUpdate).toContain(inserted[0].subject);
    expect(replacementUpdate).toContain(inserted[0].predicate);
    expect(replacementUpdate).toContain(inserted[0].object);
    expect(replacementUpdate).toContain(`GRAPH <${metaGraph}>`);
    expect(replacementUpdate).not.toContain(inserted[4].graph);
    expect(agent.syncCheckpoints.has('trusted-meta-checkpoint')).toBe(false);
  });

  it('does not persist a partial curator metadata snapshot and resets its checkpoint', async () => {
    const contextGraphId = 'private/partial-curator-bootstrap';
    const checkpointKey = getSyncCheckpointKey(
      CURATOR_PEER_ID,
      contextGraphId,
      false,
      'meta',
    );
    let stored = false;
    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      node: {
        libp2p: {
          getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
        },
      },
      discovery: {},
      fetchSyncPages: async () => ({
        quads: [{
          subject: 'urn:cg',
          predicate: 'urn:allowedAgent',
          object: '0xpartial',
          graph: contextGraphMetaGraphUri(contextGraphId),
        }],
        checkpointKey,
        resumedFromOffset: 0,
        completed: false,
      }),
      insertSyncedQuadsAndInvalidateListCache: async () => {
        stored = true;
      },
      syncCheckpoints: new Map([[checkpointKey, 100]]),
      log: {
        warn: () => undefined,
        info: () => undefined,
      },
    };

    const refreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );

    expect(refreshed).toBe(false);
    expect(stored).toBe(false);
    expect(agent.syncCheckpoints.has(checkpointKey)).toBe(false);
  });

  it('rejects a completed resumed tail, clears it, then accepts a complete offset-zero snapshot', async () => {
    const contextGraphId = 'private/resumed-curator-bootstrap';
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const checkpointKey = getSyncCheckpointKey(
      CURATOR_PEER_ID,
      contextGraphId,
      false,
      'meta',
    );
    const firstPage = {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.RDF_TYPE,
      object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
      graph: metaGraph,
    };
    const definitionTail = [{
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
      object: '"private"',
      graph: metaGraph,
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_CREATOR,
      object: `did:dkg:agent:${CURATOR_PEER_ID}`,
      graph: metaGraph,
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_CURATOR,
      object: 'did:dkg:agent:0x0000000000000000000000000000000000000001',
      graph: metaGraph,
    }];
    const tailPage = {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
      object: '"0xmember"',
      graph: metaGraph,
    };
    let fetchCount = 0;
    const store = new OxigraphStore();
    const storedSnapshots: Quad[][] = [];
    const update = store.update.bind(store);
    store.update = async (sparql, options) => {
      await update(sparql, options);
      const result = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${metaGraph}> { ?s ?p ?o } }`);
      if (result.type !== 'bindings') throw new Error('Expected projection bindings');
      storedSnapshots.push(result.bindings.map(row => ({ subject: row.s!, predicate: row.p!, object: row.o!, graph: metaGraph })));
    };
    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      node: {
        libp2p: {
          getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
        },
      },
      discovery: {},
      fetchSyncPages: async () => {
        fetchCount += 1;
        if (fetchCount === 1) {
          // Model an already-running/coalesced fetch which captured the old
          // cursor before the trusted path deleted it and returned only page 2.
          return {
            quads: [tailPage],
            checkpointKey,
            resumedFromOffset: 1,
            completed: true,
          };
        }
        return {
          quads: [firstPage, ...definitionTail, tailPage],
          checkpointKey,
          resumedFromOffset: 0,
          completed: true,
        };
      },
      store,
      oversizeTombstoneLog: { record: noop },
      invalidateListContextGraphsCache: noop,
      contextGraphMetaProjection: { markDirty: noop },
      syncCheckpoints: new Map([[checkpointKey, 1]]),
      log: {
        warn: () => undefined,
        info: () => undefined,
      },
    };

    try {
    const firstRefresh = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );
    expect(firstRefresh).toBe(false);
    expect(storedSnapshots).toEqual([]);
    expect(agent.syncCheckpoints.has(checkpointKey)).toBe(false);

    const secondRefresh = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );
    expect(secondRefresh).toBe(true);
    expect(storedSnapshots).toHaveLength(1);
    expect(storedSnapshots[0]).toEqual(expect.arrayContaining([firstPage, ...definitionTail, tailPage]));
    expect(storedSnapshots[0]).toHaveLength(5);
    } finally { await store.close(); }
  });

  it('fails closed on an empty or incomplete definition instead of wiping existing control metadata', async () => {
    const contextGraphId = 'private/missing-authoritative-floor';
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const snapshots: Quad[][] = [[], [
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph: metaGraph },
      // Creator is a literal, not the IRI-shaped agent DID required by the
      // same authoritative-definition proof used by hasConfirmedMetaState.
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: '"did:dkg:agent:not-an-iri"', graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: 'did:dkg:agent:0x0000000000000000000000000000000000000001', graph: metaGraph },
    ]];
    let targetMutated = false;
    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      node: {
        libp2p: {
          getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
        },
      },
      discovery: {},
      fetchSyncPages: async () => ({
        quads: snapshots.shift() ?? [],
        checkpointKey: 'empty-authoritative-snapshot',
        resumedFromOffset: 0,
        completed: true,
      }),
      store: {
        atomicSparqlModify: true,
        insert: async () => { targetMutated = true; },
        update: async () => { targetMutated = true; },
        dropGraph: async () => { targetMutated = true; },
      },
      syncCheckpoints: new Map<string, number>(),
      log: { warn: noop, info: noop },
    };

    const emptyRefreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );
    const malformedRefreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );

    expect(emptyRefreshed).toBe(false);
    expect(malformedRefreshed).toBe(false);
    expect(targetMutated).toBe(false);
  });

  it('does not replace the target when oversize filtering would make the snapshot partial', async () => {
    const contextGraphId = 'private/oversize-authoritative-snapshot';
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const snapshot: Quad[] = [
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: `did:dkg:agent:${CURATOR_PEER_ID}`, graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: 'did:dkg:agent:0x0000000000000000000000000000000000000001', graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.SCHEMA_DESCRIPTION, object: `"${'x'.repeat(60_001)}"`, graph: metaGraph },
    ];
    let targetUpdates = 0;
    let recordedDrops = 0;
    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      node: {
        libp2p: {
          getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
        },
      },
      discovery: {},
      fetchSyncPages: async () => ({
        quads: snapshot,
        checkpointKey: 'oversize-authoritative-snapshot',
        resumedFromOffset: 0,
        completed: true,
      }),
      store: {
        atomicSparqlModify: true,
        insert: async () => undefined,
        update: async () => { targetUpdates += 1; },
        dropGraph: async () => undefined,
      },
      oversizeTombstoneLog: {
        record: (drops: unknown[]) => { recordedDrops += drops.length; },
      },
      invalidateListContextGraphsCache: noop,
      contextGraphMetaProjection: { markDirty: noop },
      syncCheckpoints: new Map<string, number>(),
      log: { warn: noop, info: noop },
    };

    const refreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );

    expect(refreshed).toBe(false);
    expect(recordedDrops).toBe(1);
    expect(targetUpdates).toBe(0);
  });

  it('atomically replaces stale curator ACL/delegation rows while retaining the local revocation tombstone', async () => {
    const contextGraphId = 'private/atomic-curator-projection';
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const staleCurator = 'did:dkg:agent:0x0000000000000000000000000000000000000001';
    const freshCurator = 'did:dkg:agent:0x0000000000000000000000000000000000000002';
    const staleAgent = '0x0000000000000000000000000000000000000011';
    const freshAgent = '0x0000000000000000000000000000000000000022';
    const concurrentRevokedAgent = '0x0000000000000000000000000000000000000044';
    const revokedAgent = '0x0000000000000000000000000000000000000033';
    const staleDelegation = `did:dkg:agent-delegation:${contextGraphId}:${staleAgent}`;
    const freshDelegation = `did:dkg:agent-delegation:${contextGraphId}:${freshAgent}`;
    const pendingJoinRequest = `did:dkg:join-request:${contextGraphId}:${freshAgent}`;
    const localDraftLifecycle = `urn:dkg:lifecycle:draft:${contextGraphId}:42`;
    const freshOnChainId = '105';
    const freshOnChainHash = `0x${'A'.repeat(64)}`;
    const store = new OxigraphStore();
    try {
      const replacedSubjects: string[] = [];
      let wholeProjectionUpdates = 0;
      const replaceSubject = store.replaceSubject.bind(store);
      const update = store.update.bind(store);
      store.replaceSubject = async (graph, subject, quads, options) => {
        replacedSubjects.push(subject);
        return replaceSubject(graph, subject, quads, options);
      };
      store.update = async (sparql, options) => {
        wholeProjectionUpdates += 1;
        return update(sparql, options);
      };
      await store.insert([
        { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
        { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: staleCurator, graph: metaGraph },
        { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${staleAgent}"`, graph: metaGraph },
        { subject: staleDelegation, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, object: '"stale-peer"', graph: metaGraph },
        { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_REVOKED_AGENT, object: `"${revokedAgent}"`, graph: metaGraph },
        { subject: pendingJoinRequest, predicate: 'https://dkg.network/ontology#requestStatus', object: '"pending"', graph: metaGraph },
        { subject: localDraftLifecycle, predicate: 'https://dkg.network/ontology#kaNumber', object: '"42"', graph: metaGraph },
      ]);
      const damagedDelegations = [
        DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER,
        DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY,
        DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT,
        DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT,
        DKG_ONTOLOGY.DKG_DELEGATION_AGENT,
      ].map((predicate, index) => ({
        subject: `${staleDelegation}-damaged-${index}`, predicate,
        object: '"partial"', graph: metaGraph,
      }));
      await store.insert(damagedDelegations.flatMap(quad => [quad, {
        ...quad, predicate: 'urn:delegation:extension', object: '"obsolete"',
      }]));
      const insert = store.insert.bind(store);
      store.update = async (sparql, options) => {
        wholeProjectionUpdates += 1;
        // Local changes while the replacement is awaiting its store admission
        // survive the selective server-side transaction.
        await insert([
          { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_REVOKED_AGENT, object: `"${concurrentRevokedAgent}"`, graph: metaGraph },
          { subject: 'urn:local:concurrent-ka', predicate: 'urn:local:version', object: '"3"', graph: metaGraph },
        ]);
        return update(sparql, options);
      };
      const freshSnapshot: Quad[] = [
        { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
        { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph: metaGraph },
        { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: `did:dkg:agent:${CURATOR_PEER_ID}`, graph: metaGraph },
        { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: freshCurator, graph: metaGraph },
        { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${freshAgent}"`, graph: metaGraph },
        { subject: contextGraphUri, predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`, object: `"${freshOnChainId}"`, graph: metaGraph },
        { subject: contextGraphUri, predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`, object: `"${freshOnChainHash}"`, graph: metaGraph },
        { subject: freshDelegation, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, object: '"fresh-peer"', graph: metaGraph },
      ];
      let invalidations = 0;
      let projectionInvalidations = 0;
      let persistedBindings = 0;
      const subscription: { onChainId?: string; onChainHash?: string } = {};
      const agent = {
        metaRefreshTimestamps: new Map<string, number>(),
        runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
        peerId: 'local-peer',
        node: {
          libp2p: {
            getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
          },
        },
        discovery: {},
        fetchSyncPages: async () => ({
          quads: freshSnapshot,
          checkpointKey: 'atomic-replacement-checkpoint',
          resumedFromOffset: 0,
          completed: true,
        }),
        store,
        oversizeTombstoneLog: { record: noop },
        invalidateListContextGraphsCache: () => { invalidations += 1; },
        contextGraphMetaProjection: { markDirty: () => { projectionInvalidations += 1; } },
        subscribedContextGraphs: new Map([[contextGraphId, subscription]]),
        bindSubscriptionOnChainId: (
          _localCgId: string,
          sub: { onChainId?: string },
          onChainId: string,
        ) => { sub.onChainId = onChainId; },
        recordCgWireId: (
          _localCgId: string,
          onChainHash: string | null,
        ) => { subscription.onChainHash = onChainHash ?? undefined; },
        persistContextGraphSubscription: () => { persistedBindings += 1; },
        syncCheckpoints: new Map<string, number>(),
        log: { warn: noop, info: noop },
      };

      const refreshed = await ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
        agent as never,
        contextGraphId,
        { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
      );
      expect(refreshed).toBe(true);

      const result = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${metaGraph}> { ?s ?p ?o } }`);
      expect(result.type).toBe('bindings');
      if (result.type !== 'bindings') throw new Error('expected bindings');
      const rows = result.bindings;
      expect(rows).toContainEqual({ s: contextGraphUri, p: DKG_ONTOLOGY.RDF_TYPE, o: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH });
      expect(rows).toContainEqual({
        s: contextGraphUri,
        p: DKG_ONTOLOGY.DKG_CURATOR,
        o: freshCurator,
      });
      expect(rows).toContainEqual({
        s: contextGraphUri,
        p: DKG_ONTOLOGY.DKG_REVOKED_AGENT,
        o: `"${revokedAgent}"`,
      });
      expect(rows).toContainEqual({ s: contextGraphUri, p: DKG_ONTOLOGY.DKG_REVOKED_AGENT, o: `"${concurrentRevokedAgent}"` });
      expect(rows).toContainEqual({ s: 'urn:local:concurrent-ka', p: 'urn:local:version', o: '"3"' });
      expect(rows.some((row) => row.o === staleCurator || row.o === `"${staleAgent}"`)).toBe(false);
      expect(rows.some((row) => row.s === staleDelegation)).toBe(false);
      for (const quad of damagedDelegations) expect(rows.some(row => row.s === quad.subject)).toBe(false);
      expect(rows.some((row) => row.s === freshDelegation && row.o === '"fresh-peer"')).toBe(true);
      expect(rows).toContainEqual({
        s: pendingJoinRequest,
        p: 'https://dkg.network/ontology#requestStatus',
        o: '"pending"',
      });
      expect(rows).toContainEqual({
        s: localDraftLifecycle,
        p: 'https://dkg.network/ontology#kaNumber',
        o: '"42"',
      });
      expect(replacedSubjects).toEqual([]);
      expect(wholeProjectionUpdates).toBe(1);
      expect(invalidations).toBe(2);
      expect(projectionInvalidations).toBe(2);
      expect(subscription).toEqual({
        onChainId: freshOnChainId,
        onChainHash: freshOnChainHash.toLowerCase(),
      });
      expect(persistedBindings).toBe(1);
    } finally {
      await store.close();
    }
  });

  it.each([
    {
      boundary: 'before atomic commit',
      failure: 'before',
      expectedAgent: 'stale',
      rejectedAgent: 'fresh',
    },
    {
      boundary: 'after atomic commit',
      failure: 'after',
      expectedAgent: 'fresh',
      rejectedAgent: 'stale',
    },
  ] as const)('keeps delegated authorization fail closed across $boundary failure', async ({
    failure,
    expectedAgent,
    rejectedAgent,
  }) => {
    const contextGraphId = `private/partial-curator-replacement-${failure}`;
    const [staleWallet, freshWallet] = [ethers.Wallet.createRandom(), ethers.Wallet.createRandom()];
    const [staleAgent, freshAgent] = [staleWallet.address.toLowerCase(), freshWallet.address.toLowerCase()];
    const stalePeer = '12D3KooWStaleDelegationPeer';
    const freshPeer = '12D3KooWFreshDelegationPeer';
    const nowMs = Date.now();
    const store = new OxigraphStore();
    try {
      await store.insert([
        ...authoritativePrivateMetaQuads(contextGraphId),
        ...activeMemberMetaQuads(
          contextGraphId,
          staleAgent,
          stalePeer,
          '0x00000000000000000000000000000000000000a1',
          nowMs,
        ),
        ...await signedDelegationQuads(contextGraphId, staleWallet, { peerId: stalePeer }),
      ]);
      const freshSnapshot: Quad[] = [
        ...authoritativePrivateMetaQuads(contextGraphId),
        ...activeMemberMetaQuads(
          contextGraphId,
          freshAgent,
          freshPeer,
          '0x00000000000000000000000000000000000000a2',
          nowMs,
        ),
        ...await signedDelegationQuads(contextGraphId, freshWallet, { peerId: freshPeer }),
      ];
      const projection = new ContextGraphMetaProjection(store);
      const readAllowedPeers = () => WorkspaceCryptoMethods.prototype
        .getContextGraphAllowedDelegateePeers.call({
          chain: { deploymentId: TEST_DEPLOYMENT },
          getCgMeta: (id: string, options?: { signal?: AbortSignal }) => projection.get(
            id,
            options?.signal === undefined ? {} : { signal: options.signal },
          ),
        } as never, contextGraphId);
      expect(await readAllowedPeers()).toEqual(new Map([[staleAgent, [stalePeer]]]));

      const originalUpdate = store.update.bind(store);
      store.update = async (sparql, options) => {
        if (failure === 'after') await originalUpdate(sparql, options);
        throw new Error(`simulated ${failure}-commit replacement failure`);
      };
      let listInvalidations = 0;
      const agent = {
        metaRefreshTimestamps: new Map<string, number>(),
        runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
        peerId: 'local-peer',
        node: {
          libp2p: {
            getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
          },
        },
        discovery: {},
        fetchSyncPages: async () => ({
          quads: freshSnapshot,
          checkpointKey: `partial-curator-replacement-${failure}`,
          resumedFromOffset: 0,
          completed: true,
        }),
        store,
        oversizeTombstoneLog: { record: noop },
        invalidateListContextGraphsCache: () => { listInvalidations += 1; },
        contextGraphMetaProjection: projection,
        syncCheckpoints: new Map<string, number>(),
        log: { warn: noop, info: noop },
      };

      await expect(ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
        agent as never,
        contextGraphId,
        { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
      )).resolves.toBe(false);

      const allowedPeers = await readAllowedPeers();
      const expectedAddress = expectedAgent === 'fresh' ? freshAgent : staleAgent;
      const expectedPeer = expectedAgent === 'fresh' ? freshPeer : stalePeer;
      const rejectedAddress = rejectedAgent === 'fresh' ? freshAgent : staleAgent;
      expect(allowedPeers).toEqual(new Map([[expectedAddress, [expectedPeer]]]));
      expect(allowedPeers.has(rejectedAddress)).toBe(false);
      expect(listInvalidations).toBe(2);
    } finally {
      await store.close();
    }
  });

  it('invalidates auth projections when a replacement commits before its store wrapper throws', async () => {
    const contextGraphId = 'private/post-mutation-marker-failure';
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const snapshot: Quad[] = [
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: `did:dkg:agent:${CURATOR_PEER_ID}`, graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: 'did:dkg:agent:0x0000000000000000000000000000000000000001', graph: metaGraph },
    ];
    let targetCommitted = false;
    let listInvalidations = 0;
    let projectionInvalidations = 0;
    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      node: {
        libp2p: {
          getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
        },
      },
      discovery: {},
      fetchSyncPages: async () => ({
        quads: snapshot,
        checkpointKey: 'post-mutation-marker-failure',
        resumedFromOffset: 0,
        completed: true,
      }),
      store: {
        atomicSparqlModify: true,
        insert: async () => undefined,
        update: async () => {
          // Model ChangelogStore.update: inner SPARQL committed, then the
          // post-mutation marker append failed and surfaced an exception.
          targetCommitted = true;
          throw new Error('post-mutation marker append failed');
        },
        dropGraph: async () => { throw new Error('Unexpected scratch cleanup'); },
      },
      oversizeTombstoneLog: { record: noop },
      invalidateListContextGraphsCache: () => { listInvalidations += 1; },
      contextGraphMetaProjection: { markDirty: () => { projectionInvalidations += 1; } },
      syncCheckpoints: new Map<string, number>(),
      log: { warn: noop, info: noop },
    };

    const refresh = ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );

    const refreshed = await refresh;
    expect(targetCommitted).toBe(true);
    expect(listInvalidations).toBe(2);
    expect(projectionInvalidations).toBe(2);
    expect(refreshed).toBe(false);
  });

  it('queues one trailing generation for concurrent forced refresh followers', async () => {
    const contextGraphId = 'private/single-flight-meta-refresh';
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const snapshot: Quad[] = [
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: `did:dkg:agent:${CURATOR_PEER_ID}`, graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: 'did:dkg:agent:0x0000000000000000000000000000000000000001', graph: metaGraph },
    ];
    let releaseFetch!: () => void;
    const fetchGate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    let fetches = 0;
    let replacements = 0;
    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      node: {
        libp2p: {
          getConnections: () => [{ remotePeer: { toString: () => CURATOR_PEER_ID } }],
        },
      },
      discovery: {},
      fetchSyncPages: async () => {
        fetches += 1;
        await fetchGate;
        return {
          quads: snapshot,
          checkpointKey: 'single-flight-checkpoint',
          resumedFromOffset: 0,
          completed: true,
        };
      },
      store: {
        atomicSparqlModify: true,
        insert: async () => undefined,
        update: async () => { replacements += 1; },
        dropGraph: async () => undefined,
      },
      oversizeTombstoneLog: { record: noop },
      invalidateListContextGraphsCache: noop,
      contextGraphMetaProjection: { markDirty: noop },
      syncCheckpoints: new Map<string, number>(),
      log: { warn: noop, info: noop },
    };

    const first = ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );
    const second = ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );
    const third = ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );
    expect(fetches).toBe(1);
    releaseFetch();
    await expect(Promise.all([first, second, third])).resolves.toEqual([true, true, true]);
    expect(fetches).toBe(2);
    expect(replacements).toBe(2);
  });

  it('serializes different curator sources that replace the same metadata graph', async () => {
    const secondCuratorPeerId = '12D3KooWSecondCuratorSourceForOrdering';
    const contextGraphId = 'private/cross-source-meta-refresh';
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    const fetchOrder: string[] = [];
    let activeFetches = 0;
    let peakFetches = 0;
    let replacements = 0;
    const agent = {
      metaRefreshTimestamps: new Map<string, number>(),
      runContextGraphSyncWithBackpressure: runDirectlyWithBackpressure,
      peerId: 'local-peer',
      node: {
        libp2p: {
          getConnections: () => [CURATOR_PEER_ID, secondCuratorPeerId]
            .map((peerId) => ({ remotePeer: { toString: () => peerId } })),
        },
      },
      discovery: {},
      fetchSyncPages: async (...args: unknown[]) => {
        const source = args[1] as string;
        fetchOrder.push(source);
        activeFetches += 1;
        peakFetches = Math.max(peakFetches, activeFetches);
        if (source === CURATOR_PEER_ID) await firstGate;
        activeFetches -= 1;
        return {
          quads: [
            { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
            { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"private"', graph: metaGraph },
            { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: `did:dkg:agent:${source}`, graph: metaGraph },
            { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: 'did:dkg:agent:0x0000000000000000000000000000000000000001', graph: metaGraph },
          ],
          checkpointKey: `cross-source-${source}`,
          resumedFromOffset: 0,
          completed: true,
        };
      },
      store: {
        atomicSparqlModify: true,
        insert: async () => undefined,
        update: async () => { replacements += 1; },
        dropGraph: async () => undefined,
      },
      oversizeTombstoneLog: { record: noop },
      invalidateListContextGraphsCache: noop,
      contextGraphMetaProjection: { markDirty: noop },
      syncCheckpoints: new Map<string, number>(),
      log: { warn: noop, info: noop },
    };

    const first = ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: CURATOR_PEER_ID, force: true },
    );
    // A different source must serialize even for a non-force auth refresh;
    // coalescing it onto source A would return the wrong authority snapshot.
    const second = ContextGraphResolveMethods.prototype.refreshMetaFromCurator.call(
      agent as never,
      contextGraphId,
      { trustedCuratorPeerId: secondCuratorPeerId },
    );
    expect(fetchOrder).toEqual([CURATOR_PEER_ID]);
    releaseFirst();

    await expect(Promise.all([first, second])).resolves.toEqual([true, true]);
    expect(fetchOrder).toEqual([CURATOR_PEER_ID, secondCuratorPeerId]);
    expect(peakFetches).toBe(1);
    expect(replacements).toBe(2);
  });

  it('forceFreshSession discards an unfinished offset-zero responder token', async () => {
    const checkpointStore = new MemorySyncCheckpointStore();
    const contextGraphId = 'private/fresh-responder-session';
    const observedFirstRound: Array<{ offset: number; sessionId?: string }> = [];
    let firstSendCount = 0;
    const common = {
      ctx: operationContext(),
      remotePeerId: CURATOR_PEER_ID,
      contextGraphId,
      includeSharedMemory: false,
      phase: 'meta' as const,
      graphUri: contextGraphMetaGraphUri(contextGraphId),
      deadline: Date.now() + 60_000,
      syncPageTimeoutMs: 5_000,
      syncRouterAttempts: 1,
      syncPageRetryAttempts: 1,
      syncPageSize: 1,
      syncDeniedResponse: '#DENIED',
      debugSyncProgress: false,
      protocolSync: '/dkg/10.0.2/sync',
      checkpointStore,
      parseAndFilter: async () => ({ quads: [], totalQuads: 1 }),
      logWarn: noop,
      logInfo: noop,
      logDebug: noop,
    };

    await expect(fetchSyncPages({
      ...common,
      buildSyncRequest: async (
        _contextGraphId,
        offset,
        _limit,
        _includeSharedMemory,
        _remotePeerId,
        _phase,
        _snapshotRef,
        _sinceBatchId,
        sessionId,
      ) => {
        observedFirstRound.push({ offset, sessionId });
        return new TextEncoder().encode('request');
      },
      send: async () => {
        firstSendCount += 1;
        if (firstSendCount === 1) return new TextEncoder().encode('one-row');
        throw new Error('connection dropped after page one');
      },
    })).rejects.toThrow('connection dropped after page one');

    let freshOffset = -1;
    let freshSessionId: string | undefined;
    const result = await fetchSyncPages({
      ...common,
      forceFreshSession: true,
      buildSyncRequest: async (
        _contextGraphId,
        offset,
        _limit,
        _includeSharedMemory,
        _remotePeerId,
        _phase,
        _snapshotRef,
        _sinceBatchId,
        sessionId,
      ) => {
        freshOffset = offset;
        freshSessionId = sessionId;
        return new TextEncoder().encode('request');
      },
      send: async () => new Uint8Array(),
    });

    expect(observedFirstRound[0]?.sessionId).toBeTruthy();
    expect(freshOffset).toBe(0);
    expect(freshSessionId).toBeTruthy();
    expect(freshSessionId).not.toBe(observedFirstRound[0]?.sessionId);
    expect(result.resumedFromOffset).toBe(0);
  });

  it('uses the join-approved peer only as a bootstrap fallback to authoritative curator metadata', async () => {
    const contextGraphId = 'private/curator-route-transition';
    const bootstrapPeer = 'peer-from-join-approval';
    const authoritativePeer = 'peer-from-authoritative-meta';
    const preferredSyncPeers = new Map([[contextGraphId, bootstrapPeer]]);
    const declaredFacts = {
      // A complete canonical definition, in the shape the projection produces:
      // each declared fact appears as the scalar AND in its array.
      declared: true,
      accessPolicy: 'private',
      curator: 'did:dkg:agent:0x0000000000000000000000000000000000000abc',
      curators: ['did:dkg:agent:0x0000000000000000000000000000000000000abc'],
      creator: `did:dkg:agent:${authoritativePeer}`,
      creators: [`did:dkg:agent:${authoritativePeer}`],
    };
    const agent = {
      preferredSyncPeers,
      getCgMeta: async () => declaredFacts,
      // The Context Graph declares this curator→peer binding in its OWN `_meta`,
      // which is what makes it authoritative rather than merely rankable (#2006).
      getOwnCgMetaFacts: async () => declaredFacts,
      discovery: {
        findAgents: async () => {
          throw new Error('creator metadata should resolve the curator peer');
        },
      },
    };

    const resolved = await ContextGraphResolveMethods.prototype.resolveCuratorPeerId.call(
      agent as never,
      contextGraphId,
    );
    expect(resolved).toBe(authoritativePeer);
    expect(preferredSyncPeers.has(contextGraphId)).toBe(false);

    // The same resolution through the lifecycle entry points, against the real
    // metadata rather than a stubbed curator: the join-approved peer ranks only
    // until `_meta` names someone. The declared answer then wins the RANKING —
    // but it confers no authority, because `_meta` identifies the graph that
    // holds the rows, not the writer that supplied them.
    const lifecycleAgent = {
      ...agent,
      preferredSyncPeers: new Map([[contextGraphId, bootstrapPeer]]),
    };
    expect(await LifecycleSyncMethods.prototype.resolvePreferredSyncPeerId
      .call(lifecycleAgent as never, contextGraphId)).toBe(authoritativePeer);
    expect(await LifecycleSyncMethods.prototype.resolveAuthoritativeSyncPeerId
      .call(lifecycleAgent as never, contextGraphId)).toBeUndefined();
  });
});
