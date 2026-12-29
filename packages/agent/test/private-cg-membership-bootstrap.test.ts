import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  DKGEvent,
  DKG_ONTOLOGY,
  PROTOCOL_JOIN_REQUEST,
} from '@origintrail-official/dkg-core';
import { agentFromPrivateKey, DKGAgent } from '../src/index.js';
import { signAgentDelegation, type SignedAgentDelegation } from '../src/auth/agent-delegation.js';
import { joinDelegationScope } from '../src/dkg-agent-helpers.js';
import {
  resolveApprovedMemberAcceptanceDecision,
  unprovenApprovedMemberAcceptance,
  type ApprovedMemberAcceptance,
} from '../src/internal/context-graph-authority/approved-member-acceptance.js';
import { confirmContextGraphMetadataV1 } from '../src/context-graph-meta-confirmation.js';

/** A public acceptance, built the only way one can be: through the resolver. */
function publicAcceptanceFor(
  proof: { approvedAgentAddress: string; expectedDelegateePeerId: string },
  isPublicNow: () => boolean = () => true,
): Promise<ApprovedMemberAcceptance> {
  return resolveApprovedMemberAcceptanceDecision(proof, async () => (isPublicNow()
    ? { kind: 'plaintext' as const }
    : { kind: 'private-roster' as const, participantAgents: [] }));
}
import { WorkspaceCryptoMethods } from '../src/dkg-agent-crypto.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { automaticJoinRequest } from '../src/requester-join-policy.js';

type JoinRequestHandler = (data: Uint8Array, peerId: string) => Promise<Uint8Array>;

const encoder = new TextEncoder();
const decoder = new TextDecoder();

async function createAgent(
  name: string,
  dataDir?: string,
): Promise<{ agent: DKGAgent; chain: MockChainAdapter }> {
  const chain = new MockChainAdapter();
  const agent = await DKGAgent.create({
    name,
    listenHost: '127.0.0.1',
    listenPort: 0,
    skills: [],
    chainAdapter: chain,
    dataDir,
  });
  await agent.start();
  // Most tests in this file isolate join state from discovery. Keep the new
  // pre-send recovery dial immediate; dedicated connection tests override it.
  (agent as any).peerResolver.connect = vi.fn().mockRejectedValue(
    new Error('test curator route unavailable'),
  );
  // Edge nodes backed by the generic mock adapter have no operational-wallet
  // key to auto-promote into a default agent. Install a real custodial agent
  // explicitly so authenticated bootstrap requests exercise the production
  // agent-signing fallback.
  const local = agentFromPrivateKey(ethers.Wallet.createRandom().privateKey, `${name}-agent`);
  (agent as any).localAgents.set(local.agentAddress, local);
  (agent as any).defaultAgentAddress = local.agentAddress;
  return { agent, chain };
}

function joinRequestHandler(agent: DKGAgent): JoinRequestHandler {
  const handlers = (agent as any).messenger.handlers as Map<string, JoinRequestHandler>;
  const handler = handlers.get(PROTOCOL_JOIN_REQUEST);
  if (!handler) throw new Error('join-request handler was not registered');
  return handler;
}

