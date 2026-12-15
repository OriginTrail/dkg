// SPDX-License-Identifier: Apache-2.0
import { UnansweredAuthorityRecheck } from '../src/internal/unanswered-authority-recheck.js';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { DKG_ONTOLOGY, WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
  computeWorkspaceAgentEncryptionKeyRevocationPayload, contextGraphDataUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import type { OxigraphStore, Quad } from '@origintrail-official/dkg-storage';
import { WorkspaceCryptoMethods } from '../src/dkg-agent-crypto.js';
import { SwmSubstrateMethods } from '../src/dkg-agent-swm-substrate.js';
import { CONTEXT_GRAPH_ID, JOIN_KEY_CACHE_GRAPH, PROFILE_GRAPH, ROUTES_CHANGED, TRANSPORT_CHANGED,
  signedKeyFixture, signedKeyQuads } from './_helpers/signed-private-keys.js';
import { projectedStoreFixture } from './_helpers/projected-store.js';

describe('recipient authority during SWM gossip reconciliation', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => {
    await Promise.all(stores.splice(0).map(store => store.close()));
  });

  /**
   * The recipient resolver over the real store wrapper and metadata
   * projection, with the real SWM gossip reconcile of the same graph running
   * before and after the work of every authority read that follows the first.
   * Each stability attempt of the resolver therefore has reconciles inside
   * its window; `duringFinalAuthorityRead` adds a real change to the first.
   */
  function recipientHostUnderGossipReconciles(options: {
    transport: () =>
      | { kind: 'private-roster'; participantAgents: readonly string[] }
      | { kind: 'legacy-unregistered' };
    duringFinalAuthorityRead?: () => Promise<unknown>;
  }) {
    const { innerStore, store, projection } = projectedStoreFixture();
    stores.push(innerStore);
    // A live session whose member subscription for the graph is installed:
    // the reconcile refreshes the policy view, re-checks access and returns.
    const reconcileHost = {
      gossipSession: {
        active: true, acceptingReconciles: true, authorityRecheck: new UnansweredAuthorityRecheck(),
        live: () => ({ manager: {} }),
        sharedMemoryGossipRegistered: new Set([CONTEXT_GRAPH_ID]),
      },
      subscribedContextGraphs: new Map([[CONTEXT_GRAPH_ID, { subscribed: true }]]),
      contextGraphMetaProjection: projection,
      gossipWireIdFor: (contextGraphId: string) => contextGraphId,
      rfc64LegacySwmMemberTransportAllowedForContextGraph: () => true,
      resolveSharedMemoryReadAdmission: vi.fn(async () => ({ outcome: 'allowed' as const })),
    };
    const reconciles: Promise<void>[] = [];
    const reconcile = (): void => {
      reconciles.push(SwmSubstrateMethods.prototype.reconcileSharedMemoryGossipSubscription
        .call(reconcileHost as never, CONTEXT_GRAPH_ID));
    };
    let transportReads = 0;
    const host = {
      store,
      contextGraphMetaProjection: projection,
      resolveSwmTransportAuthority: vi.fn(async () => {
        transportReads += 1;
        if (transportReads > 1) {
          reconcile();
          if (transportReads === 2) await options.duringFinalAuthorityRead?.();
          reconcile();
        }
        return options.transport();
      }),
      // As the agent's own lookup: the peer gate of the cached policy view.
      getContextGraphAllowedPeers: vi.fn(async () => {
        const peers = (await projection.get(CONTEXT_GRAPH_ID)).allowedPeers;
        return peers.length > 0 ? peers : null;
      }),
      ensureAgentsInOnDemandPhonebook: vi.fn(),
    };
    return { store, projection, host, reconcileHost, reconciles };
  }

  function allowedPeerQuad(peerId: string): Quad {
    return {
      subject: contextGraphDataUri(CONTEXT_GRAPH_ID),
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_PEER,
      object: `"${peerId}"`,
      graph: contextGraphMetaUri(CONTEXT_GRAPH_ID),
    };
  }

  it('does not spend stability attempts on gossip reconciles of the graph', async () => {
    const member = ethers.Wallet.createRandom();
    const peerId = '12D3KooWAcceptedPrivateReconcilePeer';
    const { store, projection, host, reconcileHost, reconciles } =
      recipientHostUnderGossipReconciles({
        transport: () => ({ kind: 'private-roster', participantAgents: [member.address] }),
      });
    await store.insert([...signedKeyQuads(member, peerId), allowedPeerQuad(peerId)]);
    const nodeWide = projection.readAuthorityFactsRevision;
    const perGraph = projection.readContextGraphAuthorityFactsRevision(CONTEXT_GRAPH_ID);

    await expect(WorkspaceCryptoMethods.prototype
      .resolveWorkspaceAgentRecipientsForCurrentAuthority.call(host as never, {
        contextGraphId: CONTEXT_GRAPH_ID,
      })).resolves.toMatchObject({
        requiresEncryption: true,
        recipients: [expect.objectContaining({
          agentAddress: ethers.getAddress(member.address),
          peerId,
        })],
      });
    await Promise.all(reconciles);

    // One authority read to classify the graph and one to confirm it: the
    // reconciles changed no fact, so nothing was resolved a second time.
    expect(host.resolveSwmTransportAuthority).toHaveBeenCalledTimes(2);
    expect(host.getContextGraphAllowedPeers).toHaveBeenCalledTimes(1);
    expect(reconciles).toHaveLength(2);
    expect(reconcileHost.resolveSharedMemoryReadAdmission).toHaveBeenCalledTimes(2);
    expect(projection.readAuthorityFactsRevision).toBe(nodeWide);
    expect(projection.readContextGraphAuthorityFactsRevision(CONTEXT_GRAPH_ID)).toBe(perGraph);
  });

  /** What one scenario may read and change while the recipients resolve. */
  interface RecipientChangeContext {
    readonly store: ReturnType<typeof recipientHostUnderGossipReconciles>['store'];
    readonly member: ethers.HDNodeWallet;
    readonly memberUri: string;
    readonly memberKey: ReturnType<typeof signedKeyFixture>;
    readonly peerId: string;
    readonly other: ethers.HDNodeWallet;
    readonly otherPeerId: string;
    /** What the authority reads return. */
    readonly authority: { roster: string[]; rosterGoverns: boolean };
  }

  interface RecipientChangeScenario {
    readonly change: string;
    /** The facts the store holds before the recipients resolve. */
    readonly seed: (context: RecipientChangeContext) => Quad[];
    /** The change, applied during the first confirmation read. */
    readonly apply: (context: RecipientChangeContext) => Promise<unknown>;
    /** The authority-facts revisions the change itself moves. */
    readonly moves: 'neither' | 'node-wide' | 'both';
    /** A message pattern, or the authority error's reason and the check that raised it. */
    readonly rejects: RegExp | { reason: string; detail: string };
  }

  /** The confirmation read no longer matched the roster the keys were resolved for. */
  /** Both members' keys in the profile graph, and a peer gate that names both peers. */
  const profileKeysBehindPeerGate = (context: RecipientChangeContext): Quad[] => [
    ...context.memberKey.quads,
    ...signedKeyQuads(context.other, context.otherPeerId),
    allowedPeerQuad(context.peerId),
    allowedPeerQuad(context.otherPeerId),
  ];

  const recipientChangeScenarios: RecipientChangeScenario[] = [
    {
      change: 'a member leaves the roster',
      seed: profileKeysBehindPeerGate,
      apply: async ({ authority, member }) => { authority.roster = [member.address]; },
      moves: 'neither',
      rejects: TRANSPORT_CHANGED,
    },
    {
      // What a receiver selection transition does to an accepted private
      // graph: its reconcile runs, and the roster stops governing transport.
      change: 'the accepted roster stops governing transport',
      seed: profileKeysBehindPeerGate,
      apply: async ({ authority }) => { authority.rosterGoverns = false; },
      moves: 'neither',
      rejects: TRANSPORT_CHANGED,
    },
    {
      change: 'a recipient key is revoked in the profile graph',
      seed: profileKeysBehindPeerGate,
      apply: ({ store, member, memberUri, memberKey }) => {
        const revokedAt = new Date().toISOString();
        const proof = member.signingKey.sign(ethers.hashMessage(
          computeWorkspaceAgentEncryptionKeyRevocationPayload({
            agentAddress: member.address,
            encryptionKeyAlgorithm: WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
            publicKeyBytes: memberKey.publicKeyBytes,
            revokedAt,
          }),
        )).serialized;
        return store.insert([
          [DKG_ONTOLOGY.DKG_REVOKED_AT, `"${revokedAt}"`],
          [DKG_ONTOLOGY.DKG_REVOKED_BY, memberUri],
          [DKG_ONTOLOGY.DKG_ENCRYPTION_KEY_REVOCATION_PROOF, `"${proof}"`],
        ].map(([predicate, object]) => ({
          subject: memberKey.recipientKeyId,
          predicate,
          object,
          graph: PROFILE_GRAPH,
        })));
      },
      moves: 'node-wide',
      rejects: /public encryption keys.*revoked/,
    },
    {
      change: 'a peer route is removed in the profile graph',
      seed: profileKeysBehindPeerGate,
      apply: ({ store, memberUri }) => store.deleteByPattern({
        graph: PROFILE_GRAPH,
        subject: memberUri,
        predicate: DKG_ONTOLOGY.DKG_PEER_ID,
      }),
      moves: 'both',
      rejects: /has no recipient key advertised by a peer in the context graph allowlist/,
    },
    {
      change: 'a peer route is replaced in the join key cache',
      // The member's key lives in the join key cache and the peer gate is
      // open. The replacement keeps the key, its algorithm and its proof and
      // changes the peer route alone, so only the comparison of the resolved
      // routes can refuse the recipients.
      seed: ({ memberKey, other, otherPeerId }) => [
        ...memberKey.quads.map((quad) => ({ ...quad, graph: JOIN_KEY_CACHE_GRAPH })),
        ...signedKeyQuads(other, otherPeerId),
      ],
      apply: ({ store, memberKey, memberUri }) => store.replaceSubject!(
        JOIN_KEY_CACHE_GRAPH,
        memberUri,
        memberKey.quads.map((quad) => ({
          ...quad,
          graph: JOIN_KEY_CACHE_GRAPH,
          ...(quad.predicate === DKG_ONTOLOGY.DKG_PEER_ID
            ? { object: '"12D3KooWAcceptedPrivateReconcileNewRoute"' }
            : {}),
        })),
      ),
      moves: 'node-wide',
      rejects: ROUTES_CHANGED,
    },
    {
      change: 'a peer leaves the allowlist of the graph',
      seed: profileKeysBehindPeerGate,
      apply: ({ store, peerId }) => store.deleteByPattern({
        graph: contextGraphMetaUri(CONTEXT_GRAPH_ID),
        subject: contextGraphDataUri(CONTEXT_GRAPH_ID),
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_PEER,
        object: `"${peerId}"`,
      }),
      moves: 'both',
      rejects: /has no recipient key advertised by a peer in the context graph allowlist/,
    },
  ];

  it.each(recipientChangeScenarios)('still fails closed when $change between gossip reconciles', async (scenario) => {
    const member = ethers.Wallet.createRandom();
    const other = ethers.Wallet.createRandom();
    const peerId = '12D3KooWAcceptedPrivateReconcileMemberPeer';
    const authority = { roster: [member.address, other.address], rosterGoverns: true };
    let context!: RecipientChangeContext;
    const { store, projection, host, reconciles } = recipientHostUnderGossipReconciles({
      transport: () => (authority.rosterGoverns
        ? { kind: 'private-roster', participantAgents: [...authority.roster] }
        : { kind: 'legacy-unregistered' }),
      duringFinalAuthorityRead: () => scenario.apply(context),
    });
    context = {
      store,
      member,
      memberUri: `did:dkg:agent:${ethers.getAddress(member.address)}`,
      memberKey: signedKeyFixture(member, peerId),
      peerId,
      other,
      otherPeerId: '12D3KooWAcceptedPrivateReconcileOtherPeer',
      authority,
    };
    await store.insert(scenario.seed(context));
    const nodeWide = projection.readAuthorityFactsRevision;
    const perGraph = projection.readContextGraphAuthorityFactsRevision(CONTEXT_GRAPH_ID);

    const resolution = WorkspaceCryptoMethods.prototype
      .resolveWorkspaceAgentRecipientsForCurrentAuthority.call(host as never, {
        contextGraphId: CONTEXT_GRAPH_ID,
      });
    await (scenario.rejects instanceof RegExp
      ? expect(resolution).rejects.toThrow(scenario.rejects)
      : expect(resolution).rejects.toMatchObject(scenario.rejects));
    await Promise.all(reconciles);

    // Refused on the first confirmation read, as without the reconciles.
    expect(host.resolveSwmTransportAuthority).toHaveBeenCalledTimes(2);
    expect(reconciles).toHaveLength(2);
    // Only the change itself moved a revision, and only the ones it belongs to.
    expect(projection.readAuthorityFactsRevision !== nodeWide).toBe(scenario.moves !== 'neither');
    expect(projection.readContextGraphAuthorityFactsRevision(CONTEXT_GRAPH_ID) !== perGraph)
      .toBe(scenario.moves === 'both');
  });

});