describe('private CG membership bootstrap recovery', () => {
  let agent: DKGAgent | undefined;
  const temporaryDirectories: string[] = [];

  afterEach(async () => {
    await agent?.stop().catch(() => {});
    agent = undefined;
    await Promise.all(temporaryDirectories.splice(0).map(
      (directory) => rm(directory, { recursive: true, force: true }),
    ));
  });

  it('authenticates non-catalog sync while authoritative metadata is unconfirmed despite stale synced flags', async () => {
    ({ agent } = await createAgent('PrivateBootstrapAuth'));
    const contextGraphId = 'private-bootstrap-stale-sync';

    // Reproduce the persisted contradiction produced by a clean-empty reply
    // from an unrelated peer before the curator is reachable.
    (agent as any).subscribedContextGraphs.set(contextGraphId, {
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
    });
    // With no local `_meta`, the legacy policy probe reports public. The
    // subscription's unconfirmed metadata state must still force auth.
    (agent as any).isPrivateContextGraph = async () => false;

    const bytes = await (agent as any).buildSyncRequest(
      contextGraphId,
      0,
      100,
      false,
      '12D3KooWPrivateBootstrapResponder',
      'meta',
    );
    const request = JSON.parse(decoder.decode(bytes));

    expect(request).toMatchObject({
      contextGraphId,
      requesterPeerId: agent.peerId,
      targetPeerId: '12D3KooWPrivateBootstrapResponder',
      phase: 'meta',
    });
    expect(request.requesterAgentAddress?.toLowerCase()).toBe(
      agent.getDefaultAgentAddress()?.toLowerCase(),
    );
    expect(request.requesterSignatureR).toMatch(/^0x[0-9a-f]+$/i);
    expect(request.requesterSignatureVS).toMatch(/^0x[0-9a-f]+$/i);

    // A live proof read failure also fails closed to a signed envelope rather
    // than aborting sync or falling back to the public pipe encoding.
    (agent as any).subscribedContextGraphs.set(contextGraphId, {
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: true,
    });
    (agent as any).hasConfirmedMetaState = async () => {
      throw new Error('simulated store read failure');
    };
    const retry = await (agent as any).buildSyncRequest(
      contextGraphId,
      0,
      100,
      false,
      '12D3KooWPrivateBootstrapResponder',
      'meta',
    );
    expect(JSON.parse(decoder.decode(retry)).requesterSignatureR).toBeTruthy();

    // The policy probe itself is also fail-closed. Store uncertainty must not
    // abort the recovery request before the live-meta guard is reached.
    (agent as any).isPrivateContextGraph = async () => {
      throw new Error('simulated policy read failure');
    };
    const policyRetry = await (agent as any).buildSyncRequest(
      contextGraphId,
      0,
      100,
      false,
      '12D3KooWPrivateBootstrapResponder',
      'data',
    );
    expect(JSON.parse(decoder.decode(policyRetry)).requesterSignatureR).toBeTruthy();

    // The deliberately public catalog facet stays open even during bootstrap.
    const catalog = await (agent as any).buildSyncRequest(
      contextGraphId,
      0,
      100,
      false,
      '12D3KooWPrivateBootstrapResponder',
      'catalog',
    );
    expect(decoder.decode(catalog)).toBe(`${contextGraphId}|0|100|catalog`);
  });

  it('does not accept an unregistered local shadow during an approved metadata bootstrap', async () => {
    ({ agent } = await createAgent('PrivateBootstrapShadow'));
    const contextGraphId = 'private/bootstrap/unregistered-shadow';

    // This is the exact legacy --save/restart shadow: an ontology declaration,
    // a lone registrationStatus="unregistered" `_meta` marker, and persisted
    // completion flags despite never hearing from the graph's curator.
    await agent.ensureContextGraphLocal({
      id: contextGraphId,
      name: 'Private bootstrap unregistered shadow',
    });
    (agent as any).localApprovedAgentByCG.set(
      contextGraphId,
      agent.getDefaultAgentAddress()?.toLowerCase(),
    );
    expect((agent as any).subscribedContextGraphs.get(contextGraphId)).toMatchObject({
      synced: true,
      metaSynced: true,
    });
    expect(await (agent as any).hasConfirmedMetaState(contextGraphId)).toBe(false);

    const bytes = await (agent as any).buildSyncRequest(
      contextGraphId,
      0,
      100,
      false,
      '12D3KooWPrivateBootstrapResponder',
      'meta',
    );
    const request = JSON.parse(decoder.decode(bytes));
    expect(request.contextGraphId).toBe(contextGraphId);
    expect(request.requesterPeerId).toBe(agent.peerId);
    expect(request.requesterSignatureR).toBeTruthy();
  });

  it('does not treat incidental pending-approval provenance as authoritative metadata', async () => {
    ({ agent } = await createAgent('PrivateBootstrapIncidentalMeta'));
    const contextGraphId = 'private/bootstrap/incidental-meta';
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);

    await agent.ensureContextGraphLocal({
      id: contextGraphId,
      name: 'Private bootstrap incidental metadata',
    });
    (agent as any).localApprovedAgentByCG.set(
      contextGraphId,
      agent.getDefaultAgentAddress()?.toLowerCase(),
    );
    await (agent as any).store.insert([{
      subject: `${contextGraphUri}/join-approval`,
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
      object: `"${agent.getDefaultAgentAddress()}"`,
      graph: contextGraphMetaGraphUri(contextGraphId),
    }]);

    expect(await (agent as any).hasConfirmedMetaState(contextGraphId)).toBe(false);
  });

  it('accepts an explicit public root definition without a member delegation even when publishers are allowlisted', async () => {
    ({ agent } = await createAgent('PublicBootstrapAuthoritativeMeta'));
    const contextGraphId = '0x00a9D0dcab936a418ffEbc734476C91D4027d359/balkan-places-to-visit';
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    await (agent as any).store.insert([{
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.RDF_TYPE,
      object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
      graph: contextGraphMetaGraphUri(contextGraphId),
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
      object: '"public"',
      graph: contextGraphMetaGraphUri(contextGraphId),
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
      object: '"0x1111111111111111111111111111111111111111"',
      graph: contextGraphMetaGraphUri(contextGraphId),
    }]);

    expect(await (agent as any).hasConfirmedMetaState(contextGraphId)).toBe(true);
    expect(await agent.isPrivateContextGraph(contextGraphId)).toBe(false);
    expect(await (agent as any).canUseSharedMemoryForContextGraph(contextGraphId)).toBe(true);
  });

  it('completes a public join bootstrap only once the approved member proof is stored (#2831 review)', async () => {
    ({ agent } = await createAgent('PublicJoinApprovedMemberProof'));
    const contextGraphId = '0x00a9D0dcab936a418ffEbc734476C91D4027d359/public-join-member-proof';
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const member = '0x00000000000000000000000000000000000000a1';
    (agent as any).localApprovedAgentByCG.set(contextGraphId, member);
    // The public declaration a member already holds from the RFC-64 bootstrap
    // before it joins: enough for reads, not for completing the join.
    await (agent as any).store.insert([
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"public"', graph: metaGraph },
    ]);
    const proof = { approvedAgentAddress: member, expectedDelegateePeerId: agent!.peerId };
    const publicAcceptance = await publicAcceptanceFor(proof);
    expect(await (agent as any).hasConfirmedMetaState(contextGraphId)).toBe(true);
    expect(await (agent as any).hasConfirmedApprovedMemberMetaState(contextGraphId, publicAcceptance))
      .toBe(false);

    const delegation = `did:dkg:agent-delegation:${contextGraphId}:${member}`;
    await (agent as any).store.insert([
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${member}"`, graph: metaGraph },
      { subject: delegation, predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT, object: `"${member}"`, graph: metaGraph },
      { subject: delegation, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, object: `"${agent!.peerId}"`, graph: metaGraph },
      { subject: delegation, predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, object: `"${Date.now() - 60_000}"`, graph: metaGraph },
    ]);
    expect(await (agent as any).hasConfirmedApprovedMemberMetaState(contextGraphId, publicAcceptance))
      .toBe(true);
    // Stored triples never authenticate the policy: without an authenticated
    // public decision the same syntactically valid public member snapshot
    // must not complete the join, or a peer could downgrade a private graph.
    expect(await (agent as any).hasConfirmedApprovedMemberMetaState(
      contextGraphId,
      unprovenApprovedMemberAcceptance(proof),
    )).toBe(false);
  });

  it('confirms nothing for join completion when the approval binding is missing (#2831 review)', async () => {
    ({ agent } = await createAgent('PublicJoinMissingApprovalBinding'));
    const contextGraphId = '0x00a9D0dcab936a418ffEbc734476C91D4027d359/public-join-missing-binding';
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const metaGraph = contextGraphMetaGraphUri(contextGraphId);
    const member = '0x00000000000000000000000000000000000000a1';
    const delegation = `did:dkg:agent-delegation:${contextGraphId}:${member}`;
    // A complete public definition with this member's allowlist entry and
    // delegation, but a lifecycle race left no approval binding: the stored
    // proof alone must not complete a join this node no longer holds.
    await (agent as any).store.insert([
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: '"public"', graph: metaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT, object: `"${member}"`, graph: metaGraph },
      { subject: delegation, predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT, object: `"${member}"`, graph: metaGraph },
      { subject: delegation, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, object: `"${agent!.peerId}"`, graph: metaGraph },
      { subject: delegation, predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, object: `"${Date.now() - 60_000}"`, graph: metaGraph },
    ]);
    const acceptance = await publicAcceptanceFor(
      { approvedAgentAddress: member, expectedDelegateePeerId: agent!.peerId },
    );
    expect((agent as any).localApprovedAgentByCG.has(contextGraphId)).toBe(false);

    expect(await (agent as any).hasConfirmedMetaState(contextGraphId)).toBe(true);
    expect(await (agent as any).hasConfirmedApprovedMemberMetaState(contextGraphId, acceptance)).toBe(false);
    // A binding for another agent is no better.
    (agent as any).localApprovedAgentByCG.set(contextGraphId, '0x00000000000000000000000000000000000000b2');
    expect(await (agent as any).hasConfirmedApprovedMemberMetaState(contextGraphId, acceptance)).toBe(false);
    // With the binding the acceptance names, the same stored proof confirms.
    (agent as any).localApprovedAgentByCG.set(contextGraphId, member);
    expect(await (agent as any).hasConfirmedApprovedMemberMetaState(contextGraphId, acceptance)).toBe(true);
  });

  it('keeps the post-approval bootstrap pending while the curator snapshot does not prove the member (#2831 review)', async () => {
    const contextGraphId = '0x00a9D0dcab936a418ffEbc734476C91D4027d359/public-join-stale-snapshot';
    const curatorPeerId = '12D3KooWCuratorOfPublicJoinStaleSnapshot';
    let memberProofStored = false;
    const acceptance = await publicAcceptanceFor({
      approvedAgentAddress: '0x00000000000000000000000000000000000000a1',
      expectedDelegateePeerId: '12D3KooWMemberOfPublicJoinStaleSnapshot',
    });
    const agentLike = {
      localApprovedAgentByCG: new Map([[contextGraphId, '0x00000000000000000000000000000000000000a1']]),
      peerId: '12D3KooWMemberOfPublicJoinStaleSnapshot',
      chain: {},
      networkAdmissionCoordinator: { ensureAdmitted: async () => true },
      ensurePeerConnected: async () => undefined,
      node: { libp2p: { getConnections: () => [{ remotePeer: { toString: () => curatorPeerId } }] } },
      // The curator snapshot is stale: it does not list this member yet.
      refreshMetaFromCurator: vi.fn(async () => false),
      runCatchupOverPeers: vi.fn(async () => ({
        dataSynced: 1,
        sharedMemorySynced: 0,
        peersSucceeded: 1,
        denied: false,
        sharedMemoryCompletedCleanly: true,
      })),
      // The pre-join public declaration confirms ordinary reads.
      hasConfirmedMetaState: vi.fn(async () => true),
      hasConfirmedApprovedMemberMetaState: vi.fn(async () => memberProofStored),
      resolveApprovedMemberAcceptance: vi.fn(async () => acceptance),
      refreshMetaSyncedFlags: vi.fn(async () => undefined),
      syncContextGraphFromConnectedPeers: vi.fn(async () => undefined),
      log: { info: vi.fn(), warn: vi.fn() },
    };
    const runBootstrap = () => LifecycleSyncMethods.prototype.runImmediatePostApprovalSync.call(
      agentLike as never,
      contextGraphId,
      curatorPeerId,
    );

    await runBootstrap();
    expect(agentLike.refreshMetaSyncedFlags).not.toHaveBeenCalled();
    expect(agentLike.syncContextGraphFromConnectedPeers).toHaveBeenCalledTimes(1);
    // Completion is judged only by the approved-member confirmation, with the
    // very acceptance the snapshot refresh was given.
    expect(agentLike.hasConfirmedApprovedMemberMetaState).toHaveBeenCalledWith(contextGraphId, acceptance);
    expect(agentLike.hasConfirmedMetaState).not.toHaveBeenCalled();
    expect(agentLike.refreshMetaFromCurator).toHaveBeenCalledWith(contextGraphId, expect.objectContaining({
      approvedMember: acceptance,
    }));

    // Once a refresh stores the member's delegation, the bootstrap completes.
    agentLike.refreshMetaFromCurator.mockImplementation(async () => {
      memberProofStored = true;
      return true;
    });
    agentLike.syncContextGraphFromConnectedPeers.mockClear();
    await runBootstrap();
    expect(agentLike.refreshMetaSyncedFlags).toHaveBeenCalledTimes(1);
    expect(agentLike.syncContextGraphFromConnectedPeers).not.toHaveBeenCalled();
  });

  describe('join completion admits exactly the definition its acceptance allows (#2831 review)', () => {
    const contextGraphId = '0x00a9D0dcab936a418ffEbc734476C91D4027d359/join-completion-definition';
    const member = '0x00000000000000000000000000000000000000a1';
    const proof = { approvedAgentAddress: member, expectedDelegateePeerId: '12D3KooWJoinCompletionPeer' };
    // Every stored-definition query answers yes; the sources show which
    // definition the confirmation was willing to accept.
    function confirmationWith(
      answer = true,
      duringQuery: (binding: Map<string, string>) => void = () => undefined,
    ) {
      const sources: string[] = [];
      const binding = new Map([[contextGraphId, member]]);
      const dependencies = {
        chain: {},
        resolveActivePublicChainProof: async () => ({ state: 'unknown' as const }),
        isPrivateContextGraph: async () => false,
        localApprovedAgentByContextGraph: binding,
        peerId: '12D3KooWJoinCompletionPeer',
        store: {
          query: async (_sparql: string, options?: { source?: string }) => {
            sources.push(options?.source ?? '');
            duringQuery(binding);
            return { type: 'boolean' as const, value: answer };
          },
        },
        subscriptions: new Map(),
      };
      return {
        sources,
        binding,
        confirm: (acceptance: ApprovedMemberAcceptance) => confirmContextGraphMetadataV1(
          dependencies as never,
          contextGraphId,
          { purpose: 'approved-member', acceptance },
        ),
      };
    }

    it('confirms a public acceptance only from the public definition', async () => {
      const { sources, confirm } = confirmationWith();
      await expect(confirm(await publicAcceptanceFor(proof))).resolves.toBe(true);
      expect(sources).toEqual(['agent.contextGraph.confirmedMeta.approvedMember.publicDefinition']);
    });

    it('confirms an unproven acceptance only from the complete private definition', async () => {
      const { sources, confirm } = confirmationWith();
      await expect(confirm(unprovenApprovedMemberAcceptance(proof))).resolves.toBe(true);
      expect(sources).toEqual(['agent.contextGraph.confirmedMeta.approvedMember.privateDefinition']);
    });

    it('confirms nothing for an unproven acceptance once the graph turned public', async () => {
      let publicNow = false;
      const acceptance = await publicAcceptanceFor(proof, () => publicNow);
      expect(acceptance.accessPolicy).toBe('unproven');
      const { confirm } = confirmationWith();
      publicNow = true;
      await expect(confirm(acceptance)).resolves.toBe(false);
    });

    it('confirms nothing once the public authority no longer holds', async () => {
      let publicNow = true;
      const acceptance = await publicAcceptanceFor(proof, () => publicNow);
      const { confirm } = confirmationWith();
      // The name was registered private during the join's network work.
      publicNow = false;
      await expect(confirm(acceptance)).resolves.toBe(false);
    });

    it('reads nothing without the approval binding', async () => {
      const { sources, binding, confirm } = confirmationWith();
      binding.delete(contextGraphId);
      await expect(confirm(await publicAcceptanceFor(proof))).resolves.toBe(false);
      expect(sources).toEqual([]);
    });

    it('confirms nothing once the approval binding is withdrawn while the stored proof is read', async () => {
      // A rejection lands while the store query is in flight.
      const { confirm } = confirmationWith(true, (binding) => { binding.delete(contextGraphId); });
      await expect(confirm(await publicAcceptanceFor(proof))).resolves.toBe(false);
    });

    it('confirms nothing once the approval binding moves to another agent while the authority is re-read', async () => {
      const { binding, confirm } = confirmationWith();
      let reads = 0;
      const acceptance = await publicAcceptanceFor(proof, () => {
        reads += 1;
        // The first read resolves the acceptance. A new join request signs
        // with another agent during the readiness re-read.
        if (reads > 1) binding.set(contextGraphId, '0x00000000000000000000000000000000000000b2');
        return true;
      });
      await expect(confirm(acceptance)).resolves.toBe(false);
      expect(reads).toBe(2);
    });
  });

  describe('the approved-member acceptance a join attempt is judged with (#2831 review)', () => {
    const contextGraphId = '0x00a9D0dcab936a418ffEbc734476C91D4027d359/member-access-policy';
    const member = '0x00000000000000000000000000000000000000a1';
    function host(transport: { kind: string } | Error, approved = true) {
      const resolveSwmTransportAuthority = vi.fn(async () => {
        if (transport instanceof Error) throw transport;
        return transport;
      });
      return {
        localApprovedAgentByCG: new Map(approved ? [[contextGraphId, member]] : []),
        peerId: '12D3KooWMemberAccessPolicyPeer',
        chain: {},
        resolveSwmTransportAuthority,
      };
    }
    const resolve = (agentLike: unknown): Promise<ApprovedMemberAcceptance | undefined> =>
      LifecycleSyncMethods.prototype.resolveApprovedMemberAcceptance.call(agentLike as never, contextGraphId);

    it('is public when SWM transport is plaintext, and carries this node\'s member proof', async () => {
      const agentLike = host({ kind: 'plaintext' });
      const acceptance = await resolve(agentLike);
      expect(acceptance).toMatchObject({
        accessPolicy: 'public',
        proof: { approvedAgentAddress: member, expectedDelegateePeerId: '12D3KooWMemberAccessPolicyPeer' },
      });
      expect(agentLike.resolveSwmTransportAuthority).toHaveBeenCalledWith(
        contextGraphId,
        { authorityReadMode: 'finalized-index-or-live' },
      );
    });

    it.each([
      ['a registered private roster', { kind: 'private-roster', participantAgents: [] }],
      ['an approved private replica', { kind: 'approved-private-replica', allowedPeers: [] }],
      ['a legacy unregistered graph', { kind: 'legacy-unregistered' }],
      ['unavailable authority', { kind: 'unavailable', reason: 'chain-access-policy-unavailable' }],
      ['an unreadable chain', new Error('rpc down')],
    ] as const)('is unproven with %s', async (_label, transport) => {
      await expect(resolve(host(transport))).resolves.toMatchObject({ accessPolicy: 'unproven' });
    });

    it('is unproven when a retained public snapshot meets a finalized private registration', async () => {
      // The real transport resolution: the snapshot is still accepted and
      // active, but the index already shows the name registered private.
      const agentLike = {
        ...host({ kind: 'plaintext' }),
        resolveSwmTransportAuthority: WorkspaceCryptoMethods.prototype.resolveSwmTransportAuthority,
        hasActiveAcceptedRfc64PublicUnregisteredAuthorityV1: () => true,
        resolveRegisteredContextGraphAuthority: async () => ({
          kind: 'private' as const,
          onChainId: 7n,
          participantAgents: [member],
        }),
      };
      await expect(resolve(agentLike)).resolves.toMatchObject({ accessPolicy: 'unproven' });
    });

    it('is absent without an approval binding', async () => {
      await expect(resolve(host({ kind: 'plaintext' }, false))).resolves.toBeUndefined();
    });
  });

  it('requires the full identity-bearing private definition before metadata is authoritative', async () => {
    ({ agent } = await createAgent('PrivateBootstrapAuthoritativeMeta'));
    const contextGraphId = 'private/bootstrap/authoritative-meta';
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);

    await agent.ensureContextGraphLocal({
      id: contextGraphId,
      name: 'Private bootstrap authoritative metadata',
    });
    (agent as any).localApprovedAgentByCG.set(
      contextGraphId,
      agent.getDefaultAgentAddress()?.toLowerCase(),
    );
    const approvedAgentAddress = agent.getDefaultAgentAddress()!.toLowerCase();
    const delegationSubject =
      `did:dkg:agent-delegation:${contextGraphId}:${approvedAgentAddress}`;
    await (agent as any).store.insert([{
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.RDF_TYPE,
      object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH,
      graph: contextGraphMetaGraphUri(contextGraphId),
    }]);

    // A planted type triple is still only provenance, not proof that the
    // curator supplied the private CG definition.
    expect(await (agent as any).hasConfirmedMetaState(contextGraphId)).toBe(false);

    await (agent as any).store.insert([{
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY,
      object: '"private"',
      graph: contextGraphMetaGraphUri(contextGraphId),
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_CREATOR,
      object: `did:dkg:agent:${agent.peerId}`,
      graph: contextGraphMetaGraphUri(contextGraphId),
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_CURATOR,
      object: `did:dkg:agent:${agent.getDefaultAgentAddress()}`,
      graph: contextGraphMetaGraphUri(contextGraphId),
    }, {
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
      object: `"${approvedAgentAddress}"`,
      graph: contextGraphMetaGraphUri(contextGraphId),
    }, {
      subject: delegationSubject,
      predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT,
      object: `"${approvedAgentAddress}"`,
      graph: contextGraphMetaGraphUri(contextGraphId),
    }, {
      subject: delegationSubject,
      predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT,
      object: `"${Date.now() - 1_000}"`,
      graph: contextGraphMetaGraphUri(contextGraphId),
    }, {
      subject: delegationSubject,
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER,
      object: `"${agent.peerId}"`,
      graph: contextGraphMetaGraphUri(contextGraphId),
    }]);

    expect(await (agent as any).hasConfirmedMetaState(contextGraphId)).toBe(true);
  });

  it('keeps bare and namespaced ensured public defaults authoritative', async () => {
    ({ agent } = await createAgent('PrivateBootstrapBareDefault'));
    const contextGraphIds = [
      'legacy-public-default',
      '0x1234567890123456789012345678901234567890/namespaced-public-default',
    ];

    for (const contextGraphId of contextGraphIds) {
      await agent.ensureContextGraphLocal({
        id: contextGraphId,
        name: `Public default ${contextGraphId}`,
      });

      expect(await (agent as any).hasConfirmedMetaState(contextGraphId)).toBe(true);
      expect(await (agent as any).hasConfirmedMetaState(
        contextGraphId,
        { rejectUnregisteredPlaceholder: true },
      )).toBe(false);
      const bytes = await (agent as any).buildSyncRequest(
        contextGraphId,
        0,
        100,
        false,
        '12D3KooWPrivateBootstrapResponder',
        'data',
      );
      expect(decoder.decode(bytes)).toBe(`${contextGraphId}|0|100`);
    }
  });

  it('accepts active public on-chain registration as authoritative without local metadata', async () => {
    ({ agent } = await createAgent('PublicBootstrapOnChainOnly'));
    const contextGraphId = 'public/bootstrap/on-chain-only';
    (agent as any).subscribedContextGraphs.set(contextGraphId, {
      id: contextGraphId,
      onChainId: '8',
      subscribed: true,
      synced: false,
      metaSynced: false,
    });
    const publicOnChainProof = vi.fn(async () => 0 as const);
    (agent as any).resolveFinalizedOnChainAccessPolicyState = publicOnChainProof;

    expect(await (agent as any).hasConfirmedMetaState(contextGraphId)).toBe(true);
    // No caller deadline, so no signal.
    expect(publicOnChainProof).toHaveBeenCalledWith(contextGraphId, expect.any(Object), undefined);
  });

  it('accepts an unregistered public replica only with active public on-chain proof', async () => {
    ({ agent } = await createAgent('PrivateBootstrapPublicReplica'));
    const contextGraphId = 'public/bootstrap/on-chain-replica';
    await agent.ensureContextGraphLocal({
      id: contextGraphId,
      name: 'Public on-chain replica',
    });
    agent.markContextGraphSubscriptionState(contextGraphId, {
      onChainId: '7',
      pendingMeta: true,
    });
    const strictPublicOnChainProof = vi.fn(async () => 0 as const);
    const legacyPublicOnChainProof = vi.fn(async () => true);
    (agent as any).resolveFinalizedOnChainAccessPolicyState = strictPublicOnChainProof;
    (agent as any).isContextGraphPublicOnChain = legacyPublicOnChainProof;

    expect(await (agent as any).hasConfirmedMetaState(
      contextGraphId,
      { rejectUnregisteredPlaceholder: true },
    )).toBe(true);
    expect(strictPublicOnChainProof).toHaveBeenCalledWith(
      contextGraphId,
      expect.any(Object),
      undefined,
    );
  });

  it('recovers a disconnected explicit curator before delivering the join request', async () => {
    ({ agent } = await createAgent('DisconnectedCuratorJoin'));
    const contextGraphId = 'disconnected-curator-join';
    const curatorPeerId = '12D3KooWDisconnectedCurator';
    const delegation = await agent.signJoinRequest(contextGraphId, agent.getDefaultAgentAddress()!);
    let connected = false;
    (agent.node.libp2p as any).getConnections = () => connected
      ? [{ remotePeer: { toString: () => curatorPeerId } }] : [];
    const recoveryEntered = Promise.withResolvers<void>();
    const recoveryRelease = Promise.withResolvers<void>();
    const connect = vi.fn(async (target: string) => {
      expect(target).toBe(curatorPeerId);
      recoveryEntered.resolve();
      await recoveryRelease.promise;
      connected = true;
      return { status: 'connected' };
    });
    (agent as any).peerResolver.connect = connect;
    const send = vi.fn(async (target: string) => {
      expect(target).toBe(curatorPeerId);
      expect(connected).toBe(true);
      return { delivered: true, response: encoder.encode(JSON.stringify({ ok: true })) };
    });
    (agent as any).messenger.sendReliable = send;
    const forwarding = agent.forwardJoinRequest(contextGraphId, delegation, 'requester', curatorPeerId);
    await recoveryEntered.promise;
    expect(send).not.toHaveBeenCalled();
    recoveryRelease.resolve();
    await expect(forwarding).resolves.toMatchObject({ delivered: 1 });
    expect(connect).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it('retains durable queue acceptance when curator recovery exhausts its deadline', async () => {
    ({ agent } = await createAgent('CuratorRecoveryDeadlineJoin'));
    const contextGraphId = 'curator-recovery-deadline';
    const curatorPeerId = '12D3KooWDeadlineCurator';
    const author = agent.getDefaultAgentAddress()!;
    const delegation = await agent.signJoinRequest(contextGraphId, author);
    (agent.node.libp2p as any).getConnections = () => [];
    // Exercise the actual abort boundary without waiting the production 20s.
    const deadline = new AbortController();
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(deadline.signal);
    const entered = Promise.withResolvers<void>();
    let receivedSignal: AbortSignal | undefined;
    const connect = vi.fn(async (_target: string, options: { signal?: AbortSignal }) => {
      receivedSignal = options.signal;
      const pending = new Promise<never>((_resolve, reject) => {
        options.signal?.addEventListener('abort', () => reject(options.signal!.reason), { once: true });
      });
      entered.resolve();
      return pending;
    });
    (agent as any).peerResolver.connect = connect;
    const send = vi.fn(async () => ({ delivered: false }));
    (agent as any).messenger.sendReliable = send;
    try {
      const forwarding = agent.forwardJoinRequest(contextGraphId, delegation, 'requester', curatorPeerId);
      await entered.promise;
      expect(receivedSignal).toBe(deadline.signal);
      expect(send).not.toHaveBeenCalled();
      deadline.abort(new DOMException('Connection recovery deadline', 'TimeoutError'));
      await expect(forwarding).resolves.toMatchObject({ delivered: 0, queued: true });
    } finally {
      deadline.abort();
      timeout.mockRestore();
    }
    expect(connect).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(curatorPeerId, PROTOCOL_JOIN_REQUEST, expect.any(Uint8Array), expect.any(Object));
    expect(await agent.getJoinRequestStatus(contextGraphId, author)).toBe('pending');
  });

  it('tells a refusal by the peer asked from a peer that was not reached (#1685)', async () => {
    ({ agent } = await createAgent('JoinRefusalReason'));
    const contextGraphId = 'join-refusal-reason';
    const curatorPeerId = '12D3KooWJoinRefusalCurator';
    const peerTag = curatorPeerId.slice(-8);
    const delegation = await agent.signJoinRequest(contextGraphId, agent.getDefaultAgentAddress()!);
    const send = vi.fn();
    (agent as any).messenger.sendReliable = send;
    const forward = () => agent!.forwardJoinRequest(contextGraphId, delegation, 'requester', curatorPeerId);
    const refuseWith = (body: Record<string, unknown>) => send.mockResolvedValueOnce({
      delivered: true,
      response: encoder.encode(JSON.stringify({ ok: false, ...body })),
    });

    // The answer of the real handler for a graph it does not know.
    send.mockImplementationOnce(async (_peer: string, _protocol: string, payload: Uint8Array) => ({
      delivered: true,
      response: await joinRequestHandler(agent!)(payload, agent!.peerId),
    }));
    await expect(forward()).resolves.toEqual({
      delivered: 0,
      errors: [`${peerTag}: unknown CG`],
      refusal: 'unknown CG',
    });

    // The reason is another node's text: one line, without control characters, at most 512 long.
    refuseWith({ error: `peer\nrate \u001b[31mlimit\u009b ${'x'.repeat(5_000)}` });
    const warn = vi.spyOn((agent as any).log, 'warn');
    const noisy = await forward();
    expect(noisy.refusal).toMatch(/^peer rate \[31mlimit x+…$/);
    expect(noisy.refusal!.length).toBe(512);
    expect(noisy.errors).toEqual([`${peerTag}: ${noisy.refusal}`]);
    expect(warn.mock.calls.map(([, message]) => message)).toContain(
      `Targeted join-request to curator ${peerTag} returned non-ok: ${noisy.refusal}`,
    );
    warn.mockRestore();

    refuseWith({ error: { nested: true } });
    expect(typeof (await forward()).refusal).toBe('string');
    refuseWith({});
    await expect(forward()).resolves.toEqual({
      delivered: 0,
      errors: [`${peerTag}: no reason given`],
      refusal: 'no reason given',
    });

    // Not reached, or queued for later: nobody refused anything.
    send.mockRejectedValueOnce(new Error('no route to peer'));
    await expect(forward()).resolves.toEqual({
      delivered: 0,
      errors: [`${peerTag}: dial failed (no route to peer)`],
    });
    send.mockResolvedValueOnce({ delivered: false, error: 'queued for retry' });
    await expect(forward()).resolves.toEqual({ delivered: 0, queued: true, errors: [] });
  });

  it('keeps requester decisions local, preserves queued generations, and drops stale decisions', async () => {
    ({ agent } = await createAgent('PrivateBootstrapGenerationBoundDecision'));
    const contextGraphId = 'private-bootstrap-generation-bound-decision';
    const agentAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWGenerationBoundCurator';
    const previousGeneration = `0x${'a'.repeat(64)}`;

    await agent.setRequesterJoinRequestPending(
      contextGraphId,
      agentAddress,
      previousGeneration,
      curatorPeerId,
    );
    expect(await agent.decideRequesterJoinRequest(
      contextGraphId,
      agentAddress,
      previousGeneration,
      'rejected',
    )).toEqual({ kind: 'rejected', isNew: true });

    const delegation = await agent.signJoinRequest(contextGraphId, agentAddress);
    const currentGeneration = agent.getJoinRequestGeneration(delegation);
    const sendReliable = vi.fn()
      // A synchronous curator NACK is not accepted for delivery and must
      // restore the previous terminal state.
      .mockResolvedValueOnce({
        delivered: true,
        response: encoder.encode(JSON.stringify({ ok: false, error: 'unknown CG' })),
      })
      // `delivered:false` means the Messenger substrate durably queued the
      // exact request. Its generation must survive for the eventual decision.
      .mockResolvedValueOnce({ delivered: false, error: 'queued for retry' })
      .mockResolvedValueOnce({ delivered: false, error: 'queued for retry' });
    (agent as any).messenger.sendReliable = sendReliable;
    (agent.node.libp2p as any).getPeers = () => [];

    const nacked = await agent.forwardJoinRequest(
      contextGraphId,
      delegation,
      'requester',
      curatorPeerId,
    );
    expect(nacked.delivered).toBe(0);
    expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('rejected');

    const queued = await agent.forwardJoinRequest(
      contextGraphId,
      delegation,
      'requester',
      curatorPeerId,
    );
    expect(queued.delivered).toBe(0);
    expect(queued.queued).toBe(true);
    expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('pending');

    const handler = joinRequestHandler(agent);
    for (const type of ['join-approved', 'join-rejected']) {
      const stale = JSON.parse(decoder.decode(await handler(
        encoder.encode(JSON.stringify({
          type,
          contextGraphId,
          agentAddress,
          requestGeneration: previousGeneration,
        })),
        curatorPeerId,
      )));
      expect(stale).toEqual({ ok: true, skipped: true });
      expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('pending');
    }
    expect(agent.getSubscribedContextGraphs().has(contextGraphId)).toBe(false);

    const accepted = JSON.parse(decoder.decode(await handler(
      encoder.encode(JSON.stringify({
        type: 'join-rejected',
        contextGraphId,
        agentAddress,
        requestGeneration: currentGeneration,
      })),
      curatorPeerId,
    )));
    expect(accepted).toEqual({ ok: true });
    expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('rejected');

    const nextCuratorPeerId = '12D3KooWGenerationBoundNextCurator';
    const now = vi.spyOn(Date, 'now').mockReturnValue(delegation.issuedAtMs + 1);
    const nextDelegation = await agent.signJoinRequest(contextGraphId, agentAddress);
    now.mockRestore();
    const nextGeneration = agent.getJoinRequestGeneration(nextDelegation);
    await agent.forwardJoinRequest(
      contextGraphId,
      nextDelegation,
      'requester',
      nextCuratorPeerId,
    );

    const oldCuratorForgery = JSON.parse(decoder.decode(await handler(
      encoder.encode(JSON.stringify({
        type: 'join-approved',
        contextGraphId,
        agentAddress,
        requestGeneration: nextGeneration,
      })),
      curatorPeerId,
    )));
    expect(oldCuratorForgery).toEqual({ ok: true, skipped: true });
    expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('pending');
    expect(agent.getSubscribedContextGraphs().has(contextGraphId)).toBe(false);

    const nextCuratorDecision = JSON.parse(decoder.decode(await handler(
      encoder.encode(JSON.stringify({
        type: 'join-rejected',
        contextGraphId,
        agentAddress,
        requestGeneration: nextGeneration,
      })),
      nextCuratorPeerId,
    )));
    expect(nextCuratorDecision).toEqual({ ok: true });
    expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('rejected');

    const requestUri = `did:dkg:join-request:${contextGraphId}:${agentAddress.toLowerCase()}`;
    const rootMetaStatus = await (agent as any).store.query(
      `ASK WHERE {
        GRAPH <${contextGraphMetaGraphUri(contextGraphId)}> {
          <${requestUri}> <https://dkg.network/ontology#requestStatus> ?status .
        }
      }`,
    );
    expect(rootMetaStatus).toEqual({ type: 'boolean', value: false });
  });

  it('turns a queued curator NACK into a terminal requester rejection', async () => {
    ({ agent } = await createAgent('PrivateBootstrapQueuedNack'));
    const contextGraphId = 'private-bootstrap-queued-nack';
    const agentAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWPrivateBootstrapQueuedNackCurator';
    const delegation = await agent.signJoinRequest(contextGraphId, agentAddress);
    const messenger = (agent as any).messenger;
    const router = messenger.router;
    router.send = vi.fn()
      .mockRejectedValueOnce(new Error('no valid addresses for peer'))
      .mockResolvedValue(encoder.encode(JSON.stringify({
        ok: false,
        error: 'unknown CG',
      })));
    (agent.node.libp2p as any).getPeers = () => [];
    const rejectedEvents: any[] = [];
    agent.eventBus.on(DKGEvent.JOIN_REJECTED, (event) => rejectedEvents.push(event));

    const forwarded = await agent.forwardJoinRequest(
      contextGraphId,
      delegation,
      'requester',
      curatorPeerId,
    );

    expect(forwarded.delivered).toBe(0);
    expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('pending');
    const queued = messenger.listOutbox().find((entry: any) =>
      entry.peer === curatorPeerId && entry.protocol === PROTOCOL_JOIN_REQUEST);
    expect(queued).toBeDefined();

    await messenger.processOutboxTick(queued.nextAttemptAt);

    expect(messenger.listOutbox()).not.toContainEqual(expect.objectContaining({
      peer: curatorPeerId,
      protocol: PROTOCOL_JOIN_REQUEST,
    }));
    expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('rejected');
    expect(rejectedEvents).toContainEqual(expect.objectContaining({
      contextGraphId,
      agentAddress,
      reason: 'unknown CG',
      source: 'join-request-outbox-response',
    }));
  });

  it('cleans and bounds the reason of a queued refusal before it is logged (#1685)', async () => {
    ({ agent } = await createAgent('PrivateBootstrapNoisyQueuedNack'));
    const contextGraphId = 'private-bootstrap-noisy-queued-nack';
    const agentAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWPrivateBootstrapNoisyCurator';
    const delegation = await agent.signJoinRequest(contextGraphId, agentAddress);
    const requestGeneration = agent.getJoinRequestGeneration(delegation);
    await agent.setRequesterJoinRequestPending(contextGraphId, agentAddress, requestGeneration, curatorPeerId);
    const rejected: Array<{ reason?: string }> = [];
    (agent as any).eventBus.on(DKGEvent.JOIN_REJECTED, (event: { reason?: string }) => rejected.push(event));
    const warn = vi.spyOn((agent as any).log, 'warn');

    await agent.handleJoinRequestOutboxResponse({
      peerId: curatorPeerId,
      requestPayload: encoder.encode(JSON.stringify({ contextGraphId, delegation, requestGeneration })),
      response: encoder.encode(JSON.stringify({
        ok: false,
        error: `peer\nrate \u001b[31mlimit\u009b ${'x'.repeat(5_000)}`,
      })),
    });

    // The same text as for a refusal that comes back at once.
    expect(rejected).toHaveLength(1);
    const reason = rejected[0].reason!;
    expect(reason).toMatch(/^peer rate \[31mlimit x+…$/);
    expect(reason.length).toBe(512);
    expect(warn.mock.calls.map(([, message]) => message)).toContain(
      `Queued join request for "${contextGraphId}" was rejected by curator ${curatorPeerId.slice(-8)}: ${reason}`,
    );
    warn.mockRestore();
  });

  it('leaves a request to its next attempt that the node sends by itself, when a queued copy is refused', async () => {
    ({ agent } = await createAgent('PrivateBootstrapRepeatedQueuedNack'));
    const contextGraphId = 'private-bootstrap-repeated-queued-nack';
    const agentAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWPrivateBootstrapRepeatedCurator';
    const delegation = await agent.signJoinRequest(contextGraphId, agentAddress);
    const requestGeneration = agent.getJoinRequestGeneration(delegation);
    const state = () => agent!.readRequesterJoinRequestState(contextGraphId, agentAddress);
    const request = [contextGraphId, agentAddress, requestGeneration, curatorPeerId] as const;
    const send = () => agent!.setRequesterJoinRequestPending(...request);
    const sendByNode = () => agent!.setRequesterJoinRequestPending(...request, undefined, automaticJoinRequest(() => true));
    const refuseQueuedCopy = () => agent!.handleJoinRequestOutboxResponse({
      peerId: curatorPeerId,
      requestPayload: encoder.encode(JSON.stringify({ contextGraphId, delegation, requestGeneration })),
      response: encoder.encode(JSON.stringify({ ok: false, error: 'Join-request agent rate limit exceeded; retry later.' })),
    });
    const announced = vi.spyOn((agent as any).eventBus, 'emit');
    const rejections = () => announced.mock.calls.filter(([event]) => event === DKGEvent.JOIN_REJECTED).length;

    // The graph stays with the agent that asked to join it until its request is rejected.
    const agentOfGraph = () => agent!.localApprovedAgentByCG.get(contextGraphId);
    agent.localApprovedAgentByCG.set(contextGraphId, agentAddress.toLowerCase());

    // The node's own, and the user's that the node has sent again.
    for (const origin of ['automatic', 'manual-retry'] as const) {
      if (origin === 'manual-retry') await send();
      await sendByNode();
      await refuseQueuedCopy();
      expect(await state()).toMatchObject({ status: 'pending', origin, requestGeneration });
    }
    // Refused while the node is about to send the user's request again.
    await send();
    const sentAgain = sendByNode();
    await refuseQueuedCopy();
    expect(await sentAgain).toMatchObject({ kind: 'started' });
    expect(await state()).toMatchObject({ status: 'pending', origin: 'manual-retry', requestGeneration });
    expect(rejections()).toBe(0);
    expect(agentOfGraph()).toBe(agentAddress.toLowerCase());

    // The user's own waits for nothing else, so its refusal is told.
    await send();
    await refuseQueuedCopy();
    expect(await state()).toMatchObject({ status: 'rejected', origin: 'manual' });
    expect(rejections()).toBe(1);
    expect(agentOfGraph()).toBeUndefined();
  });

  it('ignores queued NACKs from unrelated peers and stale generations', async () => {
    ({ agent } = await createAgent('PrivateBootstrapGuardQueuedNack'));
    const contextGraphId = 'private-bootstrap-guard-queued-nack';
    const agentAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWPrivateBootstrapGuardCurator';
    const now = vi.spyOn(Date, 'now');
    now.mockReturnValue(1_700_000_000_000);
    const staleDelegation = await agent.signJoinRequest(contextGraphId, agentAddress);
    now.mockReturnValue(1_700_000_000_001);
    const currentDelegation = await agent.signJoinRequest(contextGraphId, agentAddress);
    now.mockRestore();
    const currentGeneration = agent.getJoinRequestGeneration(currentDelegation);
    await agent.setRequesterJoinRequestPending(
      contextGraphId,
      agentAddress,
      currentGeneration,
      curatorPeerId,
    );
    const nack = encoder.encode(JSON.stringify({ ok: false, error: 'unknown CG' }));
    const requestPayload = (delegation: SignedAgentDelegation) => encoder.encode(JSON.stringify({
      contextGraphId,
      delegation,
      requestGeneration: agent!.getJoinRequestGeneration(delegation),
    }));

    await expect(agent.handleJoinRequestOutboxResponse({
      peerId: '12D3KooWUnrelatedBroadcastPeer',
      requestPayload: requestPayload(currentDelegation),
      response: nack,
    })).resolves.toBeUndefined();
    await expect(agent.handleJoinRequestOutboxResponse({
      peerId: curatorPeerId,
      requestPayload: requestPayload(staleDelegation),
      response: nack,
    })).resolves.toBeUndefined();

    expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('pending');
  });

  it('serializes a same-generation curator change against an older queued NACK', async () => {
    ({ agent } = await createAgent('PrivateBootstrapQueuedNackCuratorRace'));
    const contextGraphId = 'private-bootstrap-queued-nack-curator-race';
    const agentAddress = agent.getDefaultAgentAddress()!;
    const oldCuratorPeerId = '12D3KooWPrivateBootstrapOldCurator';
    const nextCuratorPeerId = '12D3KooWPrivateBootstrapNextCurator';
    const delegation = await agent.signJoinRequest(contextGraphId, agentAddress);
    const requestGeneration = agent.getJoinRequestGeneration(delegation);
    await agent.setRequesterJoinRequestPending(
      contextGraphId,
      agentAddress,
      requestGeneration,
      oldCuratorPeerId,
    );

    const originalRead = agent.readRequesterJoinRequestState.bind(agent);
    let nextCuratorWrite: Promise<unknown> | undefined;
    vi.spyOn(agent, 'readRequesterJoinRequestState').mockImplementation(async (...args) => {
      const current = await originalRead(...args);
      if (!nextCuratorWrite && current?.curatorPeerId === oldCuratorPeerId) {
        // Queue the replacement while the NACK holds the same state lock.
        // It must run after the old rejection write, never between that
        // handler's curator check and terminal transition.
        nextCuratorWrite = agent!.setRequesterJoinRequestPending(
          contextGraphId,
          agentAddress,
          requestGeneration,
          nextCuratorPeerId,
        );
      }
      return current;
    });

    const requestPayload = encoder.encode(JSON.stringify({
      contextGraphId,
      delegation,
      requestGeneration,
    }));
    const nack = encoder.encode(JSON.stringify({ ok: false, error: 'unknown CG' }));
    await agent.handleJoinRequestOutboxResponse({
      peerId: oldCuratorPeerId,
      requestPayload,
      response: nack,
    });
    await nextCuratorWrite;

    expect(await originalRead(contextGraphId, agentAddress)).toEqual({
      requestGeneration,
      status: 'pending',
      curatorPeerId: nextCuratorPeerId,
      origin: 'manual',
      wantedSince: 'never',
      sentAt: expect.any(Number),
      choice: 2,
    });

    // A replay after the replacement is durable is a normal drop and cannot
    // reject the same generation now owned by the new curator, nor announce it.
    const announced = vi.spyOn((agent as any).eventBus, 'emit');
    await agent.handleJoinRequestOutboxResponse({
      peerId: oldCuratorPeerId,
      requestPayload,
      response: nack,
    });
    expect(announced.mock.calls.filter(([event]) => event === DKGEvent.JOIN_REJECTED)).toEqual([]);
    expect(await originalRead(contextGraphId, agentAddress)).toMatchObject({
      status: 'pending',
      curatorPeerId: nextCuratorPeerId,
    });
  });

  it('goes back to a rejection that arrives while the request after it is prepared', async () => {
    ({ agent } = await createAgent('PrivateBootstrapRejectionBeforeRequest'));
    const contextGraphId = 'private-bootstrap-rejection-before-request';
    const agentAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWRejectingCurator';
    const generation = `0x${'c'.repeat(64)}`;
    await agent.setRequesterJoinRequestPending(contextGraphId, agentAddress, generation, curatorPeerId);
    (agent.node.libp2p as any).getPeers = () => [];
    (agent as any).messenger.sendReliable = vi.fn(async () => ({
      delivered: true, response: encoder.encode(JSON.stringify({ ok: false, error: 'unknown CG' })),
    }));
    const start = agent.setRequesterJoinRequestPending.bind(agent);
    vi.spyOn(agent, 'setRequesterJoinRequestPending').mockImplementation(async (...args) => {
      // The request waits for the lock that the rejection holds.
      const rejected = agent!.decideRequesterJoinRequest(contextGraphId, agentAddress, generation, 'rejected', curatorPeerId);
      const recorded = start(...args);
      expect(await rejected).toEqual({ kind: 'rejected', isNew: true });
      return recorded;
    });

    const refused = await agent.forwardJoinRequest(
      contextGraphId, await agent.signJoinRequest(contextGraphId, agentAddress), 'requester', curatorPeerId,
    );

    expect(refused).toMatchObject({ delivered: 0, refusal: 'unknown CG' });
    expect(await agent.readRequesterJoinRequestState(contextGraphId, agentAddress))
      .toMatchObject({ status: 'rejected', requestGeneration: generation });
  });

  it('accepts an immediate curator decision that arrives before the request ACK', async () => {
    ({ agent } = await createAgent('PrivateBootstrapImmediateDecision'));
    const contextGraphId = 'private-bootstrap-immediate-decision';
    const agentAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWPrivateBootstrapImmediateCurator';
    const delegation = await agent.signJoinRequest(contextGraphId, agentAddress);
    const requestGeneration = agent.getJoinRequestGeneration(delegation);
    const handler = joinRequestHandler(agent);

    (agent as any).messenger.sendReliable = vi.fn(async (
      peerId: string,
      protocol: string,
    ) => {
      expect(peerId).toBe(curatorPeerId);
      expect(protocol).toBe(PROTOCOL_JOIN_REQUEST);
      // The already-member curator path sends its decision before returning
      // the ACK to the original join request. Trust must therefore already be
      // durable when transport begins, not learned from the later ACK.
      const decision = JSON.parse(decoder.decode(await handler(
        encoder.encode(JSON.stringify({
          type: 'join-rejected',
          contextGraphId,
          agentAddress,
          requestGeneration,
        })),
        curatorPeerId,
      )));
      expect(decision).toEqual({ ok: true });
      return {
        delivered: true,
        response: encoder.encode(JSON.stringify({ ok: true })),
      };
    });

    const result = await agent.forwardJoinRequest(
      contextGraphId,
      delegation,
      'requester',
      curatorPeerId,
    );

    expect(result.delivered).toBe(1);
    expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('rejected');
  });

  it('trusts the generation-bound curator after requester restart', async () => {
    const created = await createAgent('PrivateBootstrapRestartBeforeDecision');
    const original = created.agent;
    agent = original;
    const contextGraphId = 'private-bootstrap-restart-before-decision';
    const agentAddress = original.getDefaultAgentAddress()!;
    const localAgent = (original as any).localAgents.get(agentAddress);
    const curatorPeerId = '12D3KooWPrivateBootstrapRestartCurator';
    const delegation = await original.signJoinRequest(contextGraphId, agentAddress);
    const requestGeneration = original.getJoinRequestGeneration(delegation);
    const sharedStore = (original as any).store;
    (original as any).messenger.sendReliable = vi.fn()
      .mockResolvedValue({ delivered: false, error: 'queued for retry' });
    (original.node.libp2p as any).getPeers = () => [];

    const forwarded = await original.forwardJoinRequest(
      contextGraphId,
      delegation,
      'requester',
      curatorPeerId,
    );
    expect(forwarded).toMatchObject({ delivered: 0, queued: true });
    expect(await original.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('pending');

    const restarted = await DKGAgent.create({
      name: 'PrivateBootstrapRestartedRequester',
      listenHost: '127.0.0.1',
      listenPort: 0,
      skills: [],
      chainAdapter: new MockChainAdapter(),
      store: sharedStore,
    });
    await restarted.start();
    (restarted as any).localAgents.set(agentAddress, localAgent);
    (restarted as any).defaultAgentAddress = agentAddress;
    (restarted as any).senderIsContextGraphCurator = vi.fn(async () => false);
    agent = restarted;

    try {
      const response = JSON.parse(decoder.decode(await joinRequestHandler(restarted)(
        encoder.encode(JSON.stringify({
          type: 'join-rejected',
          contextGraphId,
          agentAddress,
          requestGeneration,
        })),
        curatorPeerId,
      )));

      expect(response).toEqual({ ok: true });
      expect((restarted as any).senderIsContextGraphCurator).not.toHaveBeenCalled();
      expect(await restarted.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('rejected');
    } finally {
      await original.stop().catch(() => {});
    }
  });

  it('persists the real curator authority binding and rejects it after ownership rotation', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'dkg-rfc64-curator-binding-'));
    temporaryDirectories.push(dataDir);
    const created = await createAgent('PrivateBootstrapDurableCuratorBinding', dataDir);
    const original = created.agent;
    agent = original;
    const contextGraphId = 'private-bootstrap-durable-curator-binding';
    const membershipRows = new Map<string, any>();
    const subscriptionRows = new Map<string, any>();
    const membershipStore = {
      loadAll: async () => [...membershipRows.values()].map((row) => ({ ...row })),
      upsert: async (record: any) => {
        membershipRows.set([
          record.contextGraphId,
          record.principalType,
          record.principalId.toLowerCase(),
        ].join('\0'), { ...record });
      },
      delete: async (cg: string, principalType: string, principalId: string) => {
        membershipRows.delete([cg, principalType, principalId.toLowerCase()].join('\0'));
      },
    };
    const subscriptionStore = {
      loadAll: async () => [...subscriptionRows.values()].map((row) => ({ ...row })),
      load: async (id: string) => {
        const row = subscriptionRows.get(id);
        return row === undefined ? null : { ...row };
      },
      save: async (record: any) => { subscriptionRows.set(record.id, { ...record }); },
      delete: async (id: string) => { subscriptionRows.delete(id); },
    };
    (original as any).config.contextGraphMembershipStore = membershipStore;
    (original as any).config.contextGraphSubscriptionStore = subscriptionStore;
    const ownerAddress = original.getDefaultAgentAddress()!;
    const ownerLocalAgent = (original as any).localAgents.get(ownerAddress);
    await original.createContextGraph({
      id: contextGraphId,
      name: 'Private bootstrap durable curator binding',
      accessPolicy: 1,
      callerAgentAddress: ownerAddress,
    });
    await original.registerContextGraph(contextGraphId, {
      callerAgentAddress: ownerAddress,
    });
    const requester = await original.registerAgent(
      'durable-curator-binding-requester',
      { framework: 'test' },
    );
    const onChainId = await original.getContextGraphOnChainId(contextGraphId);
    expect(onChainId).not.toBeNull();
    await created.chain.addContextGraphParticipantAgent(
      BigInt(onChainId!),
      requester.agentAddress,
    );
    const requesterLocalAgent = (original as any).localAgents.get(requester.agentAddress);
    const curatorPeerId = '12D3KooWPrivateBootstrapDurableCurator';
    const delegation = await original.signJoinRequest(
      contextGraphId,
      requester.agentAddress,
    );
    await original.inviteAgentToContextGraph(
      contextGraphId,
      requester.agentAddress,
      ownerAddress,
      delegation,
    );
    const requestGeneration = original.getJoinRequestGeneration(delegation);
    const binding = await original.readRfc64CurrentCuratorAuthorityBindingV1(
      contextGraphId,
    );
    expect(binding).not.toBeNull();
    (original as any).runImmediatePostApprovalSync = vi.fn(async () => {});
    await original.setRequesterJoinRequestPending(
      contextGraphId,
      requester.agentAddress,
      requestGeneration,
      curatorPeerId,
    );
    const approval = JSON.parse(decoder.decode(await joinRequestHandler(original)(
      encoder.encode(JSON.stringify({
        type: 'join-approved',
        contextGraphId,
        agentAddress: requester.agentAddress,
        requestGeneration,
        curatorAgentAddress: binding!.agentAddress,
        curatorAuthorityEra: binding!.authorityEra,
      })),
      curatorPeerId,
    )));
    expect(approval).toEqual({ ok: true });
    expect(await original.readRequesterJoinRequestState(
      contextGraphId,
      requester.agentAddress,
    )).toMatchObject({
      status: 'approved',
      curatorPeerId,
      curatorAgentAddress: binding!.agentAddress,
      curatorAuthorityEra: binding!.authorityEra,
    });
    const sharedStore = original.store;
    const rawBinding = await sharedStore.query(`SELECT ?agent ?era WHERE {
      GRAPH <urn:dkg:local:requester-join-state> {
        ?state <urn:dkg:local:requester-join-state:curator-agent-address> ?agent ;
          <urn:dkg:local:requester-join-state:curator-authority-era> ?era .
      }
    }`);
    expect(rawBinding).toEqual({
      type: 'bindings',
      bindings: [{
        agent: `"${binding!.agentAddress}"`,
        era: `"${binding!.authorityEra}"`,
      }],
    });
    await original.stop();
    const restarted = await DKGAgent.create({
      name: 'PrivateBootstrapDurableCuratorBindingRestarted',
      listenHost: '127.0.0.1',
      listenPort: 0,
      skills: [],
      chainAdapter: created.chain,
      dataDir,
      contextGraphMembershipStore: membershipStore,
      contextGraphSubscriptionStore: subscriptionStore,
      syncSharedMemoryOnConnect: false,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
      syncOnConnectEnabled: false,
      durableSyncEnabled: false,
      rfc64CatalogActivation: { enabled: false },
    });
    (restarted as any).localAgents.set(ownerAddress, ownerLocalAgent);
    (restarted as any).localAgents.set(requester.agentAddress, requesterLocalAgent);
    (restarted as any).defaultAgentAddress = ownerAddress;
    await restarted.start();
    agent = restarted;
    vi.spyOn(restarted, 'findAgentByPeerId').mockResolvedValue(null);

    expect(await restarted.hasConfirmedMetaState(contextGraphId)).toBe(true);
    expect(await restarted.readRequesterJoinRequestState(
      contextGraphId,
      requester.agentAddress,
    )).toMatchObject({
      status: 'approved',
      curatorPeerId,
      curatorAgentAddress: binding!.agentAddress,
      curatorAuthorityEra: binding!.authorityEra,
    });
    await expect(restarted.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId as never,
    )).resolves.toBe(binding!.agentAddress);

    const replacementOwner = ethers.Wallet.createRandom().address;
    await created.chain.__transferContextGraphOwnership(BigInt(onChainId!), replacementOwner);
    await expect(restarted.readRfc64CurrentCuratorAuthorityBindingV1(contextGraphId))
      .resolves.toMatchObject({
        agentAddress: replacementOwner.toLowerCase(),
        authorityEra: (BigInt(binding!.authorityEra) + 1n).toString(),
      });
    await expect(restarted.resolveRfc64CatalogRemoteAgentAddressV1(
      curatorPeerId,
      contextGraphId as never,
    )).resolves.toBeNull();
  });

  it('does not let a delayed older join request replace the curator pending generation', async () => {
    const created = await createAgent('PrivateBootstrapCuratorGenerationOrder');
    agent = created.agent;
    const contextGraphId = 'private-bootstrap-curator-generation-order';
    const owner = agent.getDefaultAgentAddress()!;
    await agent.createContextGraph({
      id: contextGraphId,
      name: 'Private bootstrap curator generation order',
      accessPolicy: 1,
      callerAgentAddress: owner,
    });
    const requester = ethers.Wallet.createRandom();
    const scope = joinDelegationScope(created.chain.deploymentId, contextGraphId);
    const baseIssuedAt = Date.now() - 1_000;
    const older = await signAgentDelegation({
      agentAddress: requester.address,
      scope,
      issuedAtMs: baseIssuedAt,
      expiresAtMs: baseIssuedAt + 60_000,
      delegateePeerId: '12D3KooWOlderQueuedRequester',
      agentPrivateKey: requester.privateKey,
    });
    const newer = await signAgentDelegation({
      agentAddress: requester.address,
      scope,
      issuedAtMs: baseIssuedAt + 1,
      expiresAtMs: baseIssuedAt + 60_001,
      delegateePeerId: '12D3KooWNewerRequester',
      agentPrivateKey: requester.privateKey,
    });

    const handler = joinRequestHandler(agent);
    const newerResponse = JSON.parse(decoder.decode(await handler(
      encoder.encode(JSON.stringify({
        contextGraphId,
        delegation: newer,
        agentName: 'newer',
        requestGeneration: agent.getJoinRequestGeneration(newer),
      })),
      newer.delegateePeerId!,
    )));
    expect(newerResponse).toEqual({ ok: true, status: 'pending' });

    const olderResponse = JSON.parse(decoder.decode(await handler(
      encoder.encode(JSON.stringify({
        contextGraphId,
        delegation: older,
        agentName: 'older',
        requestGeneration: agent.getJoinRequestGeneration(older),
      })),
      older.delegateePeerId!,
    )));
    expect(olderResponse.ok).toBe(false);
    expect(olderResponse.error).toContain('Stale join request generation');
    expect(await agent.loadPendingJoinDelegation(contextGraphId, requester.address))
      .toMatchObject({
        issuedAtMs: newer.issuedAtMs,
        delegateePeerId: newer.delegateePeerId,
        signature: newer.signature,
      });
    const currentOriginKey = (agent as any).joinRequestTrackingKey(
      contextGraphId,
      requester.address,
      agent.getJoinRequestGeneration(newer),
    );
    expect((agent as any).joinRequestOriginPeers.get(currentOriginKey))
      .toBe(newer.delegateePeerId);
    expect([...(agent as any).joinRequestOriginPeers.values()])
      .not.toContain(older.delegateePeerId);
  });

  it('treats an exact curator replay as a no-op without reopening a terminal request', async () => {
    const created = await createAgent('PrivateBootstrapCuratorReplay');
    agent = created.agent;
    const contextGraphId = 'private-bootstrap-curator-replay';
    const owner = agent.getDefaultAgentAddress()!;
    await agent.createContextGraph({
      id: contextGraphId,
      name: 'Private bootstrap curator replay',
      accessPolicy: 1,
      callerAgentAddress: owner,
    });
    const requester = ethers.Wallet.createRandom();
    const issuedAtMs = Date.now();
    const delegation = await signAgentDelegation({
      agentAddress: requester.address,
      scope: joinDelegationScope(created.chain.deploymentId, contextGraphId),
      issuedAtMs,
      expiresAtMs: issuedAtMs + 60_000,
      delegateePeerId: '12D3KooWCuratorReplayRequester',
      agentPrivateKey: requester.privateKey,
    });
    const emit = vi.spyOn((agent as any).eventBus, 'emit');

    expect(await agent.storePendingJoinRequest(contextGraphId, delegation, 'requester'))
      .toBe(true);
    (agent as any).notifyJoinRejection = vi.fn(async () => {});
    await agent.rejectJoinRequest(contextGraphId, requester.address, owner);
    expect(await agent.getJoinRequestStatus(contextGraphId, requester.address)).toBe('rejected');

    expect(await agent.storePendingJoinRequest(contextGraphId, delegation, 'requester'))
      .toBe(false);
    expect(await agent.getJoinRequestStatus(contextGraphId, requester.address)).toBe('rejected');
    expect(emit.mock.calls.filter(([event]) => event === DKGEvent.JOIN_REQUEST_RECEIVED))
      .toHaveLength(1);
  });

  it('serializes approval with a newer curator-side request generation', async () => {
    const created = await createAgent('PrivateBootstrapApproveGenerationRace');
    agent = created.agent;
    const contextGraphId = 'private-bootstrap-approve-generation-race';
    const owner = agent.getDefaultAgentAddress()!;
    await agent.createContextGraph({
      id: contextGraphId,
      name: 'Private bootstrap approval generation race',
      accessPolicy: 1,
      callerAgentAddress: owner,
    });
    const requester = await agent.registerAgent(
      'approve-generation-race-requester',
      { framework: 'test' },
    );
    const issuedAtMs = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(issuedAtMs);
    const older = await agent.signJoinRequest(contextGraphId, requester.agentAddress);
    clock.mockReturnValue(issuedAtMs + 1);
    const newer = await agent.signJoinRequest(contextGraphId, requester.agentAddress);
    clock.mockRestore();
    await agent.storePendingJoinRequest(contextGraphId, older, 'older');

    let releaseApproval!: () => void;
    let markApprovalStarted!: () => void;
    const approvalStarted = new Promise<void>((resolve) => { markApprovalStarted = resolve; });
    const approvalBlocked = new Promise<void>((resolve) => { releaseApproval = resolve; });
    const actualCommitPrepared = agent.commitPreparedInviteAgentToContextGraph.bind(agent);
    (agent as any).commitPreparedInviteAgentToContextGraph = async (
      ...args: Parameters<typeof actualCommitPrepared>
    ) => {
      markApprovalStarted();
      await approvalBlocked;
      return actualCommitPrepared(...args);
    };
    (agent as any).notifyJoinApproval = vi.fn(async () => {});
    const actualStoreOnce = agent.storePendingJoinRequestOnce.bind(agent);
    let newerStoreStarted = false;
    (agent as any).storePendingJoinRequestOnce = async (
      ...args: Parameters<typeof actualStoreOnce>
    ) => {
      if (args[1].signature === newer.signature) newerStoreStarted = true;
      return actualStoreOnce(...args);
    };

    const approval = agent.approveJoinRequest(contextGraphId, requester.agentAddress, owner);
    await approvalStarted;
    const newerStore = agent.storePendingJoinRequest(contextGraphId, newer, 'newer');
    await Promise.resolve();
    expect(newerStoreStarted).toBe(false);

    releaseApproval();
    await Promise.all([approval, newerStore]);
    expect(newerStoreStarted).toBe(true);
    expect(await agent.loadPendingJoinDelegation(contextGraphId, requester.agentAddress))
      .toMatchObject({ signature: newer.signature, delegateePeerId: newer.delegateePeerId });
    expect(await agent.getJoinRequestStatus(contextGraphId, requester.agentAddress)).toBe('pending');
  });

  it.each(['queued', 'ok'] as const)(
    'rolls requester state back when only an unrelated fallback peer is %s',
    async (unrelatedResult) => {
      ({ agent } = await createAgent(`PrivateBootstrapUnrelatedFallback${unrelatedResult}`));
      const contextGraphId = `private-bootstrap-unrelated-fallback-${unrelatedResult}`;
      const agentAddress = agent.getDefaultAgentAddress()!;
      const previousGeneration = `0x${'c'.repeat(64)}`;
      await agent.setRequesterJoinRequestPending(
        contextGraphId,
        agentAddress,
        previousGeneration,
        '12D3KooWPreviousUnavailableCurator',
      );
      await agent.decideRequesterJoinRequest(
        contextGraphId,
        agentAddress,
        previousGeneration,
        'rejected',
      );
      const delegation = await agent.signJoinRequest(contextGraphId, agentAddress);
      const curatorPeerId = '12D3KooWUnavailableExplicitCurator';
      const unrelatedPeerId = '12D3KooWUnrelatedFallbackPeer';
      (agent.node.libp2p as any).getPeers = () => [{ toString: () => unrelatedPeerId }];
      const sendReliable = vi.fn()
        .mockRejectedValueOnce(new Error('curator dial failed'));
      if (unrelatedResult === 'queued') {
        sendReliable.mockResolvedValueOnce({ delivered: false, error: 'queued unrelated peer' });
      } else {
        sendReliable.mockResolvedValueOnce({
          delivered: true,
          response: encoder.encode(JSON.stringify({ ok: true })),
        });
      }
      (agent as any).messenger.sendReliable = sendReliable;

      const result = await agent.forwardJoinRequest(
        contextGraphId,
        delegation,
        'requester',
        curatorPeerId,
      );
      expect(result.delivered).toBe(0);
      expect(await agent.getJoinRequestStatus(contextGraphId, agentAddress)).toBe('rejected');
    },
  );

  it('join-approved awaits membership persistence, then clears stale flags and starts bootstrap', async () => {
    ({ agent } = await createAgent('PrivateBootstrapApproval'));
    const contextGraphId = 'private-bootstrap-approval-reset';
    const approvedAddress = agent.getDefaultAgentAddress();
    expect(approvedAddress).toMatch(/^0x[0-9a-f]{40}$/i);

    (agent as any).subscribedContextGraphs.set(contextGraphId, {
      subscribed: true,
      synced: true,
      sharedMemorySynced: true,
      metaSynced: false,
    });
    (agent as any).isTrustedJoinDecisionSender = async () => true;
    let releaseApprovalWrite!: () => void;
    let markApprovalWriteStarted!: () => void;
    const approvalWriteStarted = new Promise<void>((resolve) => {
      markApprovalWriteStarted = resolve;
    });
    const approvalWriteBlocked = new Promise<void>((resolve) => {
      releaseApprovalWrite = resolve;
    });
    const membershipWrites: any[] = [];
    const subscriptionWrites: any[] = [];
    (agent as any).config.contextGraphMembershipStore = {
      upsert: async (record: any) => {
        membershipWrites.push(record);
        if (record.source === 'join-approved') {
          markApprovalWriteStarted();
          await approvalWriteBlocked;
        }
      },
      delete: async () => {},
    };
    (agent as any).config.contextGraphSubscriptionStore = {
      loadAll: async () => [],
      save: async (record: any) => { subscriptionWrites.push(record); },
      delete: async () => {},
    };
    const immediateSync = vi.fn(async () => {});
    (agent as any).runImmediatePostApprovalSync = immediateSync;
    const requestGeneration = `0x${'1'.repeat(64)}`;
    const curatorPeerId = '12D3KooWSmU3owJvB9sFw8uApDgKrv2VBMecsGGvgAc4Gq6hB57M';
    await agent.setRequesterJoinRequestPending(
      contextGraphId,
      approvedAddress!,
      requestGeneration,
      curatorPeerId,
    );
    const curatorDialAddress = `/ip4/127.0.0.1/tcp/9090/p2p/${curatorPeerId}`;
    vi.spyOn(agent.node.libp2p, 'getConnections').mockReturnValue([{
      remotePeer: { toString: () => curatorPeerId },
      remoteAddr: { toString: () => `/ip4/127.0.0.1/tcp/52633/p2p/${curatorPeerId}` },
    }] as never);

    const responsePromise = joinRequestHandler(agent)(
      encoder.encode(JSON.stringify({
        type: 'join-approved',
        contextGraphId,
        agentAddress: approvedAddress,
        requestGeneration,
        curatorDialAddress,
      })),
      curatorPeerId,
    );

    await approvalWriteStarted;
    let responseSettled = false;
    void responsePromise.then(() => { responseSettled = true; });
    await Promise.resolve();
    expect(responseSettled).toBe(false);
    expect(immediateSync).not.toHaveBeenCalled();

    releaseApprovalWrite();
    const response = JSON.parse(decoder.decode(await responsePromise));

    expect(response).toEqual({ ok: true });
    expect(membershipWrites).toContainEqual(expect.objectContaining({
      contextGraphId,
      principalType: 'agent',
      principalId: approvedAddress,
      status: 'active',
      source: 'join-approved',
      metadata: {
        curatorPeerId,
        curatorDialAddress,
      },
    }));
    expect((agent as any).subscribedContextGraphs.get(contextGraphId)).toMatchObject({
      subscribed: true,
      synced: false,
      sharedMemorySynced: false,
      metaSynced: false,
      pendingMeta: true,
    });
    expect(subscriptionWrites.at(-1)).toMatchObject({
      id: contextGraphId,
      subscribed: true,
      synced: false,
      sharedMemorySynced: false,
      metaSynced: false,
    });
    expect(immediateSync).toHaveBeenCalledWith(
      contextGraphId,
      curatorPeerId,
    );
  });

  it('persists and promotes a matching chain-discovered wire binding on join approval', async () => {
    ({ agent } = await createAgent('PrivateBootstrapWirePromotion'));
    const contextGraphId = 'private-bootstrap-wire-promotion';
    const wireId = ethers.keccak256(ethers.toUtf8Bytes(contextGraphId)).toLowerCase();
    const approvedAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWPrivateBootstrapWirePromotionCurator';
    const requestGeneration = `0x${'9'.repeat(64)}`;
    const subscriptionWrites: any[] = [];
    const internals = agent as any;

    internals.setContextGraphSubscription(wireId, {
      subscribed: false,
      synced: false,
      onChainHash: wireId,
      pendingMeta: true,
    }, { persist: false });
    expect(internals.bindOnChainContextGraphIdFromNameHash(
      wireId,
      '3',
      { persist: false },
    )).toBe(wireId);

    internals.config.contextGraphMembershipStore = {
      upsert: async () => {},
      delete: async () => {},
    };
    internals.config.contextGraphSubscriptionStore = {
      loadAll: async () => [],
      save: async (record: any) => { subscriptionWrites.push({ ...record }); },
      delete: async () => {},
    };
    internals.isTrustedJoinDecisionSender = async () => true;
    internals.runImmediatePostApprovalSync = vi.fn(async () => {});
    await agent.setRequesterJoinRequestPending(
      contextGraphId,
      approvedAddress,
      requestGeneration,
      curatorPeerId,
    );

    const response = JSON.parse(decoder.decode(await joinRequestHandler(agent)(
      encoder.encode(JSON.stringify({
        type: 'join-approved',
        contextGraphId,
        agentAddress: approvedAddress,
        requestGeneration,
      })),
      curatorPeerId,
    )));

    expect(response).toEqual({ ok: true });
    expect(internals.subscribedContextGraphs.has(wireId)).toBe(false);
    expect(internals.subscribedContextGraphs.get(contextGraphId)).toMatchObject({
      subscribed: true,
      onChainId: '3',
      onChainHash: wireId,
    });
    expect(subscriptionWrites).toContainEqual(expect.objectContaining({
      id: contextGraphId,
      subscribed: true,
      onChainId: '3',
      onChainHash: wireId,
    }));
  });

  it('ACKs join-approved without optional persistence stores and starts bootstrap once', async () => {
    ({ agent } = await createAgent('PrivateBootstrapStoreless'));
    const contextGraphId = 'private-bootstrap-storeless';
    const approvedAddress = agent.getDefaultAgentAddress();
    const curatorPeerId = '12D3KooWPrivateBootstrapStorelessCurator';
    const requestGeneration = `0x${'3'.repeat(64)}`;
    (agent as any).config.contextGraphMembershipStore = undefined;
    (agent as any).config.contextGraphSubscriptionStore = undefined;
    (agent as any).isTrustedJoinDecisionSender = async () => true;
    const immediateSync = vi.fn(async () => {});
    const onApproved = vi.fn();
    (agent as any).runImmediatePostApprovalSync = immediateSync;
    (agent as any).eventBus.on(DKGEvent.JOIN_APPROVED, onApproved);
    await agent.setRequesterJoinRequestPending(
      contextGraphId,
      approvedAddress!,
      requestGeneration,
      curatorPeerId,
    );

    const response = JSON.parse(decoder.decode(await joinRequestHandler(agent)(
      encoder.encode(JSON.stringify({
        type: 'join-approved',
        contextGraphId,
        agentAddress: approvedAddress,
        requestGeneration,
      })),
      curatorPeerId,
    )));

    expect(response).toEqual({ ok: true });
    expect((agent as any).subscribedContextGraphs.get(contextGraphId)).toMatchObject({
      subscribed: true,
      synced: false,
      sharedMemorySynced: false,
      metaSynced: false,
      pendingMeta: true,
    });
    expect(immediateSync).toHaveBeenCalledTimes(1);
    expect(immediateSync).toHaveBeenCalledWith(contextGraphId, curatorPeerId);
    expect(onApproved).toHaveBeenCalledTimes(1);
  });

  it('compensates a failed subscription write and applies its retry exactly once', async () => {
    ({ agent } = await createAgent('PrivateBootstrapAtomicRetry'));
    const contextGraphId = 'private-bootstrap-atomic-retry';
    const approvedAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWPrivateBootstrapAtomicCurator';
    const requestGeneration = `0x${'4'.repeat(64)}`;
    const membershipRows = new Map<string, any>();
    const subscriptionRows = new Map<string, any>();
    let failSubscriptionWrite = true;
    const membershipKey = (record: any) =>
      `${record.contextGraphId}:${record.principalType}:${record.principalId.toLowerCase()}`;
    (agent as any).config.contextGraphMembershipStore = {
      loadAll: async () => [...membershipRows.values()],
      upsert: async (record: any) => {
        membershipRows.set(membershipKey(record), { ...record });
      },
      delete: async (cgId: string, principalType: string, principalId: string) => {
        membershipRows.delete(`${cgId}:${principalType}:${principalId.toLowerCase()}`);
      },
    };
    (agent as any).config.contextGraphSubscriptionStore = {
      loadAll: async () => [...subscriptionRows.values()],
      load: async (cgId: string) => subscriptionRows.get(cgId) ?? null,
      save: async (record: any) => {
        // Model a backend that reports failure after applying the write. The
        // compensation must remove both this row and the membership written
        // immediately before it.
        subscriptionRows.set(record.id, { ...record });
        if (failSubscriptionWrite) {
          failSubscriptionWrite = false;
          throw new Error('subscription persistence failed after write');
        }
      },
      delete: async (cgId: string) => { subscriptionRows.delete(cgId); },
    };
    (agent as any).isTrustedJoinDecisionSender = async () => true;
    const immediateSync = vi.fn(async () => {});
    const onApproved = vi.fn();
    (agent as any).runImmediatePostApprovalSync = immediateSync;
    (agent as any).eventBus.on(DKGEvent.JOIN_APPROVED, onApproved);
    await agent.setRequesterJoinRequestPending(
      contextGraphId,
      approvedAddress,
      requestGeneration,
      curatorPeerId,
    );
    const notification = encoder.encode(JSON.stringify({
      type: 'join-approved',
      contextGraphId,
      agentAddress: approvedAddress,
      requestGeneration,
    }));

    await expect(joinRequestHandler(agent)(notification, curatorPeerId))
      .rejects.toThrow('subscription persistence failed after write');
    expect(membershipRows.size).toBe(0);
    expect(subscriptionRows.size).toBe(0);
    expect(await agent.getJoinRequestStatus(contextGraphId, approvedAddress)).toBe('pending');
    expect((agent as any).subscribedContextGraphs.has(contextGraphId)).toBe(false);
    expect((agent as any).localApprovedAgentByCG.has(contextGraphId)).toBe(false);
    expect((agent as any).preferredSyncPeers.has(contextGraphId)).toBe(false);
    expect((agent as any).config.syncContextGraphs ?? []).not.toContain(contextGraphId);
    expect(immediateSync).not.toHaveBeenCalled();
    expect(onApproved).not.toHaveBeenCalled();

    const response = JSON.parse(decoder.decode(
      await joinRequestHandler(agent)(notification, curatorPeerId),
    ));
    expect(response).toEqual({ ok: true });
    expect(membershipRows.size).toBe(1);
    expect(subscriptionRows.get(contextGraphId)).toMatchObject({
      id: contextGraphId,
      subscribed: true,
      synced: false,
      sharedMemorySynced: false,
      metaSynced: false,
      syncScoped: true,
    });
    expect((agent as any).subscribedContextGraphs.get(contextGraphId)).toMatchObject({
      subscribed: true,
      synced: false,
      sharedMemorySynced: false,
      metaSynced: false,
      pendingMeta: true,
    });
    expect(immediateSync).toHaveBeenCalledTimes(1);
    expect(onApproved).toHaveBeenCalledTimes(1);
  });

  it.each(['membership', 'subscription'] as const)(
    'does not ACK join-approved when strict %s persistence fails',
    async (failingStore) => {
      ({ agent } = await createAgent(`PrivateBootstrap${failingStore}`));
      const contextGraphId = `private-bootstrap-${failingStore}-failure`;
      const approvedAddress = agent.getDefaultAgentAddress();
      (agent as any).isTrustedJoinDecisionSender = async () => true;
      let membershipRow: any = {
        contextGraphId,
        principalType: 'agent',
        principalId: approvedAddress,
        status: 'pending',
        source: 'pre-existing',
        updatedAt: 1,
      };
      (agent as any).config.contextGraphMembershipStore = {
        ...(failingStore === 'subscription'
          ? { loadAll: async () => [{ ...membershipRow }] }
          : {}),
        upsert: async (record: any) => {
          if (failingStore === 'membership' && record.source === 'join-approved') {
            throw new Error('membership persistence failed');
          }
          membershipRow = { ...record };
        },
        delete: async () => { membershipRow = undefined; },
      };
      (agent as any).config.contextGraphSubscriptionStore = {
        loadAll: async () => [],
        save: async () => {
          if (failingStore === 'subscription') {
            throw new Error('subscription persistence failed');
          }
        },
        delete: async () => {},
      };
      const immediateSync = vi.fn(async () => {});
      (agent as any).runImmediatePostApprovalSync = immediateSync;
      const requestGeneration = `0x${'2'.repeat(64)}`;
      await agent.setRequesterJoinRequestPending(
        contextGraphId,
        approvedAddress!,
        requestGeneration,
        '12D3KooWPrivateBootstrapFailingCurator',
      );

      await expect(joinRequestHandler(agent)(
        encoder.encode(JSON.stringify({
          type: 'join-approved',
          contextGraphId,
          agentAddress: approvedAddress,
          requestGeneration,
        })),
        '12D3KooWPrivateBootstrapFailingCurator',
      )).rejects.toThrow(`${failingStore} persistence failed`);
      expect(membershipRow).toMatchObject({
        status: 'pending',
        source: 'pre-existing',
      });
      expect(await agent.getJoinRequestStatus(contextGraphId, approvedAddress!)).toBe('pending');
      expect(immediateSync).not.toHaveBeenCalled();
    },
  );

  it('keeps a legacy membership prepare inert until reliable approval replay commits subscription', async () => {
    ({ agent } = await createAgent('PrivateBootstrapLegacyMembershipReplay'));
    const contextGraphId = 'private-bootstrap-legacy-membership-replay';
    const approvedAddress = agent.getDefaultAgentAddress()!;
    const curatorPeerId = '12D3KooWPrivateBootstrapLegacyReplayCurator';
    const requestGeneration = `0x${'8'.repeat(64)}`;
    let membershipRow: any;
    let subscriptionRow: any;
    let failSubscriptionWrite = true;
    const membershipUpsert = vi.fn(async (record: any) => {
      membershipRow = { ...record };
    });
    const membershipDelete = vi.fn(async () => {
      membershipRow = undefined;
    });
    (agent as any).config.contextGraphMembershipStore = {
      // Deliberately no loadAll(): this models a pre-rehydration custom store.
      upsert: membershipUpsert,
      delete: membershipDelete,
    };
    (agent as any).config.contextGraphSubscriptionStore = {
      loadAll: async () => subscriptionRow ? [{ ...subscriptionRow }] : [],
      save: async (record: any) => {
        if (failSubscriptionWrite) {
          failSubscriptionWrite = false;
          throw new Error('subscription persistence failed');
        }
        subscriptionRow = { ...record };
      },
      delete: async () => { subscriptionRow = undefined; },
    };
    (agent as any).isTrustedJoinDecisionSender = async () => true;
    const immediateSync = vi.fn(async () => {});
    const onApproved = vi.fn();
    (agent as any).runImmediatePostApprovalSync = immediateSync;
    (agent as any).eventBus.on(DKGEvent.JOIN_APPROVED, onApproved);
    await agent.setRequesterJoinRequestPending(
      contextGraphId,
      approvedAddress,
      requestGeneration,
      curatorPeerId,
    );
    const notification = encoder.encode(JSON.stringify({
      type: 'join-approved',
      contextGraphId,
      agentAddress: approvedAddress,
      requestGeneration,
    }));

    await expect(joinRequestHandler(agent)(notification, curatorPeerId))
      .rejects.toThrow('subscription persistence failed');
    expect(membershipRow).toMatchObject({ status: 'active', source: 'join-approved' });
    expect(membershipDelete).not.toHaveBeenCalled();
    expect(subscriptionRow).toBeUndefined();
    expect(await agent.getJoinRequestStatus(contextGraphId, approvedAddress)).toBe('pending');
    expect((agent as any).subscribedContextGraphs.has(contextGraphId)).toBe(false);
    expect(immediateSync).not.toHaveBeenCalled();
    expect(onApproved).not.toHaveBeenCalled();

    const response = JSON.parse(decoder.decode(
      await joinRequestHandler(agent)(notification, curatorPeerId),
    ));
    expect(response).toEqual({ ok: true });
    expect(membershipUpsert).toHaveBeenCalledTimes(2);
    expect(subscriptionRow).toMatchObject({ id: contextGraphId, subscribed: true });
    expect(immediateSync).toHaveBeenCalledTimes(1);
    expect(onApproved).toHaveBeenCalledTimes(1);
  });

  it('refreshes an already-member delegation before sending join-approved', async () => {
    const created = await createAgent('PrivateBootstrapAlreadyMember');
    agent = created.agent;
    const contextGraphId = 'private-bootstrap-already-member';
    // Exercise a CG curated by a non-default local agent. The P2P handler must
    // thread that actual owner into the delegation refresh rather than relying
    // on the node/default-agent fallback.
    const nonDefaultOwner = agentFromPrivateKey(
      ethers.Wallet.createRandom().privateKey,
      'non-default-curator',
    );
    (agent as any).localAgents.set(nonDefaultOwner.agentAddress, nonDefaultOwner);
    const owner = nonDefaultOwner.agentAddress;
    expect(owner).toMatch(/^0x[0-9a-f]{40}$/i);

    await agent.createContextGraph({
      id: contextGraphId,
      name: 'Private bootstrap already-member test',
      accessPolicy: 1,
      callerAgentAddress: owner,
    });

    const member = ethers.Wallet.createRandom();
    await (agent as any).persistAgentToStore(agentFromPrivateKey(member.privateKey, 'member'));
    await agent.inviteAgentToContextGraph(contextGraphId, member.address, owner);

    const delegateePeerId = '12D3KooWPrivateBootstrapFreshPeer';
    const delegateeOpKey = ethers.Wallet.createRandom().address;
    const issuedAtMs = Date.now();
    const delegation = await signAgentDelegation({
      agentAddress: member.address,
      scope: joinDelegationScope(created.chain.deploymentId, contextGraphId),
      issuedAtMs,
      expiresAtMs: issuedAtMs + 60_000,
      delegateePeerId,
      delegateeOpKey,
      agentPrivateKey: member.privateKey,
    });

    const actualPrepare = agent.prepareInviteAgentToContextGraph.bind(agent);
    const actualCommitPrepared = agent.commitPreparedInviteAgentToContextGraph.bind(agent);
    let persistenceFinished = false;
    let profilePublishedAfterPersistence = false;
    let notificationObservedPersistence = false;
    let notificationObservedProfile = false;
    (agent as any).prepareInviteAgentToContextGraph = async (
      ...args: Parameters<typeof actualPrepare>
    ) => {
      expect(args[4]).toEqual(delegation);
      expect(args[3]?.toLowerCase()).toBe(owner.toLowerCase());
      return actualPrepare(...args);
    };
    (agent as any).commitPreparedInviteAgentToContextGraph = async (
      ...args: Parameters<typeof actualCommitPrepared>
    ) => {
      await actualCommitPrepared(...args);
      persistenceFinished = true;
    };
    (agent as any).reannounceApprovalAuthorityProfile = async () => {
      profilePublishedAfterPersistence = persistenceFinished;
    };
    (agent as any).notifyJoinApproval = async () => {
      notificationObservedPersistence = persistenceFinished;
      notificationObservedProfile = profilePublishedAfterPersistence;
    };

    const response = JSON.parse(decoder.decode(await joinRequestHandler(agent)(
      encoder.encode(JSON.stringify({
        contextGraphId,
        delegation,
        agentName: 'existing-member',
        requestGeneration: agent.getJoinRequestGeneration(delegation),
      })),
      delegateePeerId,
    )));

    expect(response).toEqual({ ok: true, status: 'approved', alreadyMember: true });
    expect(notificationObservedPersistence).toBe(true);
    expect(profilePublishedAfterPersistence).toBe(true);
    expect(notificationObservedProfile).toBe(true);
    expect((await (agent as any).getContextGraphAllowedDelegateePeers(contextGraphId))
      .get(member.address.toLowerCase())).toContain(delegateePeerId);
    expect((await (agent as any).getContextGraphAllowedDelegateeKeys(contextGraphId))
      .get(member.address.toLowerCase())).toContain(delegateeOpKey.toLowerCase());

    const carrierMismatch = await signAgentDelegation({
      agentAddress: member.address,
      scope: joinDelegationScope(created.chain.deploymentId, contextGraphId),
      issuedAtMs: issuedAtMs + 1,
      expiresAtMs: issuedAtMs + 60_000,
      delegateePeerId: '12D3KooWSignedButNotCarrier',
      delegateeOpKey: ethers.Wallet.createRandom().address,
      agentPrivateKey: member.privateKey,
    });
    const mismatchResponse = JSON.parse(decoder.decode(await joinRequestHandler(agent)(
      encoder.encode(JSON.stringify({
        contextGraphId,
        delegation: carrierMismatch,
        requestGeneration: agent.getJoinRequestGeneration(carrierMismatch),
      })),
      '12D3KooWDifferentCarrier',
    )));
    expect(mismatchResponse.ok).toBe(false);
    expect(mismatchResponse.error).toContain('carrier mismatch');

    const staleDelegation = await signAgentDelegation({
      ...delegation,
      issuedAtMs: issuedAtMs - 1,
      agentPrivateKey: member.privateKey,
    });
    const staleResponse = JSON.parse(decoder.decode(await joinRequestHandler(agent)(
      encoder.encode(JSON.stringify({
        contextGraphId,
        delegation: staleDelegation,
        requestGeneration: agent.getJoinRequestGeneration(staleDelegation),
      })),
      delegateePeerId,
    )));
    expect(staleResponse.ok).toBe(false);
    expect(staleResponse.error).toContain('Stale already-member delegation refresh');

    const conflictingDelegation = await signAgentDelegation({
      ...delegation,
      delegateeOpKey: ethers.Wallet.createRandom().address,
      agentPrivateKey: member.privateKey,
    });
    const conflictResponse = JSON.parse(decoder.decode(await joinRequestHandler(agent)(
      encoder.encode(JSON.stringify({
        contextGraphId,
        delegation: conflictingDelegation,
        requestGeneration: agent.getJoinRequestGeneration(conflictingDelegation),
      })),
      delegateePeerId,
    )));
    expect(conflictResponse.ok).toBe(false);
    expect(conflictResponse.error).toContain('Conflicting already-member delegation refresh');

    // Exact same-timestamp credential replay is idempotent and remains valid.
    const idempotentResponse = JSON.parse(decoder.decode(await joinRequestHandler(agent)(
      encoder.encode(JSON.stringify({
        contextGraphId,
        delegation,
        requestGeneration: agent.getJoinRequestGeneration(delegation),
      })),
      delegateePeerId,
    )));
    expect(idempotentResponse).toEqual({ ok: true, status: 'approved', alreadyMember: true });
  });

  it('serializes concurrent already-member refreshes so an older delayed write cannot replace a newer credential', async () => {
    const created = await createAgent('PrivateBootstrapConcurrentMember');
    agent = created.agent;
    const contextGraphId = 'private-bootstrap-concurrent-member';
    const owner = agent.getDefaultAgentAddress();
    expect(owner).toMatch(/^0x[0-9a-f]{40}$/i);

    await agent.createContextGraph({
      id: contextGraphId,
      name: 'Private bootstrap concurrent member test',
      accessPolicy: 1,
      callerAgentAddress: owner,
    });

    const member = ethers.Wallet.createRandom();
    await (agent as any).persistAgentToStore(agentFromPrivateKey(member.privateKey, 'member'));
    await agent.inviteAgentToContextGraph(contextGraphId, member.address, owner);

    const oldPeerId = '12D3KooWPrivateBootstrapOlderPeer';
    const newPeerId = '12D3KooWPrivateBootstrapNewerPeer';
    const oldOpKey = ethers.Wallet.createRandom().address;
    const newOpKey = ethers.Wallet.createRandom().address;
    const oldIssuedAtMs = Date.now();
    const newIssuedAtMs = oldIssuedAtMs + 1;
    const scope = joinDelegationScope(created.chain.deploymentId, contextGraphId);
    const oldDelegation = await signAgentDelegation({
      agentAddress: member.address,
      scope,
      issuedAtMs: oldIssuedAtMs,
      expiresAtMs: oldIssuedAtMs + 60_000,
      delegateePeerId: oldPeerId,
      delegateeOpKey: oldOpKey,
      agentPrivateKey: member.privateKey,
    });
    const newDelegation = await signAgentDelegation({
      agentAddress: member.address,
      scope,
      issuedAtMs: newIssuedAtMs,
      expiresAtMs: newIssuedAtMs + 60_000,
      delegateePeerId: newPeerId,
      delegateeOpKey: newOpKey,
      agentPrivateKey: member.privateKey,
    });

    let releaseOldWrite!: () => void;
    let markOldWriteStarted!: () => void;
    const oldWriteStarted = new Promise<void>((resolve) => {
      markOldWriteStarted = resolve;
    });
    const oldWriteBlocked = new Promise<void>((resolve) => {
      releaseOldWrite = resolve;
    });
    let newWriteStarted = false;
    const inviteOrder: string[] = [];
    const preparedPeers = new WeakMap<object, string>();
    const actualPrepare = agent.prepareInviteAgentToContextGraph.bind(agent);
    (agent as any).prepareInviteAgentToContextGraph = async (
      ...args: Parameters<typeof actualPrepare>
    ) => {
      const prepared = await actualPrepare(...args);
      preparedPeers.set(prepared, args[4]?.delegateePeerId ?? '<missing>');
      return prepared;
    };
    const actualCommitPrepared = agent.commitPreparedInviteAgentToContextGraph.bind(agent);
    (agent as any).commitPreparedInviteAgentToContextGraph = async (
      ...args: Parameters<typeof actualCommitPrepared>
    ) => {
      const peerId = preparedPeers.get(args[2]) ?? '<missing>';
      inviteOrder.push(`${peerId}:start`);
      if (peerId === oldPeerId) {
        markOldWriteStarted();
        await oldWriteBlocked;
      } else if (peerId === newPeerId) {
        newWriteStarted = true;
      }
      await actualCommitPrepared(...args);
      inviteOrder.push(`${peerId}:finish`);
    };
    (agent as any).notifyJoinApproval = vi.fn(async () => {});

    const handler = joinRequestHandler(agent);
    const oldResponsePromise = handler(
      encoder.encode(JSON.stringify({
        contextGraphId,
        delegation: oldDelegation,
        requestGeneration: agent.getJoinRequestGeneration(oldDelegation),
      })),
      oldPeerId,
    );
    await oldWriteStarted;

    let newResponseSettled = false;
    const newResponsePromise = handler(
      encoder.encode(JSON.stringify({
        contextGraphId,
        delegation: newDelegation,
        requestGeneration: agent.getJoinRequestGeneration(newDelegation),
      })),
      newPeerId,
    );
    void newResponsePromise.then(
      () => { newResponseSettled = true; },
      () => { newResponseSettled = true; },
    );
    // Both handlers are live concurrently, but the newer request must remain
    // queued before its membership read/write while the older commit owns the
    // per-CG admission lock.
    await new Promise((resolve) => setTimeout(resolve, 50));
    const escapedQueueBeforeOldWrite = newWriteStarted || newResponseSettled;

    releaseOldWrite();
    const [oldResponse, newResponse] = await Promise.all([
      oldResponsePromise,
      newResponsePromise,
    ]).then((responses) => responses.map((bytes) => JSON.parse(decoder.decode(bytes))));

    expect(escapedQueueBeforeOldWrite).toBe(false);
    expect(oldResponse).toEqual({ ok: true, status: 'approved', alreadyMember: true });
    expect(newResponse).toEqual({ ok: true, status: 'approved', alreadyMember: true });
    expect(inviteOrder).toEqual([
      `${oldPeerId}:start`,
      `${oldPeerId}:finish`,
      `${newPeerId}:start`,
      `${newPeerId}:finish`,
    ]);
    expect((await agent.getContextGraphAllowedDelegateePeers(contextGraphId))
      .get(member.address.toLowerCase())).toEqual([newPeerId]);
    expect((await agent.getContextGraphAllowedDelegateeKeys(contextGraphId))
      .get(member.address.toLowerCase())).toEqual([newOpKey.toLowerCase()]);
    });
  it('keeps join-approval snapshot and compensation inside the per-CG write lanes', async () => {
    ({ agent } = await createAgent('PrivateBootstrapSerializedCompensation'));
    const contextGraphId = 'private-bootstrap-serialized-compensation';
    const approvedAddress = agent.getDefaultAgentAddress()!;
    const subscriptionRows = new Map<string, any>();
    const membershipRows = new Map<string, any>();
    let signalFirstSave!: () => void;
    let releaseFirstSave!: () => void;
    const firstSaveStarted = new Promise<void>((resolve) => { signalFirstSave = resolve; });
    const firstSaveGate = new Promise<void>((resolve) => { releaseFirstSave = resolve; });
    let saveCount = 0;
    (agent as any).config.contextGraphSubscriptionStore = {
      load: async (id: string) => subscriptionRows.get(id) ?? null,
      loadAll: async () => [...subscriptionRows.values()],
      save: async (record: any) => {
        saveCount += 1;
        if (saveCount === 1) {
          signalFirstSave();
          await firstSaveGate;
        }
        subscriptionRows.set(record.id, { ...record });
        if (record.name === 'approval-B') throw new Error('approval B save failed after write');
      },
      delete: async (id: string) => { subscriptionRows.delete(id); },
    };
    const membershipKey = (record: any) =>
      `${record.contextGraphId}:${record.principalType}:${record.principalId.toLowerCase()}`;
    (agent as any).config.contextGraphMembershipStore = {
      loadAll: async () => [...membershipRows.values()],
      upsert: async (record: any) => { membershipRows.set(membershipKey(record), { ...record }); },
      delete: async (cgId: string, principalType: string, principalId: string) => {
        membershipRows.delete(`${cgId}:${principalType}:${principalId.toLowerCase()}`);
      },
    };

    const subscriptionA = { subscribed: true, name: 'ordinary-A' };
    (agent as any).subscribedContextGraphs.set(contextGraphId, subscriptionA);
    const saveA = (agent as any).persistContextGraphSubscription(contextGraphId);
    await firstSaveStarted;

    const subscriptionC = { subscribed: true, name: 'ordinary-C' };
    (agent as any).subscribedContextGraphs.set(contextGraphId, subscriptionC);
    const saveC = (agent as any).persistContextGraphSubscription(contextGraphId);
    const approvalB = (agent as any).persistJoinApprovalStateStrict(
      contextGraphId,
      {
        contextGraphId,
        principalType: 'agent',
        principalId: approvedAddress,
        role: 'participant',
        status: 'active',
        source: 'join-approved',
      },
      { subscribed: true, name: 'approval-B' },
    );
    releaseFirstSave();

    await expect(Promise.all([saveA, saveC])).resolves.toEqual([undefined, undefined]);
    await expect(approvalB).rejects.toThrow('approval B save failed after write');
    expect(subscriptionRows.get(contextGraphId)).toMatchObject({ name: 'ordinary-C' });
    expect(membershipRows.size).toBe(0);
  });
});
