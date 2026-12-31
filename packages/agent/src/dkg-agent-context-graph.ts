// SPDX-License-Identifier: Apache-2.0
/**
 * Context-graph lifecycle methods (create / register / invite / remove /
 * rename / allowed-agents) extracted from dkg-agent.ts as a mixin holder.
 * Methods use the composed DKGAgent via applyMixins and DKGAgentBase state.
 */

import { contextGraphPublishTopic, contextGraphDataGraphUri, contextGraphMetaGraphUri, contextGraphDataUri, contextGraphMetaUri, encodePublishRequest, SYSTEM_CONTEXT_GRAPHS, DKG_ONTOLOGY, createOperationContext, escapeSparqlLiteral, CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE, contextGraphMetadataGraphs, contextGraphMetadataHomeGraph, type ContextGraphIdV1, type EvmAddressV1, type NetworkIdV1, assertRdfLiteralMutf8Safe } from '@origintrail-official/dkg-core';
import { GraphManager, deleteByPatternWithoutCount, type Quad } from '@origintrail-official/dkg-storage';
import { classifyContextGraphRegistrationFailure, CONTEXT_GRAPH_AUTHORITY_RPC_SITES as CG_AUTH_RPC_SITES, shortRpcText, withRpcUsageSite, type BeforeRegistrationBroadcast, type ContextGraphStorageEntry, type CreateOnChainContextGraphResult } from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import { assertMayStartContextGraph, assertNewContextGraphNameFree } from './context-graph-names.js';
import { buildAuthoritativePublicMetaQuads } from './context-graph-public-meta-proof.js';
import { replaceContextGraphMetadataFact } from './context-graph-metadata-fact.js';
import { addExternalAuthorCuratorAsParticipant, isExternalAuthorCurator, isNodeHeldCurator } from './external-author-curator.js';
import { heldAuthorSigner } from './author-signer.js';
import { rfc64AuthorDigestSignerV1 } from './rfc64/control-envelope-signer-v1.js';
import { resolveContextGraphRegistrationOwner, storeContextGraphRegistrationOwner } from './context-graph-registration-owner.js';
import { addRegistrationParticipantAgent, heldBackRegistrationRoster } from './context-graph-registration-roster.js';
import { chainAuthorityReadBudgetsOf } from './chain-authority-read-budgets.js';
import { lookUpOpenContextGraphRegistration, openContextGraphRegistrationError, requireStrictEoaCuratorMatch, sendOpenContextGraphRegistrationAgain, StrictEoaCuratorMatchError, unusedWhilePending, type OpenContextGraphRegistration } from './context-graph-open-registration.js';
import { agentsMissingFrom, ContextGraphNameTakenError, findOwnContextGraphRegistration, looksUpContextGraphNames, readOwnContextGraphRegistration, tookOverRegistration, type ContextGraphNameClaim } from './context-graph-registered-name.js';
import { RFC64_UNREGISTERED_REPLICA_AUTHORITY_PREDICATE_V1, mintRfc64UnregisteredReplicaAuthoritySeedV1, type Rfc64MintedUnregisteredReplicaAuthoritySeedV1 } from './rfc64/unregistered-replica-authority-v1.js';
import { type SignedAgentDelegation } from './auth/agent-delegation.js';
import { applyReadmissions, prepareReadmission, removalRows, type Readmissions } from './member-readmission.js';
import { encodeSignedDelegation, SIGNED_DELEGATION_PREDICATE } from './private-graph-member-proof.js';
import { BEACON_ACCESS_POLICY_CURATED } from './swm/cg-discovery-beacon.js';
import { toLibp2pPeerId } from './p2p/peer-id.js';
import { LOCAL_ACCESS_OPEN, LOCAL_ACCESS_CURATED, EVM_PUBLISH_CURATED, EVM_PUBLISH_OPEN, MAX_CONTEXT_GRAPH_PARTICIPANT_AGENTS } from './dkg-agent-constants.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import { beginContextGraphRegistration, endPendingContextGraphRegistration, isStillPending, LocalContextGraphRegistrationStatusStore, requireMembersChangeable, requireNoRunningRegistration, whileRegistering } from './local-context-graph-registration-status.js';
import { storeAdmissionRetrier } from './store-admission-retry.js';
import type { DKGAgent } from './dkg-agent.js';
import { createLocalContextGraphOriginMembershipRecord } from './local-context-graph-provenance.js';
import type { ContextGraphJoinAdmissionLockToken } from './context-graph-join-admission-lock.js';
import type { PreparedContextGraphMembershipMutation } from './context-graph-membership-mutation.js';
import { commitRegisteredParticipantMutation, LIVE_PARTICIPANT_MUTATION_AUTHORITY_READ, prepareRegisteredParticipantMutation, type PreparedRegisteredParticipantMutation } from './registered-context-graph-participant-mutation.js';

/* eslint-disable @typescript-eslint/no-this-alias */

interface ContextGraphAgentInviteMutationPlan {
  contextGraphId: string;
  agentAddress: string;
  delegation?: SignedAgentDelegation;
  alreadyAllowed: boolean;
  noOp: boolean;
  cgMetaGraph: string;
  delegationUri?: string;
  quadsToInsert: Quad[];
  curatorAgentAddress?: string;
  registeredParticipantMutation: PreparedRegisteredParticipantMutation;
  readmissions: Readmissions;
}

export type PreparedContextGraphAgentInviteMutation =
  PreparedContextGraphMembershipMutation<ContextGraphAgentInviteMutationPlan>;

export class ContextGraphMethods extends DKGAgentBase {
  async createContextGraph(this: DKGAgent, opts: {
    id: string;
    name: string;
    description?: string;
    replicationPolicy?: string;
    accessPolicy?: number;
    /** @deprecated Use allowedAgents. Peer allowlist for curated CGs. */
    allowedPeers?: string[];
    /** Agent address allowlist for curated CGs. Omit for open CGs. */
    allowedAgents?: string[];
    /** Participant agent addresses for on-chain context graphs. */
    participantAgents?: string[];
    /**
     * Optional contribution-policy override persisted at create time
     * so the deferred-registration path
     * (auto-register-on-first-VM-publish at memory.ts) preserves the
     * user's create-time choice. `0` = curators-only, `1` = open.
     * When omitted, registration derives the default from accessPolicy.
     */
    publishPolicy?: number;
    /**
     * Optional PCA (publish-curated-authority) account id persisted
     * at create time. When set, registerContextGraph uses it to
     * register the CG under a delegated authority instead of the
     * raw EOA-curated path. Persisted alongside publishPolicy for
     * the same deferred-registration reason — without persistence,
     * auto-register would silently drop PCA-curated configs.
     */
    publishAuthorityAccountId?: bigint | string | number;
    /** When true, skips gossip subscription and broadcast. Data stays local-only. */
    private?: boolean;
    /** Caller's agent address (resolved from token). Used for curator/creator triples. */
    callerAgentAddress?: string;
  }): Promise<void> {
    const ctx = createOperationContext('system');
    const gm = new GraphManager(this.store);
    gm.assertNewContextGraphId(opts.id);
    // OT-RFC-56 §4.6: name/description land as raw literals in a
    // network-replicated graph — enforce the protocol limit before ANY
    // side effect (see ensureContextGraphLocal for the incident context).
    assertRdfLiteralMutf8Safe(`"${opts.name}"`, {
      label: 'contextGraph.name', subject: opts.id, predicate: DKG_ONTOLOGY.SCHEMA_NAME,
    });
    if (opts.description) {
      assertRdfLiteralMutf8Safe(`"${opts.description}"`, {
        label: 'contextGraph.description', subject: opts.id, predicate: DKG_ONTOLOGY.SCHEMA_DESCRIPTION,
      });
    }
    const contextGraphUri = `did:dkg:context-graph:${opts.id}`;
    const ontologyGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    const cgMetaGraph = contextGraphMetaGraphUri(opts.id);
    const now = new Date().toISOString();
    assertMayStartContextGraph(this, opts.id, opts.callerAgentAddress);
    // Only the existence check waits out a busy store; a retried declaration could land after a competing create.
    const admitStoreStep = storeAdmissionRetrier(`Context graph "${opts.id}" create`, (line) => this.log.info(ctx, line));

    const exists = await admitStoreStep(() => this.contextGraphExists(opts.id));
    if (exists) {
      throw new Error(`Context graph "${opts.id}" already exists`);
    }
    await admitStoreStep(() => assertNewContextGraphNameFree(this, opts.id, opts.callerAgentAddress));

    const hasLocalAccessControl = opts.accessPolicy === LOCAL_ACCESS_CURATED
      || opts.private === true
      || !!opts.allowedAgents?.length
      || !!opts.allowedPeers?.length;
    if (opts.participantAgents && opts.participantAgents.length > 0 && !hasLocalAccessControl) {
      throw new Error(
        'participantAgents are on-chain registration metadata for curated context graphs. ' +
        'Set accessPolicy: 1 (or private: true) and use allowedAgents for local access control.',
      );
    }

    const isCurated = opts.accessPolicy === LOCAL_ACCESS_CURATED
      || (opts.allowedAgents && opts.allowedAgents.length > 0)
      || (opts.allowedPeers && opts.allowedPeers.length > 0);
    // OT-RFC-38 / LU-6 Phase B (Codex PR #610 fd5b31f1 fix): persist
    // `publishPolicy` and `publishAuthorityAccountId` when supplied.
    // Pre-fix, both were register-time-only — fine in the original
    // "register synchronously at create-time" model. But this PR made
    // deferred registration the default (`memory.ts` auto-registers
    // on first VM publish, no longer requiring the user to call
    // `/register` first). Without persistence, the auto-register call
    // forwarded only `callerAgentAddress`, silently dropping the
    // user's create-time choice and falling back to the access-policy-
    // derived default. That broke valid combinations like
    // curated-access + open-contribution (publishPolicy=1) and PCA-
    // curated registration. Persisting at create time and reading at
    // register time keeps the user's intent end-to-end.
    if (opts.publishPolicy !== undefined && opts.publishPolicy !== 0 && opts.publishPolicy !== 1) {
      throw new Error(
        '`publishPolicy` must be 0 (curators-only) or 1 (open).',
      );
    }
    let normalisedPublishAuthorityAccountId: bigint | undefined;
    if (opts.publishAuthorityAccountId !== undefined) {
      const raw = opts.publishAuthorityAccountId;
      try {
        normalisedPublishAuthorityAccountId =
          typeof raw === 'bigint' ? raw : BigInt(raw as never);
      } catch {
        throw new Error('`publishAuthorityAccountId` must be a positive integer.');
      }
      if (normalisedPublishAuthorityAccountId <= 0n) {
        throw new Error('`publishAuthorityAccountId` must be a positive integer.');
      }
      // PCA is only meaningful on curated-contribution registrations.
      // Mirror the daemon-route guard so direct agent callers can't
      // accidentally smuggle a PCA id onto an open-publish CG.
      if (opts.publishPolicy === 1) {
        throw new Error(
          '`publishAuthorityAccountId` is only valid with curated publishPolicy (0).',
        );
      }
    }

    if (opts.private) {
      this.log.info(ctx, `Creating private context graph "${opts.id}" (local-only, no gossip)`);
    } else if (isCurated) {
      this.log.info(ctx, `Creating curated context graph "${opts.id}" (invite-only, definition hidden from ONTOLOGY)`);
    } else {
      this.log.info(ctx, `Creating context graph "${opts.id}" (P2P, no chain)`);
    }

    // Curated and private (local-only) CGs store definition triples in their
    // own _meta graph so they are NOT discoverable via ONTOLOGY sync. Only
    // invited/subscribed nodes will see curated definitions. Open CGs go to
    // ONTOLOGY for network-wide discovery.
    const defGraph = contextGraphMetadataHomeGraph(opts.id, { curated: isCurated || opts.private === true });

    // DKG_CREATOR records the libp2p peer ID of the hosting node — this is
    // the deterministic handle used by `resolveCuratorPeerId()` to dial the
    // curator for meta refreshes. It must NOT be replaced with a wallet DID.
    //
    // DKG_CURATOR records the caller's wallet identity and is what ownership
    // checks consult (via `getContextGraphOwner`). When a non-default local
    // agent creates a CG, its wallet DID ends up here so later authorization
    // — threaded through daemon routes as `callerAgentAddress` — can match.
    //
    // On-chain operations (registerContextGraph, verify) still bind to the
    // node wallet; per-agent chain signers are a known future enhancement.
    const creatorPeerDid = `did:dkg:agent:${this.peerId}`;
    const curatorDid = `did:dkg:agent:${opts.callerAgentAddress ?? this.defaultAgentAddress ?? this.peerId}`;
    const quads: Quad[] = [
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.SCHEMA_NAME, object: `"${opts.name}"`, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CREATOR, object: creatorPeerDid, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CREATED_AT, object: `"${now}"`, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_GOSSIP_TOPIC, object: `"${contextGraphPublishTopic(opts.id)}"`, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_REPLICATION_POLICY, object: `"${opts.replicationPolicy ?? 'full'}"`, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: `"${isCurated || opts.private ? 'private' : 'public'}"`, graph: defGraph },
    ];

    // A public unregistered CG has no finalized chain record from which a
    // replica can derive RFC-64 authority. Mint a canonical policy envelope
    // ("seed"), signed by the custodial caller/curator. Its primary home is the
    // keyed RFC-64 seed store written after the durability boundary below; the
    // ontology definition still carries it for backward compatibility.
    // Receivers still require finalized chain absence before they may accept
    // this evidence.
    let mintedReplicaAuthoritySeed: Readonly<{
      readonly networkId: NetworkIdV1;
      readonly seed: Rfc64MintedUnregisteredReplicaAuthoritySeedV1;
    }> | null = null;
    if (!isCurated && !opts.private) {
      const networkId = (
        this.config.rfc64CatalogDeploymentProfile?.networkId
        ?? this.config.networkIdentity?.chainId
      );
      // The wallet namespace is the only independently checkable owner before
      // registration. Never mint a self-asserted policy for a different
      // caller/default address: replicas would (correctly) reject it forever.
      const ownerAddress = opts.id.match(/^(0x[0-9a-f]{40})(?:\/|$)/iu)?.[1]?.toLowerCase();
      const effectiveCallerAddress = (
        opts.callerAgentAddress ?? this.defaultAgentAddress
      )?.toLowerCase();
      const requiresAuthenticatedReplicaAuthority =
        this.config.rfc64CatalogDeploymentProfile !== undefined
        && !this.config.rfc64CatalogExecutionPlan.killSwitchActive
        && ownerAddress !== undefined;
      if (requiresAuthenticatedReplicaAuthority) {
        if (effectiveCallerAddress === undefined) {
          throw new Error(
            `Context graph "${opts.id}" uses wallet namespace ${ownerAddress}, ` +
            'but no authenticated EVM caller is available. Use the matching agent-scoped token.',
          );
        }
        if (ownerAddress !== effectiveCallerAddress) {
          throw new Error(
            `Context graph "${opts.id}" uses wallet namespace ${ownerAddress}, ` +
            `but the authenticated caller is ${effectiveCallerAddress}. ` +
            'Use the matching agent-scoped token.',
          );
        }
      }
      // Resolve the key only after the authenticated effective principal has
      // been proven to own the namespace. A sibling tenant must never be able
      // to make this node sign authority with another local agent's key.
      // The owner's key held on the node signs the seed; when the authority is
      // required, an author key the external signer holds signs it there.
      const ownerSigner = ownerAddress !== undefined && ownerAddress === effectiveCallerAddress
        ? await heldAuthorSigner(this, requiresAuthenticatedReplicaAuthority ? this.config?.authorSigners : undefined, ownerAddress)
        : undefined;
      const signDigest = ownerSigner === undefined || ownerAddress === undefined
        ? undefined
        : rfc64AuthorDigestSignerV1(ownerAddress, ownerSigner);
      if (requiresAuthenticatedReplicaAuthority && signDigest === undefined) {
        throw new Error(
          `Context graph "${opts.id}" requires an authenticated RFC-64 replica authority, ` +
          `but this node holds no signing key for ${ownerAddress}.`,
        );
      }
      if (
        networkId !== undefined
        && networkId !== 'none'
        && ownerAddress !== undefined
        && /^0x[0-9a-f]{40}$/iu.test(ownerAddress)
        && signDigest !== undefined
      ) {
        const owner = ownerAddress as EvmAddressV1;
        const seed = await mintRfc64UnregisteredReplicaAuthoritySeedV1({
          networkId: networkId as NetworkIdV1,
          contextGraphId: opts.id as ContextGraphIdV1,
          ownerAddress: owner,
          accessPolicy: 0,
          publishPolicy: opts.publishPolicy ?? 1,
          publishAuthorityAccountId:
            normalisedPublishAuthorityAccountId?.toString(10) ?? '0',
          memberAddresses: [],
          rosterVersion: '0',
          signer: Object.freeze({ issuer: owner, signDigest }),
        });
        mintedReplicaAuthoritySeed = Object.freeze({ networkId: networkId as NetworkIdV1, seed });
        // DEPRECATED compat path: the ontology system graph is being retired as
        // a carrier. This literal stays only so older peers and pre-migration
        // replicas that still read the ontology copy can authenticate the seed;
        // new consumers use the keyed seed store / peer fetch instead.
        quads.push({
          subject: contextGraphUri,
          predicate: RFC64_UNREGISTERED_REPLICA_AUTHORITY_PREDICATE_V1,
          object: `"${seed.evidence}"`,
          graph: ontologyGraph,
        });
      }
    }

    // Store registration status and curator in _meta. Also persist
    // `publishPolicy` / `publishAuthorityAccountId` when supplied so
    // the deferred-registration path (memory.ts auto-register on
    // first VM publish) can re-load the user's create-time choices.
    // See the boundary block above for rationale (Codex PR #610
    // fd5b31f1 follow-up).
    quads.push(
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: `"unregistered"`, graph: cgMetaGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CURATOR, object: curatorDid, graph: cgMetaGraph },
    );
    if (!isCurated && !opts.private) {
      quads.push(...buildAuthoritativePublicMetaQuads(opts.id));
    }
    if (opts.publishPolicy !== undefined) {
      quads.push({
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_PUBLISH_POLICY,
        object: `"${opts.publishPolicy}"`,
        graph: cgMetaGraph,
      });
    }
    if (normalisedPublishAuthorityAccountId !== undefined) {
      quads.push({
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_PUBLISH_AUTHORITY_ACCOUNT_ID,
        object: `"${normalisedPublishAuthorityAccountId.toString()}"`,
        graph: cgMetaGraph,
      });
    }

    // Store peer allowlist for curated CGs (with validation)
    if (opts.allowedPeers && opts.allowedPeers.length > 0) {
      for (const peer of opts.allowedPeers) {
        if (toLibp2pPeerId(peer) === undefined) {
          throw new Error(`Invalid peer ID in allowedPeers: "${peer}". Expected a libp2p peer ID (e.g. 12D3KooW…).`);
        }
        quads.push({
          subject: contextGraphUri,
          predicate: DKG_ONTOLOGY.DKG_ALLOWED_PEER,
          object: `"${escapeSparqlLiteral(peer)}"`,
          graph: cgMetaGraph,
        });
      }
      quads.push({
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_PEER,
        object: `"${this.peerId}"`,
        graph: cgMetaGraph,
      });
    }

    // Store agent allowlist (V10 agent identity model)
    if (opts.allowedAgents && opts.allowedAgents.length > 0) {
      const ethAddrRe = /^0x[0-9a-fA-F]{40}$/;
      for (const addr of opts.allowedAgents) {
        if (!ethAddrRe.test(addr)) {
          throw new Error(`Invalid Ethereum address in allowedAgents: "${addr}".`);
        }
        quads.push({
          subject: contextGraphUri,
          predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
          object: `"${addr}"`,
          graph: cgMetaGraph,
        });
      }
    }

    // Store explicit on-chain participant agents separately from the local
    // curated allowlist. These addresses are forwarded to
    // ContextGraphs.createContextGraph participantAgents on registration.
    if (opts.participantAgents && opts.participantAgents.length > 0) {
      if (opts.participantAgents.length > MAX_CONTEXT_GRAPH_PARTICIPANT_AGENTS) {
        throw new Error(`participantAgents cannot exceed ${MAX_CONTEXT_GRAPH_PARTICIPANT_AGENTS} addresses.`);
      }
      const seenParticipantAgents = new Set<string>();
      for (const addr of opts.participantAgents) {
        if (!ethers.isAddress(addr)) {
          throw new Error(`Invalid Ethereum address in participantAgents: "${addr}".`);
        }
        const checksumAddress = ethers.getAddress(addr);
        if (checksumAddress === ethers.ZeroAddress) {
          throw new Error('Invalid Ethereum address in participantAgents: zero address is not allowed.');
        }
        const key = checksumAddress.toLowerCase();
        if (seenParticipantAgents.has(key)) {
          throw new Error(`Duplicate Ethereum address in participantAgents: "${checksumAddress}".`);
        }
        seenParticipantAgents.add(key);
        quads.push({
          subject: contextGraphUri,
          predicate: DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT,
          object: `"${checksumAddress}"`,
          graph: cgMetaGraph,
        });
      }
    }

    // Auto-include creator in allowlist for curated/private CGs
    if (isCurated || opts.private) {
      const creatorAddr = opts.callerAgentAddress ?? this.defaultAgentAddress;
      if (creatorAddr) {
        quads.push({
          subject: contextGraphUri,
          predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
          object: `"${creatorAddr}"`,
          graph: cgMetaGraph,
        });
      }
    }

    // LU-2: per SPEC_CG_MEMORY_MODEL the legacy hosting-committee model
    // (per-CG `participantIdentityIds` + `requiredSignatures`) is gone.
    // Hosts are picked from the network sharding table at publish time
    // and the ACK quorum is the system parameter
    // `parametersStorage.minimumRequiredSignatures()`. The creator's
    // curator role is recorded above as `dkg:curator`; we no longer
    // also auto-add the creator's chain identity as a hosting-node.

    if (opts.description) {
      quads.push({
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.SCHEMA_DESCRIPTION,
        object: `"${opts.description}"`,
        graph: defGraph,
      });
    }

    // Provenance activity
    const activityUri = `did:dkg:activity:create-context-graph:${opts.id}:${Date.now()}`;
    quads.push(
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.PROV_GENERATED_BY, object: activityUri, graph: defGraph },
      { subject: activityUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.PROV_ACTIVITY, graph: defGraph },
      { subject: activityUri, predicate: DKG_ONTOLOGY.PROV_ASSOCIATED_WITH, object: `did:dkg:agent:${this.peerId}`, graph: defGraph },
      { subject: activityUri, predicate: DKG_ONTOLOGY.PROV_ENDED_AT_TIME, object: `"${now}"`, graph: defGraph },
    );

    await this.store.insert(quads);
    this.invalidateListContextGraphsCache();
    await gm.ensureNewContextGraph(opts.id);

    // Force the triple-store flush BEFORE the SQLite caches are written.
    // Without this, a daemon crash within 50ms of the insert would lose the
    // declaration triples (best-effort debounced flush) while SQLite's WAL
    // would survive — leaving ghost CGs that show up in the dashboard but
    // don't exist in the graph. Awaiting flush here makes the create durable
    // before the caller is told it succeeded.
    await this.store.flush?.();

    // From this boundary onward the graph exists durably. Origin is an
    // immutable fact, so publish its runtime projection before any best-effort
    // subscription, membership, gossip, or RFC-64 follow-up can run.
    if (opts.private || isCurated) await this.withholdUntilRegistered(opts.id, [curatorDid]);
    await this.persistLocalContextGraphOrigin(opts.id, 'local-create');

    // Keyed seed store row for the owner-signed replica authority. The graph is
    // already durable and the author never reads its own seed (its reconcile
    // takes the local-first path), so this row only serves replicas and peer
    // fetches with a point lookup; contain a store fault like the other
    // best-effort RFC-64 follow-ups below rather than failing the create.
    if (mintedReplicaAuthoritySeed !== null && this.rfc64PersistenceV1 !== undefined) {
      try {
        await this.persistVerifiedRfc64UnregisteredAuthoritySeedV1({
          networkId: mintedReplicaAuthoritySeed.networkId,
          contextGraphId: opts.id,
          canonicalEnvelopeBytes: mintedReplicaAuthoritySeed.seed.canonicalEnvelopeBytes,
        });
      } catch (error) {
        this.log.warn(
          ctx,
          `RFC-64 unregistered authority seed for "${opts.id}" was not stored in the keyed seed store: ` +
          (error instanceof Error ? error.message : String(error)),
        );
      }
    }

    this.setContextGraphSubscription(opts.id, {
      name: opts.name,
      subscribed: !opts.private,
      synced: true,
      metaSynced: true,
    });

    if (opts.private || isCurated) {
      this.upsertContextGraphMember({
        contextGraphId: opts.id,
        principalType: 'node',
        principalId: this.peerId,
        role: 'curator',
        status: 'active',
        source: 'local-create',
        displayName: this.nodeName,
      });
    }

    const curatorAgentAddress = opts.callerAgentAddress ?? this.defaultAgentAddress;
    if (curatorAgentAddress) {
      // Membership is a roster projection, not the graph creation transaction
      // or its immutable provenance. A configured-store failure after
      // store.flush() must not report that the already-durable graph failed to
      // be created. The independent origin journal above owns restart proof;
      // replicated creator RDF is never trusted as origin evidence.
      await this.upsertContextGraphMember(createLocalContextGraphOriginMembershipRecord({
        contextGraphId: opts.id,
        principalId: curatorAgentAddress,
        role: 'curator',
        source: 'local-create',
      }));
    }

    for (const peer of opts.allowedPeers ?? []) {
      this.upsertContextGraphMember({
        contextGraphId: opts.id,
        principalType: 'node',
        principalId: peer,
        role: 'participant',
        status: 'active',
        source: 'allowed-peer',
      });
    }

    for (const addr of opts.allowedAgents ?? []) {
      this.upsertContextGraphMember({
        contextGraphId: opts.id,
        principalType: 'agent',
        principalId: addr,
        role: 'participant',
        status: 'active',
        source: 'allowed-agent',
      });
    }

    for (const addr of opts.participantAgents ?? []) {
      if (!ethers.isAddress(addr)) continue;
      this.upsertContextGraphMember({
        contextGraphId: opts.id,
        principalType: 'agent',
        principalId: ethers.getAddress(addr),
        role: 'participant-agent',
        status: 'active',
        source: 'participant-agent',
      });
    }


    // On-chain registration is intentionally NOT done here — per v10 spec
    // §2.2 / §2.3 Context Graphs are a local-first primitive. A CG exists
    // the moment its definition triples land in the store; it can be
    // shared with peers over gossip (SWM writes/reads work across the
    // subscriber set), joined, sub-graphed, and queried without ever
    // touching chain state. Verifiable Memory is the value-add layer that
    // requires chain registration, and earlier revisions silently minted
    // a `ContextGraphs.createContextGraph` tx from inside this method
    // whenever the adapter supported it. That broke the "free CG"
    // contract the API advertises (HTTP caller opts in via
    // `register: true` on `/api/context-graph/create`), caused surprise
    // TRAC spend, and made test §27e's "VM publish on unregistered CG
    // should fail" impossible to satisfy — the CG was always already
    // registered by the time the test ran.
    //
    // Callers that want on-chain registration MUST now take the
    // explicit path: either `POST /api/context-graph/create` with
    // `register: true` (daemon chains a `registerContextGraph` call
    // after this method returns) or `POST /api/context-graph/register`
    // on an existing local CG. Both paths go through
    // {@link registerContextGraph}, which preserves the creator /
    // curator checks and writes the V10 `onChainId` + flips
    // `dkg:registrationStatus` to `"registered"`. Until then the CG
    // carries the `unregistered` marker inserted above, and
    // `dkg-publisher`'s `publishFromSharedMemory` guard
    // (`packages/publisher/src/dkg-publisher.ts:569-594`) throws
    // `Context graph "<id>" is not registered on-chain` on any VM
    // publish attempt.

    // OT-RFC-38 LU-6: every locally-created CG (curated OR public,
    // member OR not) should trigger the host-mode subscription
    // reconciler so a core that pre-creates a CG it isn't a member
    // of starts hosting its substrate immediately instead of waiting
    // up to 30s for the next periodic tick.
    if (isCurated || opts.private) {
      this.queueSharedMemoryGossipSubscription(opts.id);
    }

    // OT-RFC-38 / LU-6 Phase B — register this CG for the discovery
    // beacon so cores can pre-register-auto-host it (the freemium
    // tier path). Only curated CGs have ciphertext custody to
    // delegate; private (local-only) and public CGs don't run the
    // beacon. The first beacon is broadcast immediately so cores
    // listening before the curator pays gas can already start
    // hosting.
    if (isCurated && !opts.private) {
      this.registerCgForBeaconAnnouncement(
        opts.id,
        BEACON_ACCESS_POLICY_CURATED,
        opts.callerAgentAddress,
      ).catch((err) => {
        const msg = err instanceof Error ? err.message : String(err);
        this.log.warn(ctx, `Beacon registration for "${opts.id}" failed: ${msg}`);
      });
    }

    if (!opts.private) {
      this.subscribeToContextGraph(opts.id, { syncMode: 'always-on' });

      // Curated CGs: definition lives in _meta, NOT in ONTOLOGY. Do not
      // broadcast to the network — only invited nodes will discover it via
      // the explicit subscribe→sync flow.
      if (!isCurated) {
        const ontologyTopic = contextGraphPublishTopic(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
        const broadcastQuads = quads.filter(q => q.graph === ontologyGraph);
        const nquads = broadcastQuads.map(q => {
          const obj = q.object.startsWith('"') ? q.object : `<${q.object}>`;
          return `<${q.subject}> <${q.predicate}> ${obj} <${q.graph}> .`;
        }).join('\n');

        const msg = encodePublishRequest({
          ual: `did:dkg:context-graph:${opts.id}`,
          nquads: new TextEncoder().encode(nquads),
          contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
          kas: [],
          publisherIdentity: this.wallet.keypair.publicKey,
          publisherAddress: '',
          startKAId: 0,
          endKAId: 0,
          chainId: '',
          publisherSignatureR: new Uint8Array(0),
          publisherSignatureVs: new Uint8Array(0),
        });

        try {
          await this.gossip.publish(ontologyTopic, msg);
        } catch {
          // No peers subscribed — ok for now
        }
      }
    }
    // The graph, subscription, and their backing stores are already durable at
    // this boundary. RFC-64 responsibility is a fail-closed projection of that
    // committed state, so a transient policy/authority read must not turn a
    // successful create into a misleading rejected operation (the daemon may
    // otherwise skip an explicitly requested registration and a retry sees an
    // already-existing graph). Wait for the first attempt, then contain only
    // this post-commit projection failure and queue one detached retry. The
    // reconciler clears receiver authority before rethrowing, so neither path
    // opens a legacy or unauthenticated catalog lane.
    try {
      await this.reconcileRfc64CatalogResponsibilityV1(opts.id);
    } catch (error) {
      this.log.warn(
        ctx,
        `RFC-64 responsibility remains blocked after creating "${opts.id}": ${error instanceof Error ? error.message : String(error)}`,
      );
      this.scheduleRfc64CatalogResponsibilityReconciliationV1(opts.id);
    }
  }

  /**
   * Register an existing context graph on-chain. This is the explicit upgrade
   * step that unlocks Verifiable Memory, chain-based discovery, and economic
   * participation. Requires native gas. Direct registration also requires the
   * configured TRAC deposit; an eligible PCA-backed registration consumes one
   * quota-backed waiver instead.
   */
  async registerContextGraph(this: DKGAgent, id: string, opts?: {
    /** @deprecated V10 ContextGraphs registration ignores metadata reveal. */
    revealOnChain?: boolean;
    accessPolicy?: number;
    publishPolicy?: number;
    callerAgentAddress?: string;
    publishAuthorityAccountId?: bigint;
    /**
     * When `true`, refuse curated EOA-mode registration if the
     * calling agent's address differs from the configured chain
     * signer (the pre-existing strict invariant). When `false`
     * (default), the chain signer is auto-promoted to be the
     * on-chain governance owner and the calling agent is recorded
     * as a participantAgent so curated-SWM writes still pass the
     * agent gate. See the inline rationale in the implementation
     * for the trade-offs (local DKG_CURATOR keeps the calling
     * agent; on-chain governance NFT goes to the chain signer).
     */
    strictEoaCuratorMatch?: boolean;
  }): Promise<{ onChainId: string; txHash?: string; /** Nothing was sent: this owner had registered it before. */ alreadyOnChain?: true }> {
    const ctx = createOperationContext('system');
    new GraphManager(this.store).assertNewContextGraphId(id);

    if (opts?.revealOnChain === true) {
      this.log.warn(
        ctx,
        'revealOnChain is deprecated and ignored by V10 ContextGraphs registration; metadata reveal uses the legacy name registry path.',
      );
    }

    const exists = await this.contextGraphExists(id);
    if (!exists) {
      throw new Error(`Context graph "${id}" does not exist locally. Create it first.`);
    }

    if (this.chain.chainId === 'none') {
      throw new Error('On-chain registration requires a configured chain adapter');
    }

    // A graph without a curator here gets this node's, but only once its registration goes ahead.
    const registrationCaller = { callerAgentAddress: opts?.callerAgentAddress, defaultAgentAddress: this.defaultAgentAddress };
    const registrationOwner = await resolveContextGraphRegistrationOwner(this, id, registrationCaller);
    const owner = registrationOwner.curatorDid;
    if (!this.isCallerOrNodeAddressOwner(owner, opts?.callerAgentAddress)) {
      throw new Error(
        `Only the context graph curator can register it on-chain. ` +
        `Curator=${owner}, caller=${`did:dkg:agent:${opts?.callerAgentAddress ?? this.defaultAgentAddress ?? this.peerId}`}`,
      );
    }
    let ownerAddress = ethers.getAddress(owner.replace(/^did:dkg:agent:/, ''));
    // Check if already registered
    const cgMetaGraph = contextGraphMetaUri(id);
    const ontologyGraph = contextGraphDataUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    const contextGraphUri = `did:dkg:context-graph:${id}`;
    const registrationStatuses = new LocalContextGraphRegistrationStatusStore({
      store: this.store,
      markProjectionDirty: (contextGraphId) => (
        this.contextGraphMetaProjection.markDirty(contextGraphId)
      ),
    });
    // The caller waits on a registration: its idempotent status and binding steps outlast a busy store.
    const admitStoreStep = storeAdmissionRetrier(`Context graph "${id}" registration`, (line) => this.log.info(ctx, line));
    const persistRegistrationStatus = async (
      status: 'unregistered' | 'pending' | 'registered',
    ): Promise<void> => admitStoreStep(() => registrationStatuses.set(id, status));
    // Adds a curator that is not the registration's chain signer as a participant agent, when the registration goes ahead.
    const roster = heldBackRegistrationRoster({
      insert: (quads) => this.store.insert(quads),
      markDirty: (contextGraphId) => this.contextGraphMetaProjection.markDirty(contextGraphId),
      participantAgents: (contextGraphId) => this.getContextGraphParticipantAgentAddresses(contextGraphId),
    }, async (contextGraphId) => (await this.getCgMeta(contextGraphId)).revokedAgents);
    // What the registration says about the owner. A refused one never gets here, and one that sends has it stored before.
    const storeOwner = (curated: boolean): Promise<void> => admitStoreStep(async () => {
      await storeContextGraphRegistrationOwner(this, id, registrationOwner, registrationCaller, {
        curated,
        changed: (stored) => {
          this.invalidateListContextGraphsCache();
          this.contextGraphMetaProjection.markDirty(id);
          this.log.info(ctx, stored === 'owner'
            ? `Stored local node as creator contact and address curator for "${id}", which had no curator before its registration`
            : `Stored "${id}" as private in its own metadata, which had no access policy before its registration`);
        },
      });
      await roster.store(id);
    });
    // What a registration found on chain has to match before this node uses it for the graph.
    const nameClaimFor = async (accessPolicy: number): Promise<ContextGraphNameClaim> => ({
      contextGraphId: id, nameHash: this.contextGraphNameCommitment(id).toLowerCase(), curator: ownerAddress, wallet: await this.getRegistrationTxSignerAddress(),
      namedCurators: async () => (await this.getCgMeta(id)).curators, accessPolicy,
      publishAuthorities: async () => {
        const account = opts?.publishAuthorityAccountId ?? (await this.getStoredContextGraphRegistrationOptions(id)).publishAuthorityAccountId;
        return [
          await this.getChainPublishAuthorityAddress(id),
          account === undefined ? undefined : await this.chain.getPublishingConvictionAccountOwner?.(BigInt(account)),
        ];
      },
      localMembers: () => roster.participantAgents(id), timeoutMs: chainAuthorityReadBudgetsOf(this).coldResolutionTimeoutMs,
    });
    const registrationStatus = await admitStoreStep(() => this.readLocalContextGraphRegistrationStatus(id));
    if (registrationStatus === 'registered') {
      const existingOnChainId = this.subscribedContextGraphs.get(id)?.onChainId;
      throw new Error(`Context graph "${id}" is already registered on-chain${existingOnChainId ? ` (${existingOnChainId})` : ''}`);
    }
    // The catalog steps back from a graph that is being registered, so it looks again whenever the mark goes.
    const endRegistration = () => {
      this.contextGraphRegistrationsInFlight.delete(id);
      try {
        this.scheduleRfc64CatalogResponsibilityReconciliationV1(id);
      } catch (reconciliationError) {
        this.log.warn(ctx, `Context graph "${id}" registration attempt ended, but its RFC-64 responsibility refresh could not be scheduled: ${reconciliationError instanceof Error ? reconciliationError.message : String(reconciliationError)}`);
      }
    };
    const keepSent: BeforeRegistrationBroadcast = (signed) => admitStoreStep(() => registrationStatuses.keepSent(id, { ...signed, chainId: this.chain.chainId }));
    if (registrationStatus === 'pending') {
      // The previous process may have exited after the transaction was mined but before the final status was committed.
      // Reconcile from the immutable name commitment, with the same checks as for a registration that another node made.
      // Anything else keeps the pending fence, and at most sends the same transaction again.
      const asRegistration = <T>(step: () => Promise<T>): Promise<T> => whileRegistering(this.contextGraphRegistrationsInFlight, id, endRegistration, step);
      let reconciledOnChainId: string | null = null, reconciledNameHash: string | null = null;
      const sent = await admitStoreStep(() => registrationStatuses.readSent(id));
      const stillPending = (): Promise<boolean> => isStillPending(id, sent, registrationStatuses, admitStoreStep);
      let open: OpenContextGraphRegistration | undefined;
      try {
        const claimNow = async () => nameClaimFor(await this.isPrivateContextGraph(id) ? LOCAL_ACCESS_CURATED : LOCAL_ACCESS_OPEN);
        const claim = await claimNow();
        const { nameHash } = claim;
        const requireOwner = async (): Promise<void> => {
          if (opts?.strictEoaCuratorMatch) requireStrictEoaCuratorMatch(id, ownerAddress, await this.getChainPublishAuthorityAddress(id));
        };
        open = await lookUpOpenContextGraphRegistration(this.chain, claim, sent);
        this.contextGraphRegistrationsUnused.delete(id);
        open = await sendOpenContextGraphRegistrationAgain(this.chain, claimNow, sent, open, opts ?? {}, requireOwner, keepSent, (send) => asRegistration(async () => {
          if (!await stillPending()) throw new Error('its status has changed meanwhile');
          return send();
        }));
        const resolvedOnChainId = open.own?.contextGraphId;
        if (resolvedOnChainId !== undefined) {
          const reconciledIsCurated = open.own?.accessPolicy === LOCAL_ACCESS_CURATED;
          await storeOwner(reconciledIsCurated);
          // Same placement rule as a clean registration: a curated graph's
          // binding lives only in its `_meta`.
          await admitStoreStep(() => replaceContextGraphMetadataFact(this.store, id, {
            predicate: CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE,
            object: `"${resolvedOnChainId}"`,
            graphs: contextGraphMetadataGraphs(id, { curated: reconciledIsCurated }),
            alsoInsert: [{
              subject: contextGraphUri,
              predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`,
              object: `"${nameHash}"`,
              graph: cgMetaGraph,
            }],
          }));
          await admitStoreStep(async () => { await this.store.flush?.(); });
          await persistRegistrationStatus('registered');
          reconciledOnChainId = resolvedOnChainId;
          reconciledNameHash = nameHash;
        }
      } catch (error) {
        if (error instanceof StrictEoaCuratorMatchError) throw error;
        if (error instanceof ContextGraphNameTakenError) throw unusedWhilePending(error, this.contextGraphRegistrationsUnused);
        this.log.warn(ctx, `Context graph "${id}" pending registration could not be reconciled: ${shortRpcText(error instanceof Error ? error.message : String(error))}`);
      }
      if (reconciledOnChainId === null || reconciledNameHash === null) {
        requireNoRunningRegistration(this.contextGraphRegistrationsInFlight, id);
        // Another call or node has settled it meanwhile: begin again with what is there now.
        if (!await stillPending()) return this.registerContextGraph(id, opts);
        if (!open?.neverMined || sent === undefined) throw openContextGraphRegistrationError(id, sent, open);
        await asRegistration(() => endPendingContextGraphRegistration(id, sent, registrationStatuses, admitStoreStep));
        this.log.info(ctx, `Context graph "${id}": its earlier registration ${sent.txHash} is not on chain and can't be mined any more, because nonce ${sent.nonce} of ${sent.from} is used`);
        return this.registerContextGraph(id, opts);
      }

      this.invalidateListContextGraphsCache();
      this.contextGraphMetaProjection.markDirty(id);
      this.contextGraphBindingState.release(id);
      const sub = this.subscribedContextGraphs.get(id);
      if (sub) {
        const next = { ...sub, onChainHash: reconciledNameHash };
        this.bindSubscriptionOnChainId(id, next, reconciledOnChainId);
        this.setContextGraphSubscription(id, next, { persist: false });
        this.subscribeToContextGraph(id, {
          trackSyncScope: true,
          syncMode: 'always-on',
        });
        this.persistContextGraphSubscription(id);
      }
      try {
        this.scheduleRfc64CatalogResponsibilityReconciliationV1(id);
      } catch (error) {
        this.log.warn(
          ctx,
          `Context graph "${id}" was reconciled, but its RFC-64 responsibility refresh could not be scheduled: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      this.log.info(
        ctx,
        `Context graph "${id}" pending registration reconciled to live on-chain ID ${reconciledOnChainId}`,
      );
      return { onChainId: reconciledOnChainId, txHash: undefined };
    }

    // Read existing description and access policy. Curated CGs store
    // definition in _meta rather than ONTOLOGY, so check both locations.
    const descResult = await this.store.query(
      `SELECT ?desc WHERE {
        { GRAPH <${ontologyGraph}> { <${contextGraphUri}> <${DKG_ONTOLOGY.SCHEMA_DESCRIPTION}> ?desc } }
        UNION
        { GRAPH <${cgMetaGraph}> { <${contextGraphUri}> <${DKG_ONTOLOGY.SCHEMA_DESCRIPTION}> ?desc } }
      } LIMIT 1`,
      { source: 'agent.contextGraph.register.description' },
    );
    const description = descResult.type === 'bindings' ? descResult.bindings[0]?.['desc']?.replace(/^"|"$/g, '') : undefined;

    let resolvedLocalAccessPolicy = opts?.accessPolicy;
    if (resolvedLocalAccessPolicy !== undefined && resolvedLocalAccessPolicy !== LOCAL_ACCESS_OPEN && resolvedLocalAccessPolicy !== LOCAL_ACCESS_CURATED) {
      throw new Error('accessPolicy must be 0 (open) or 1 (private/curated)');
    }
    // Closes #774 finding #1 — `dkg context-graph register
    // --access-policy 1` against a CG that was created public used to
    // silently register on-chain as curated while the local CG stayed
    // public. The subsequent `dkg publish my-cg` then tripped the
    // pre-publish LU-5 guard with a CG-policy-mismatch error and the
    // operator had no easy way to recover (the LU-5 guard is correct
    // — encrypting against the wrong CG's policy would leak plaintext
    // OR be rejected by cores).
    //
    // Fail fast at register time with a clear remediation pointer so
    // the operator never gets into the half-registered state. The
    // single-call API (`POST /api/context-graph/create
    // {accessPolicy:1, register:true, allowedAgents:[…]}`) and the
    // CLI `dkg context-graph create my-cg --access-policy 1` BOTH set
    // the local access policy at create time — those remain the
    // supported paths for curated CGs.
    // `isPrivateContextGraph()` reflects the CURRENT local ACL state,
    // not strictly the create-time policy: a CG created public can
    // later be locked down via allowlist mutations and would then
    // also report `actualLocalIsCurated = true`. Phrase the error in
    // terms of the current ACL state so the message stays accurate
    // regardless of which write flipped the local policy (Codex r2
    // on #777). The remediation pointer covers both atomic-create
    // paths because that is the only supported way to bring the CG
    // out of the mismatched state.
    const actualLocalIsCurated = await this.isPrivateContextGraph(id);
    if (
      resolvedLocalAccessPolicy !== undefined
      && ((resolvedLocalAccessPolicy === LOCAL_ACCESS_CURATED) !== actualLocalIsCurated)
    ) {
      const localStr = actualLocalIsCurated ? 'private/curated (1)' : 'public/open (0)';
      const requestedStr = resolvedLocalAccessPolicy === LOCAL_ACCESS_CURATED
        ? 'private/curated (1)'
        : 'public/open (0)';
      throw new Error(
        `Context graph "${id}" currently has local access policy=${localStr} but register was called with --access-policy ${requestedStr}. ` +
        `register cannot change the local access policy — encrypting against a different policy than the CG actually has would either leak plaintext or be rejected by cores ` +
        `(this is what the pre-publish LU-5 guard then refuses). ` +
        `To create a curated CG atomically, use one of: ` +
        `(a) \`dkg context-graph create <id> --access-policy 1 --allowed-agent <addr>\`, ` +
        `(b) the single-call API \`POST /api/context-graph/create { accessPolicy: 1, register: true, allowedAgents: [...] }\`. ` +
        `Then register without --access-policy.`,
      );
    }
    if (resolvedLocalAccessPolicy === undefined) {
      resolvedLocalAccessPolicy = actualLocalIsCurated
        ? LOCAL_ACCESS_CURATED
        : LOCAL_ACCESS_OPEN;
    }
    // The policy committed on chain also decides where the id binding is
    // written: a curated graph keeps it in its own `_meta`, not ontology.
    const isCuratedRegistration = resolvedLocalAccessPolicy === LOCAL_ACCESS_CURATED;
    if (opts?.publishPolicy !== undefined && opts.publishPolicy !== EVM_PUBLISH_CURATED && opts.publishPolicy !== EVM_PUBLISH_OPEN) {
      throw new Error('publishPolicy must be 0 (curated) or 1 (open)');
    }
    const publishPolicy = opts?.publishPolicy ?? (resolvedLocalAccessPolicy === LOCAL_ACCESS_CURATED
      ? EVM_PUBLISH_CURATED
      : EVM_PUBLISH_OPEN);
    // PCA account id is ONLY honored from the explicit option here.
    // We deliberately do NOT fall back to a stored value (Codex PR
    // #502 round-6): legacy CGs created under the old create-time
    // persistence could have stale/bad ids that would silently replay
    // on every register retry that omits the param. With explicit-only
    // resolution, `undefined` unambiguously means "no PCA".
    //
    // The option type advertises `bigint`, but untyped / JS callers can
    // pass `1` or `'1'` — comparing a non-bigint to `0n` would throw a
    // raw `TypeError: Cannot mix BigInt and other types` instead of the
    // actionable validation error this API is supposed to provide
    // (Codex PR #502 round-8). Coerce safely before the `<= 0n` check.
    const rawPublishAuthorityAccountId = opts?.publishAuthorityAccountId as unknown;
    let requestedPublishAuthorityAccountId: bigint | undefined;
    if (rawPublishAuthorityAccountId !== undefined && rawPublishAuthorityAccountId !== null) {
      if (typeof rawPublishAuthorityAccountId === 'bigint') {
        requestedPublishAuthorityAccountId = rawPublishAuthorityAccountId;
      } else if (typeof rawPublishAuthorityAccountId === 'number') {
        // Codex PR #502 round-9: reject unsafe JS integers. Anything
        // above `Number.MAX_SAFE_INTEGER` (2^53-1) is silently
        // rounded BEFORE `BigInt(...)` sees it, which would let an
        // untyped caller register against an entirely different PCA
        // account id than they intended. Mirrors
        // `parseOptionalPcaAccountId` in the daemon route.
        if (!Number.isSafeInteger(rawPublishAuthorityAccountId) || rawPublishAuthorityAccountId <= 0) {
          throw new Error('PCA account id must be a positive integer.');
        }
        requestedPublishAuthorityAccountId = BigInt(rawPublishAuthorityAccountId);
      } else if (typeof rawPublishAuthorityAccountId === 'string' && /^[1-9]\d*$/.test(rawPublishAuthorityAccountId)) {
        // Decimal strings can carry arbitrary-precision values
        // safely (BigInt preserves them), so no safe-integer ceiling
        // applies — that's the recommended path for ids above 2^53.
        requestedPublishAuthorityAccountId = BigInt(rawPublishAuthorityAccountId);
      } else {
        throw new Error('PCA account id must be a positive integer.');
      }
      if (requestedPublishAuthorityAccountId <= 0n) {
        throw new Error('PCA account id must be a positive integer.');
      }
    }
    const publishAuthorityAccountId = requestedPublishAuthorityAccountId;
    // PCA account ids are only invalid when the publish policy is
    // open (`publishPolicy === EVM_PUBLISH_OPEN`) — that combination
    // is incoherent on-chain because `isAuthorizedPublisher`'s PCA
    // branch never fires for open publish policy.
    //
    // We do NOT also reject `accessPolicy=0 (public/discoverable)`
    // here: the on-chain `ContextGraphs.createContextGraph` contract
    // explicitly supports `{ accessPolicy: 0, publishPolicy: 0,
    // publishAuthorityAccountId: !=0 }` — a publicly-discoverable CG
    // where only the PCA owner / authorized publishers can write.
    // Rejecting that combo client-side blocks a valid registration
    // mode (Codex PR #502 round-7).
    if (publishAuthorityAccountId !== undefined && publishPolicy === EVM_PUBLISH_OPEN) {
      throw new Error('PCA account id can only be used with curated publish policy.');
    }
    // NOTE: we intentionally defer persisting `requestedPublishAuthorityAccountId`
    // until *after* on-chain registration succeeds (further down). If we
    // wrote it here and the subsequent owner check / on-chain call failed
    // with a bad PCA id, the bad id would stick in local CG metadata and
    // every retry would replay the same failure (Codex review #502-1).
    const isPcaCurated = publishPolicy === EVM_PUBLISH_CURATED
      && publishAuthorityAccountId !== undefined;

    // Per SPEC_CG_MEMORY_MODEL on-chain CGs are now edge-owned by
    // default — no per-CG hosting committee, no per-CG quorum override.
    // Hosts come from the sharding table at publish time; ACK quorum
    // is `parametersStorage.minimumRequiredSignatures()`.

    // Check if already registered on-chain (prevents duplicate minting).
    // A local OnChainId triple alone is not enough — devnet restarts and
    // partial failures can leave ontology id "1" while the chain slot is
    // inactive, which would skip registration and strand publishes.
    // Without an id here, the name is looked up right before the transaction.
    const nameClaim = await nameClaimFor(resolvedLocalAccessPolicy);
    const existingOnChainId = looksUpContextGraphNames(this.chain) && this.subscribedContextGraphs.get(id)?.onChainId === undefined ? null : await this.getContextGraphOnChainId(id);
    if (existingOnChainId) {
      let onChainLive = false;
      if (typeof this.chain.isContextGraphActiveOnChain === 'function') {
        try {
          onChainLive = await this.chain.isContextGraphActiveOnChain(BigInt(existingOnChainId));
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          this.log.warn(
            ctx,
            `Context graph "${id}" has local on-chain id ${existingOnChainId}, but liveness could not be verified: ${reason}`,
          );
          throw new Error(
            `Context graph "${id}" has local on-chain id ${existingOnChainId}, but liveness could not be verified. ` +
            `Refusing to re-register until the existing slot can be checked: ${reason}`,
          );
        }
      }
      // The id may come from a chain event that matched nothing but the name. `null`: retired meanwhile.
      if (onChainLive && await readOwnContextGraphRegistration(this.chain, nameClaim, BigInt(existingOnChainId)) !== null) {
        this.log.info(ctx, `Context graph "${id}" already has on-chain ID ${existingOnChainId} — skipping chain call`);
        await storeOwner(isCuratedRegistration);
        // Members go by the number that the graph's metadata names, as after a registration from here.
        await admitStoreStep(() => replaceContextGraphMetadataFact(this.store, id, {
          predicate: CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE,
          object: `"${existingOnChainId}"`,
          graphs: contextGraphMetadataGraphs(id, { curated: isCuratedRegistration }),
          alsoInsert: [{
            subject: contextGraphUri, predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`,
            object: `"${this.contextGraphNameCommitment(id).toLowerCase()}"`, graph: cgMetaGraph,
          }],
        }));
        await persistRegistrationStatus('registered');
        this.contextGraphMetaProjection.markDirty(id);
        this.contextGraphBindingState.release(id);
        return { onChainId: existingOnChainId, txHash: undefined, alreadyOnChain: true };
      }
      this.log.warn(
        ctx,
        `Context graph "${id}" has local on-chain id ${existingOnChainId} but it is not active on-chain — re-registering`,
      );
      const ontologyGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
      await deleteByPatternWithoutCount(this.store, {
        graph: ontologyGraph,
        subject: contextGraphUri,
        predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`,
      });
      this.unbindSubscriptionOnChainId(id);
    }

    // LU-2: edge-owned CG pattern — no `participantIdentityIds`/
    // `requiredSignatures` derivation. Edge agents that lack an
    // on-chain identity can still register CGs.
    let participantAgents = await this.getContextGraphParticipantAgentAddresses(id);
    if (participantAgents.length > MAX_CONTEXT_GRAPH_PARTICIPANT_AGENTS) {
      throw new Error(
        `Context graph "${id}" cannot be registered on-chain: participantAgents cannot exceed ` +
        `${MAX_CONTEXT_GRAPH_PARTICIPANT_AGENTS} addresses after merging local allowedAgents.`,
      );
    }
    let publishAuthority: string | undefined;
    if (publishPolicy === EVM_PUBLISH_CURATED) {
      if (isPcaCurated) {
        if (typeof this.chain.getPublishingConvictionAccountOwner !== 'function') {
          throw new Error('PCA curated context graph registration requires chain adapter PCA owner lookup support.');
        }
        // Translate KNOWN nonexistent-token reverts on the PCA NFT into
        // a stable, caller-input-shaped error so the daemon route can
        // map it cleanly to 404. Anything else (RPC outage, network
        // glitch, adapter-internal failure) is rethrown with its
        // original class/message so the daemon's catch surfaces it as a
        // retriable 500/503 rather than a misleading 404 (Codex review
        // #502-3 follow-up: don't blanket-translate every adapter
        // failure as "does not exist").
        try {
          publishAuthority = ethers.getAddress(
            await this.chain.getPublishingConvictionAccountOwner(publishAuthorityAccountId),
          );
        } catch (lookupErr: any) {
          const lookupMsg = String(lookupErr?.message ?? lookupErr ?? '');
          const errCode = String(lookupErr?.code ?? '');
          // Patterns we recognise as "this PCA token doesn't exist":
          //   - OZ ERC721 custom error (modern: `ERC721NonexistentToken`,
          //     legacy: `ERC721: invalid token ID` / `nonexistent token`).
          //   - The built-in `MockChainAdapter.getPublishingConvictionAccountOwner`
          //     throws `Mock: PCA account <id> does not exist` (production
          //     mock used by SDK callers). Recognized via the broader
          //     `/PCA account \d+ does not exist/` pattern (Codex PR #502
          //     round-6: this matcher used to recognize only the test
          //     double's wording, so the built-in mock path bypassed
          //     normalization).
          //   - The agent-test test double's `No mock PCA owner for
          //     account ...` parity throw.
          //   - ethers v6 surfaces these as `BAD_DATA` / `CALL_EXCEPTION`
          //     with the OZ error name in the message.
          const isNonexistentToken =
            /ERC721NonexistentToken/.test(lookupMsg)
            || /invalid token ID/i.test(lookupMsg)
            || /nonexistent token/i.test(lookupMsg)
            || /PCA account \d+ does not exist/.test(lookupMsg)
            || /No mock PCA owner for account/.test(lookupMsg)
            || (errCode === 'CALL_EXCEPTION' && /ERC721/.test(lookupMsg));
          if (isNonexistentToken) {
            throw new Error(
              `PCA account ${publishAuthorityAccountId} does not exist or cannot be looked up: ${lookupMsg}`,
            );
          }
          throw lookupErr;
        }
      } else {
        publishAuthority = await this.getChainPublishAuthorityAddress(id);
      }
      // PCA registration mirrors the post-#1366 on-chain authorization:
      // either the PCA owner OR a wallet registered to this exact PCA may
      // create the CG. Keep the local curator and registration-tx signer
      // identical in both modes so the local owner and the Context Graph NFT
      // owner cannot silently diverge:
      //
      //   owner mode: local curator == tx signer == PCA owner
      //   agent mode: local curator == tx signer == registered PCA agent
      //   external signer: author-key curator != tx signer (owner or agent); see external-author-curator.ts
      //
      // The advertised publishAuthority remains the live PCA owner in both
      // modes, as required by ContextGraphs._validatePCACoherence. In agent
      // mode the registered agent owns the newly minted CG NFT while the PCA
      // owner and every registered PCA agent remain authorized publishers.
      if (isPcaCurated && publishAuthority) {
        const chainSigner = await this.getRegistrationTxSignerAddress();
        if (!chainSigner) {
          throw new Error(
            `Context graph "${id}" cannot be PCA-registered: the chain adapter does not expose its registration-tx signer, so PCA owner/agent authorization cannot be verified. PCA mode requires a chain adapter that surfaces its signer (e.g. via \`signerAddress\` / \`getSignerAddress()\` / \`getOperationalPrivateKey()\`).`,
          );
        }

        const normalizedChainSigner = ethers.getAddress(chainSigner);
        const signerIsOwner = normalizedChainSigner.toLowerCase() === publishAuthority.toLowerCase();
        // An author key that signs no transaction: of the external signer, or held on the node (nodeHeldAuthor).
        const nodeHeldCurator = isNodeHeldCurator(this.config, this.chain, this.localAgents, ownerAddress, normalizedChainSigner);
        const externalAuthorCurator = nodeHeldCurator || await isExternalAuthorCurator(this.config?.authorSigners, this.chain, ownerAddress, normalizedChainSigner);
        if (ownerAddress.toLowerCase() !== normalizedChainSigner.toLowerCase() && !externalAuthorCurator) {
          throw new Error(
            `Context graph "${id}" cannot be PCA-registered: local curator ${ownerAddress} differs from registration chain signer ${normalizedChainSigner}. The local curator must control the wallet that will own the on-chain Context Graph NFT.`,
          );
        }

        if (!signerIsOwner) {
          if (typeof this.chain.getConvictionAgentAccountId !== 'function') {
            throw new Error(
              'PCA curated context graph registration by an agent requires chain adapter PCA agent lookup support.',
            );
          }
          const signerAccountId = await this.chain.getConvictionAgentAccountId(
            normalizedChainSigner,
            { strict: true },
          );
          if (signerAccountId !== publishAuthorityAccountId) {
            throw new Error(
              `Context graph "${id}" cannot be PCA-registered: chain signer ${normalizedChainSigner} is not a registered agent of PCA account ${publishAuthorityAccountId} ` +
              `(registered account: ${signerAccountId}). The signer must own the PCA or be registered to that exact account.`,
            );
          }
          if (!externalAuthorCurator) this.log.info(
            ctx,
            `PCA-curated CG "${id}": registered agent ${normalizedChainSigner} will own the Context Graph NFT; ` +
            `PCA account ${publishAuthorityAccountId} owner ${publishAuthority} remains the live publish authority.`,
          );
        }
        if (externalAuthorCurator) participantAgents = await addExternalAuthorCuratorAsParticipant(roster, id, ownerAddress, normalizedChainSigner, (message) => this.log.info(ctx, message), nodeHeldCurator);
      } else if (publishAuthority && ownerAddress.toLowerCase() !== publishAuthority.toLowerCase()) {
        // EOA mode: publishAuthority is the chain signer; local curator must
        // equal it unless the explicit auto-promotion path below is allowed.
        // Opt-in strict mode for callers that explicitly want
        // the legacy "curator agent MUST equal chain signer"
        // invariant (e.g. multi-tenant cores where the operator
        // does NOT want every agent's CG governance to default
        // to the node's chain signer).
        if (opts?.strictEoaCuratorMatch) requireStrictEoaCuratorMatch(id, ownerAddress, publishAuthority);
        // Auto-promote chain signer to on-chain governance owner.
        //
        // Why this is safe and what it means:
        //
        //  * Structural: `ContextGraphs.createContextGraph` mints
        //    the governance NFT to `msg.sender`, which is always
        //    the chain signer. Previously we refused to register
        //    when `local curator agent ≠ chain signer` to avoid
        //    the silent divergence "local says agent owns it /
        //    chain says signer owns it". That refusal blocked a
        //    legitimate single-operator flow ("I am the human
        //    behind this core; I use an agent wallet for my UI
        //    interactions; the node's chain signer is also mine")
        //    with a hard error and no automatic resolution.
        //
        //  * The relaxation: register the CG with chain signer
        //    as the on-chain owner/publishAuthority (matches
        //    msg.sender, no divergence), AND record the calling
        //    agent as a `DKG_PARTICIPANT_AGENT` so the curated-
        //    SWM agent gate (`getContextGraphAgentGateAddresses`
        //    in SharedMemoryHandler) accepts their writes.
        //    LU-5's no-attribution VM publish (attributionId=0)
        //    continues to work because it never depends on the
        //    publisher being the on-chain `publishAuthority` —
        //    only ACK quorum over the agent signature.
        //
        //  * Local UI consistency: the local `DKG_CURATOR` triple
        //    keeps its existing value (the calling agent). UIs
        //    that say "your CG" continue to say that. The new
        //    `DKG_CHAIN_OWNER` triple records who actually holds
        //    the governance NFT so introspection / dashboards
        //    can surface the asymmetry.
        //
        //  * The trade-off: future on-chain governance ops
        //    (change publishPolicy, transfer the NFT, etc.)
        //    require the chain signer, not the calling agent.
        //    For single-operator setups this is the same human;
        //    for true multi-tenant cores, operators should set
        //    `strictEoaCuratorMatch: true` or use PCA mode.
        this.log.info(
          ctx,
          `Curated CG "${id}": calling agent ${ownerAddress} ≠ chain signer ${publishAuthority}. ` +
          `Auto-promoting chain signer as on-chain governance owner and adding the calling agent as a participantAgent. ` +
          `Local DKG_CURATOR stays ${ownerAddress}; on-chain NFT mints to ${publishAuthority}. ` +
          `Pass { strictEoaCuratorMatch: true } to suppress this relaxation.`,
        );
        // Record the calling agent as a local participant agent so SWM
        // writes pass the agent gate, and list it in the on-chain
        // registration too (matches what the local agent gate now enforces).
        participantAgents = await addRegistrationParticipantAgent(roster, id, ownerAddress, 'auto-adding the calling agent');
        // Treat the chain signer as the local on-chain owner from
        // here on — downstream PCA/signer parity checks compare
        // against this value.
        ownerAddress = publishAuthority;
      }
      if (
        !publishAuthority
        && opts?.callerAgentAddress
        && this.defaultAgentAddress
        && opts.callerAgentAddress.toLowerCase() !== this.defaultAgentAddress.toLowerCase()
      ) {
        throw new Error(
          `Context graph "${id}" cannot be registered as curated by non-default local curator ` +
          `${opts.callerAgentAddress} without chain signer introspection. Per-agent chain signers are not supported yet.`,
        );
      }
    }

    // OT-RFC-38 / LU-6 Phase B — compute the curator-committed wire id
    // BEFORE the chain call. Doing this here (rather than letting the
    // chain adapter default it) keeps the curator/host topic invariant
    // tight: we publish the same hash on chain that we'll later use
    // for the SWM gossip topic, envelope `contextGraphId`, signing
    // payload, and host-mode store key. If we let any layer compute a
    // different value, members would publish on topic-A while cores
    // host on topic-B and the substrate silently fragments.
    //
    // Cleartext is UTF-8 encoded; matches what `keccak256(bytes(s))`
    // returns in Solidity for `bytes(string)` casts. Lowercase 0x-
    // prefixed hex string (ethers' canonical shape) — must round-trip
    // bit-identically through `getNameHash(uint256)` and the
    // `ContextGraphCreated.nameHash` topic, otherwise host-mode auto-
    // subscribe will key on the wrong topic.
    const nameHash = ethers.keccak256(ethers.toUtf8Bytes(id)).toLowerCase();

    requireNoRunningRegistration(this.contextGraphRegistrationsInFlight, id);
    // While it is marked as running, no change of members begins. One that had begun before ends first, by the lock.
    const sameMembers = () => admitStoreStep(() => this.withContextGraphJoinAdmissionLock(id, async () => {
      const members = await roster.participantAgents(id);
      return agentsMissingFrom(members, participantAgents).length === 0 && agentsMissingFrom(participantAgents, members).length === 0;
    }));
    // Another one that ran and ended since the status was read may have sent a transaction, or the member list has
    // changed meanwhile: begin again with what is there now.
    if (!await beginContextGraphRegistration(this.contextGraphRegistrationsInFlight, id, () => admitStoreStep(() => this.readLocalContextGraphRegistrationStatus(id)), endRegistration, sameMembers)) {
      return this.registerContextGraph(id, opts);
    }
    let onChainId: string;
    let own: ContextGraphStorageEntry | null = null;
    try {
      // This owner's registration from another node takes the place of the transaction. Every later step is the same.
      own = await findOwnContextGraphRegistration(this.chain, nameClaim);
      await storeOwner(isCuratedRegistration);
      // Make the local-first bypass impossible before the transaction can
      // commit. If the process exits, or any post-transaction store write
      // fails, `pending` forces authority consumers to reconcile with chain
      // instead of trusting the older `unregistered` fact indefinitely.
      if (own === null) await persistRegistrationStatus('pending');

      let result: Pick<CreateOnChainContextGraphResult, 'success' | 'contextGraphId'>;
      try {
        result = own !== null ? { success: true, contextGraphId: BigInt(own.contextGraphId) } : await this.registerContextGraphOnChain({
          accessPolicy: resolvedLocalAccessPolicy,
          publishPolicy,
          ...(publishAuthority ? { publishAuthority } : {}),
          ...(isPcaCurated ? { publishAuthorityAccountId } : {}),
          participantAgents,
          nameHash,
          beforeBroadcast: keepSent,
        });
      } catch (error) {
        if (classifyContextGraphRegistrationFailure(error) === 'definitive-failure') {
          try {
            await persistRegistrationStatus('unregistered');
          } catch (recoveryError) {
            this.log.warn(
              ctx,
              `Context graph "${id}" registration failed definitively, but its pending recovery marker could not be reset: ${recoveryError instanceof Error ? recoveryError.message : String(recoveryError)}`,
            );
          }
        }
        throw error;
      }
      if (!result.success || result.contextGraphId <= 0n) {
        throw new Error(
          `Context graph "${id}" registration returned without a confirmed on-chain binding; the durable pending marker was retained for reconciliation.`,
        );
      }
      onChainId = result.contextGraphId.toString();

      this.log.info(ctx, `Context graph "${id}" ${own === null ? 'registered on-chain' : tookOverRegistration(own, publishPolicy)}: ${onChainId} (nameHash=${nameHash.slice(0, 18)}…)`);

      // Update _meta with registered status and the member-syncable on-chain
      // binding. The authenticated CG-local copy lets a late member learn the
      // immutable slot from the curator's private `_meta` snapshot. Only a
      // public CG also gets the ontology copy for system-graph discovery,
      // like its definition.
      // Single-valued binding guard (RS heal): the on-chain id is immutable, so
      // clear any prior value before insert — the cgId resolver / heal read this
      // and must never see a multi-valued (LIMIT-1-nondeterministic) binding.
      // Mined by now: a busy store must not turn it into a failed request.
      await admitStoreStep(() => replaceContextGraphMetadataFact(this.store, id, {
        predicate: CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE,
        object: `"${onChainId}"`,
        graphs: contextGraphMetadataGraphs(id, { curated: isCuratedRegistration }),
        // Persist the wire-id commitment in the cg's _meta graph so a
        // restart can resume host-mode subscription on the correct
        // topic without re-reading the chain event.
        alsoInsert: [
          { subject: contextGraphUri, predicate: `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainHash`, object: `"${nameHash}"`, graph: cgMetaGraph },
        ],
      }));
      await admitStoreStep(async () => { await this.store.flush?.(); });
      // Keep `pending` durable until every recovery binding above is committed.
      // A crash or store failure before this final flip therefore forces the
      // next authority read to reconcile the now-discoverable chain slot.
      try {
        await persistRegistrationStatus('registered');
      } catch (error) {
        // The transaction and recovery bindings may already be durable. Restore
        // the fail-closed marker in the live view so this process also reconciles.
        // After a takeover nothing is pending: the next try checks it all again.
        try {
          await persistRegistrationStatus(own === null ? 'pending' : 'unregistered');
        } catch {
          // Preserve the original final-commit failure; durable state is either
          // the earlier pending fence or a fully committed registered marker.
        }
        throw error;
      }
      this.invalidateListContextGraphsCache();
      this.contextGraphMetaProjection.markDirty(id);
      // We no longer persist `publishAuthorityAccountId` locally even on
      // success (Codex PR #502 round-6 follow-through): with the
      // stored-value fallback gone, nothing reads it. A CG can only
      // register on-chain once anyway — re-reads of the stored id
      // wouldn't be useful.

      // Update in-memory subscription record and ensure we're subscribed
      this.contextGraphBindingState.release(id);
      const sub = this.subscribedContextGraphs.get(id);
      if (sub) {
        const next = { ...sub, onChainHash: nameHash };
        this.bindSubscriptionOnChainId(id, next, onChainId);
        this.setContextGraphSubscription(id, next, { persist: false });
        this.subscribeToContextGraph(id, {
          trackSyncScope: true,
          syncMode: 'always-on',
        });
        if (!next.subscribed) {
          this.log.info(ctx, `Subscribed to newly registered context graph "${id}"`);
        }
        this.persistContextGraphSubscription(id);
      }
    } finally {
      endRegistration();
    }

    // Registration status is in _meta — it propagates to peers via sync, not
    // gossip, so that only the authenticated sync path can update it.
    // Broadcast the ontology-graph OnChainId quad so peers see the link. A
    // curated graph's members learn the binding from its `_meta` instead.
    const registration = { onChainId, ...(own === null ? {} : { alreadyOnChain: true as const }) };
    if (isCuratedRegistration) return registration;
    try {
      const onChainNquad = `<${contextGraphUri}> <${CONTEXT_GRAPH_ON_CHAIN_ID_PREDICATE}> "${onChainId}" <${ontologyGraph}> .`;
      const ontologyTopic = contextGraphPublishTopic(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
      const regMsg = encodePublishRequest({
        ual: `did:dkg:context-graph:${id}`,
        nquads: new TextEncoder().encode(onChainNquad),
        contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY,
        kas: [],
        publisherIdentity: this.wallet.keypair.publicKey,
        publisherAddress: '',
        startKAId: 0,
        endKAId: 0,
        chainId: '',
        publisherSignatureR: new Uint8Array(0),
        publisherSignatureVs: new Uint8Array(0),
      });
      await this.gossip.publish(ontologyTopic, regMsg);
    } catch (err) {
      this.log.debug(ctx, `Registration gossip broadcast failed (peers may not be subscribed yet): ${err instanceof Error ? err.message : String(err)}`);
    }

    return registration;
  }

  /**
   * Invite a peer to join an existing context graph.
   * Adds the peer to the local allowlist in `_meta`.
   */
  async inviteToContextGraph(this: DKGAgent, contextGraphId: string, peerId: string, callerAgentAddress?: string): Promise<void> {
    const ctx = createOperationContext('system');

    // Validate peer ID format (libp2p Ed25519 base58btc, e.g. 12D3KooW…)
    if (toLibp2pPeerId(peerId) === undefined) {
      throw new Error(`Invalid peer ID format: "${peerId}". Expected a libp2p peer ID (e.g. 12D3KooW…).`);
    }

    const exists = await this.contextGraphExists(contextGraphId);
    if (!exists) {
      throw new Error(`Context graph "${contextGraphId}" does not exist`);
    }

    // Only the curator/creator can manage the allowlist
    const owner = await this.getContextGraphOwner(contextGraphId);
    if (!owner) {
      throw new Error(
        `Context graph "${contextGraphId}" has no known creator. ` +
        `Wait for sync to complete or create it locally first.`,
      );
    }
    this.assertCallerIsOwner(owner, callerAgentAddress, 'manage peer invitations');

    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = `did:dkg:context-graph:${contextGraphId}`;
    const escapedPeerId = escapeSparqlLiteral(peerId);

    // An allowed-peer row restricts every wallet member, including wallets
    // whose nodes are still unknown. Only extend a pre-existing peer list
    // on a wallet-managed private graph. Read both lists in one snapshot.
    const membership = await this.getCgMeta(contextGraphId);
    const existingAllowlist = membership.allowedPeers;
    if (!existingAllowlist.length && membership.accessPolicy !== 'public' && membership.allowedAgents.length) {
      throw Object.assign(new Error(
        `Private context graph "${contextGraphId}" uses wallet membership. ` +
        'Use dkg context-graph add-agent or POST /api/context-graph/{id}/add-participant with agentAddress. ' +
        'A peer invitation cannot start a node list on this graph.',
      ), { code: 'CONTEXT_GRAPH_WALLET_MEMBERSHIP' });
    }
    const quadsToInsert: Quad[] = [];

    // If this is the first allowlist entry (CG was open), also add our own
    // peer ID so the curator doesn't lock themselves out.
    if (existingAllowlist.length === 0) {
      const curatorPeerId = escapeSparqlLiteral(this.peerId);
      quadsToInsert.push({
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_PEER,
        object: `"${curatorPeerId}"`,
        graph: cgMetaGraph,
      });
    }

    // Skip if already in the allowlist (idempotent).
    //
    // Codex review on #873 — the `warnIfAllowlistWriteOnPublicCg`
    // call must come AFTER this early-return. Pre-fix, the warning
    // ran first and logged "writing allowlist quad" even on
    // re-invites that didn't insert anything, so operators got
    // misleading audit trails for no-op calls.
    if (existingAllowlist.includes(peerId)) {
      this.upsertContextGraphMember({
        contextGraphId,
        principalType: 'node',
        principalId: peerId,
        role: 'participant',
        status: 'active',
        source: 'allowed-peer',
      });
      this.log.info(ctx, `Peer ${peerId} already in allowlist for "${contextGraphId}" — skipping`);
      return;
    }

    quadsToInsert.push({
      subject: contextGraphUri,
      predicate: DKG_ONTOLOGY.DKG_ALLOWED_PEER,
      object: `"${escapedPeerId}"`,
      graph: cgMetaGraph,
    });

    await this.store.insert(quadsToInsert);
    this.invalidateListContextGraphsCache();

    // Issue #865 — log a clear warning AFTER the allowlist quad has
    // landed on a CG with an explicit `accessPolicy="public"` triple.
    // The allowlist write is allowed (legitimate uses include
    // populating an authorized-publisher set on a public-but-curated-
    // publish CG), but post-#865 the publisher's
    // `isPrivateContextGraph` no longer silently flips the CG to
    // curated just because an allowlist was written — so the
    // operator should know the allowlist is informational for read
    // access on this CG.
    //
    // Codex review round 5 on #873 (line 17485) — call site is
    // post-insert so the breadcrumb only fires for writes that
    // actually hit the store. A failing `store.insert` throws to the
    // caller before we reach this point, so the warn is a faithful
    // record of persisted state.
    await this.warnIfAllowlistWriteOnPublicCg(contextGraphId, ctx, 'inviteToContextGraph (peer)');

    if (existingAllowlist.length === 0) {
      this.upsertContextGraphMember({
        contextGraphId,
        principalType: 'node',
        principalId: this.peerId,
        role: 'curator',
        status: 'active',
        source: 'allowed-peer',
        displayName: this.nodeName,
      });
    }
    this.upsertContextGraphMember({
      contextGraphId,
      principalType: 'node',
      principalId: peerId,
      role: 'participant',
      status: 'active',
      source: 'allowed-peer',
    });

    // Allowlist updates are in _meta and propagate to peers via the
    // authenticated sync protocol, not unauthenticated gossip.

    this.log.info(ctx, `Invited peer ${peerId} to context graph "${contextGraphId}"`);
  }

  /**
   * Invite an agent (by Ethereum address) to join an existing context graph.
   * Adds the agent to the local allowlist in `_meta`.
   */
  async inviteAgentToContextGraph(this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    callerAgentAddress?: string,
    delegation?: SignedAgentDelegation,
  ): Promise<void> {
    await this.lookUpRecipientKeyBeforeAdmission(contextGraphId, agentAddress, callerAgentAddress);
    return this.withContextGraphJoinAdmissionLock(contextGraphId, (admissionLockToken) =>
      this.commitInviteAgentToContextGraph(
        admissionLockToken,
        contextGraphId,
        agentAddress,
        callerAgentAddress,
        delegation,
      ));
  }

  /** Policy-agnostic invite orchestration; caller must hold the CG admission lock. */
  async commitInviteAgentToContextGraph(this: DKGAgent,
    admissionLockToken: ContextGraphJoinAdmissionLockToken,
    contextGraphId: string,
    agentAddress: string,
    callerAgentAddress?: string,
    delegation?: SignedAgentDelegation,
  ): Promise<void> {
    const prepared = await this.prepareInviteAgentToContextGraph(
      admissionLockToken,
      contextGraphId,
      agentAddress,
      callerAgentAddress,
      delegation,
    );
    await this.commitPreparedInviteAgentToContextGraph(
      admissionLockToken,
      contextGraphId,
      prepared,
    );
  }

  /**
   * Complete every awaited invite preflight and return a single-use opaque
   * mutation capability. Preparing never changes membership state.
   */
  async prepareInviteAgentToContextGraph(this: DKGAgent,
    admissionLockToken: ContextGraphJoinAdmissionLockToken,
    contextGraphId: string,
    agentAddress: string,
    callerAgentAddress?: string,
    delegation?: SignedAgentDelegation,
  ): Promise<PreparedContextGraphAgentInviteMutation> {
    this.contextGraphJoinAdmissionLockManager.assertHeld(contextGraphId, admissionLockToken);
    if (!/^0x[0-9a-fA-F]{40}$/.test(agentAddress)) {
      throw new Error(`Invalid Ethereum address: "${agentAddress}".`);
    }
    const normalizedAgentAddress = ethers.getAddress(agentAddress);

    const exists = await this.contextGraphExists(contextGraphId);
    if (!exists) {
      throw new Error(`Context graph "${contextGraphId}" does not exist`);
    }

    const owner = await this.getContextGraphOwner(contextGraphId);
    if (!owner) {
      throw new Error(
        `Context graph "${contextGraphId}" has no known creator. ` +
        `Wait for sync to complete or create it locally first.`,
      );
    }
    this.assertCallerIsOwner(owner, callerAgentAddress, 'manage invitations');
    await requireMembersChangeable(this.contextGraphRegistrationsInFlight, contextGraphId, this.subscribedContextGraphs.get(contextGraphId)?.onChainId, () => this.readLocalContextGraphRegistrationStatus(contextGraphId), this.contextGraphRegistrationsUnused?.get(contextGraphId)?.number);

    const existingParticipants = await this.getPrivateContextGraphParticipants(contextGraphId);
    const alreadyAllowed = existingParticipants?.some(
      (a) => a.toLowerCase() === normalizedAgentAddress.toLowerCase(),
    ) ?? false;
    const membershipMeta = await this.getCgMeta(contextGraphId);
    const alreadyListedLocally = (await this.getOwnCgMetaFacts(contextGraphId)).allowedAgents
      .some((address) => address.toLowerCase() === normalizedAgentAddress.toLowerCase());
    const readmissions = await prepareReadmission(this.store, contextGraphId, normalizedAgentAddress);

    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const quadsToInsert: Quad[] = [];
    const curatorAgentAddress = (!existingParticipants || existingParticipants.length === 0)
      ? this.defaultAgentAddress
      : undefined;

    if (curatorAgentAddress) {
      quadsToInsert.push({
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
        object: `"${curatorAgentAddress}"`,
        graph: cgMetaGraph,
      });
    }

    // Registered participants can lack the curator-local allowlist proof row.
    // Repair that witness separately from authoritative roster idempotence.
    if (!alreadyListedLocally) {
      quadsToInsert.push({
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
        object: `"${normalizedAgentAddress}"`,
        graph: cgMetaGraph,
      });
    }

    let delegationUri: string | undefined;
    if (delegation) {
      delegationUri = `did:dkg:agent-delegation:${contextGraphId}:${normalizedAgentAddress.toLowerCase()}`;
      quadsToInsert.push({ subject: delegationUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: 'https://dkg.network/ontology#AgentDelegation', graph: cgMetaGraph });
      quadsToInsert.push({ subject: delegationUri, predicate: DKG_ONTOLOGY.DKG_DELEGATION_AGENT, object: `"${normalizedAgentAddress.toLowerCase()}"`, graph: cgMetaGraph });
      quadsToInsert.push({ subject: delegationUri, predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, object: `"${delegation.issuedAtMs}"`, graph: cgMetaGraph });
      if (delegation.expiresAtMs && delegation.expiresAtMs > 0) {
        quadsToInsert.push({ subject: delegationUri, predicate: DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT, object: `"${delegation.expiresAtMs}"`, graph: cgMetaGraph });
      }
      if (delegation.delegateePeerId) {
        quadsToInsert.push({ subject: delegationUri, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER, object: `"${delegation.delegateePeerId}"`, graph: cgMetaGraph });
      }
      if (delegation.delegateeOpKey) {
        quadsToInsert.push({ subject: delegationUri, predicate: DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY, object: `"${delegation.delegateeOpKey.toLowerCase()}"`, graph: cgMetaGraph });
      }
      quadsToInsert.push({ subject: delegationUri, predicate: SIGNED_DELEGATION_PREDICATE, object: `"${encodeSignedDelegation(delegation)}"`, graph: cgMetaGraph });
    }

    // A registered graph's chain roster is the authoritative read roster.
    // Resolve and compare it during prepare so commit can cross the chain
    // mutation boundary first, before changing local metadata. Retrying after
    // a chain-success/local-store-failure is safe: the fresh roster makes the
    // already-applied chain additions no-ops and completes the local half.
    // Participant agents govern READ access only for private/curated CGs. A
    // public CG may still have a distinct local publisher gate.
    const candidateChainAgents = [curatorAgentAddress, normalizedAgentAddress]
      .filter((address): address is string => address !== undefined)
      .map((address) => ethers.getAddress(address));
    const registeredParticipantMutation = await prepareRegisteredParticipantMutation({
      operation: 'add',
      contextGraphId,
      agentAddresses: candidateChainAgents,
      chain: this.chain,
      // This roster decides whether a transaction is sent, not merely when.
      rosterFreshness: 'live',
      resolveAuthority: () => withRpcUsageSite(
        CG_AUTH_RPC_SITES.memberAdd,
        () => this.resolveRegisteredContextGraphAuthority(
          contextGraphId,
          LIVE_PARTICIPANT_MUTATION_AUTHORITY_READ,
        ),
      ),
    });

    // Every admission path (direct invite, approval and delegation refresh) must
    // validate recipient readiness before changing the authoritative roster.
    if (registeredParticipantMutation.kind === 'registered-private' || membershipMeta.accessPolicy === 'private') {
      await this.assertRecipientKeyForAdmission(contextGraphId, normalizedAgentAddress);
    }

    return this.contextGraphMembershipMutations.prepare(
      admissionLockToken,
      contextGraphId,
      {
        contextGraphId,
        agentAddress: normalizedAgentAddress,
        delegation,
        alreadyAllowed,
        noOp: alreadyAllowed && alreadyListedLocally
          && !delegation
          && registeredParticipantMutation.agentAddresses.length === 0,
        cgMetaGraph,
        delegationUri,
        quadsToInsert,
        curatorAgentAddress,
        registeredParticipantMutation,
        readmissions,
      },
    );
  }

  /**
   * Cross the membership write boundary using a prepared capability. There
   * are no awaited preflights before the first store mutation in this method.
   */
  async commitPreparedInviteAgentToContextGraph(this: DKGAgent,
    admissionLockToken: ContextGraphJoinAdmissionLockToken,
    contextGraphId: string,
    prepared: PreparedContextGraphAgentInviteMutation,
  ): Promise<void> {
    this.contextGraphJoinAdmissionLockManager.assertHeld(contextGraphId, admissionLockToken);
    const plan = this.contextGraphMembershipMutations.consume(
      admissionLockToken,
      contextGraphId,
      prepared,
    );
    const {
      agentAddress,
      delegation,
      alreadyAllowed,
      noOp,
      cgMetaGraph,
      delegationUri,
      quadsToInsert,
      curatorAgentAddress,
      registeredParticipantMutation,
      readmissions,
    } = plan;
    const ctx = createOperationContext('system');

    // Preserve idempotent manual re-invites while keeping even the local
    // membership projection on the commit side of the prepared capability.
    if (noOp) {
      this.upsertContextGraphMember({
        contextGraphId,
        principalType: 'agent',
        principalId: agentAddress,
        role: 'participant',
        status: 'active',
        source: 'allowed-agent',
      });
      this.log.info(ctx, `Agent ${agentAddress} already in allowlist for "${contextGraphId}" — skipping`);
      return;
    }

    // Chain roster first: it is the live read authority for registered CGs.
    // A failed transaction leaves local metadata unchanged. If a later local
    // write fails, retry observes the already-updated roster and completes
    // locally without sending duplicate transactions.
    await commitRegisteredParticipantMutation({
      prepared: registeredParticipantMutation,
      invalidateRoster: (onChainId) => {
        this.onChainParticipantAgentsCache.delete(onChainId.toString());
      },
    });

    // A synchronous admission-specific guard can run after prepare returns
    // and immediately before this call. For registered graphs the first
    // persistent mutation is the chain roster update above; local metadata is
    // committed only after that authority update succeeds.
    if (delegationUri) {
      await deleteByPatternWithoutCount(this.store, { graph: cgMetaGraph, subject: delegationUri });
    }
    if (quadsToInsert.length > 0) {
      await this.store.insert(quadsToInsert);
    }
    // Re-invitation supersedes the local revocation tombstone. Clear it only
    // after both the authoritative chain addition and the replacement local
    // allowlist have succeeded. If either earlier step fails, the tombstone
    // continues to deny access until a retry completes the mutation. The other
    // nodes get to see the invitation of a removed member from here on.
    await applyReadmissions(this.store, contextGraphId, readmissions);
    if (readmissions.size > 0) this.contextGraphMetaProjection.markDirty(contextGraphId);
    this.invalidateListContextGraphsCache();


    // Private admission changes the release-native RFC-64 roster even when
    // the graph was registered before this member joined. Advance the
    // curator-authored metadata generation under the same admission lock,
    // then refresh the locally accepted authority before notifying the new
    // member. Delegation-only refreshes keep the existing roster generation.
    if (!alreadyAllowed) {
      const rosterVersion = await this.advanceRfc64PrivateRosterVersionV1(contextGraphId);
      if (rosterVersion !== null) {
        await this.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId).catch((error) => {
          this.log.warn(
            ctx,
            `RFC-64 private roster rotation remains incomplete for "${contextGraphId}": ${error instanceof Error ? error.message : String(error)}`,
          );
          return null;
        });
      }
    }

    if (curatorAgentAddress) {
      this.upsertContextGraphMember({
        contextGraphId,
        principalType: 'agent',
        principalId: curatorAgentAddress,
        role: 'curator',
        status: 'active',
        source: 'allowed-agent',
      });
    }

    // Issue #865 — companion warning to the peer-invite path above.
    // Allowlist writes on explicit-public CGs are allowed (the
    // publishPolicy=curated + accessPolicy=public combination is a
    // valid CG mode where the allowlist gates publishers, not
    // subscribers), but the operator should know that the read-side
    // gate stays open per the explicit `accessPolicy="public"`.
    //
    // Codex review round 4/5 on #873 — fires AFTER `store.insert`
    // succeeds so the breadcrumb is a faithful record of persisted
    // state (a failing insert throws before this point). Gated on
    // `!alreadyAllowed` because re-approves that only refresh a
    // delegation don't grow the allowlist, so they don't warrant
    // the public-CG breadcrumb.
    if (!alreadyAllowed) {
      await this.warnIfAllowlistWriteOnPublicCg(contextGraphId, ctx, 'inviteAgentToContextGraph');
    }

    this.upsertContextGraphMember({
      contextGraphId,
      principalType: 'agent',
      principalId: agentAddress,
      role: 'participant',
      status: 'active',
      source: 'allowed-agent',
    });

    this.log.info(
      ctx,
      delegation
        ? `Invited agent ${agentAddress} to context graph "${contextGraphId}" with delegation (peer=${delegation.delegateePeerId ?? 'n/a'}, opKey=${delegation.delegateeOpKey ?? 'n/a'})`
        : `Invited agent ${agentAddress} to context graph "${contextGraphId}"`,
    );
  }

  /**
   * Remove an agent from a context graph's allowlist.
   */
  async removeAgentFromContextGraph(this: DKGAgent, contextGraphId: string, agentAddress: string, callerAgentAddress?: string): Promise<void> {
    return this.withContextGraphJoinAdmissionLock(contextGraphId, (admissionLockToken) =>
      this.commitRemoveAgentFromContextGraph(
        admissionLockToken,
        contextGraphId,
        agentAddress,
        callerAgentAddress,
      ));
  }

  /** Internal agent-membership removal; caller must hold the CG admission lock. */
  async commitRemoveAgentFromContextGraph(
    this: DKGAgent,
    admissionLockToken: ContextGraphJoinAdmissionLockToken,
    contextGraphId: string,
    agentAddress: string,
    callerAgentAddress?: string,
  ): Promise<void> {
    this.contextGraphJoinAdmissionLockManager.assertHeld(contextGraphId, admissionLockToken);
    const ctx = createOperationContext('system');
    if (!/^0x[0-9a-fA-F]{40}$/.test(agentAddress)) {
      throw new Error(`Invalid Ethereum address: "${agentAddress}".`);
    }
    const normalizedAgentAddress = ethers.getAddress(agentAddress);

    const exists = await this.contextGraphExists(contextGraphId);
    if (!exists) {
      throw new Error(`Context graph "${contextGraphId}" does not exist`);
    }

    const owner = await this.getContextGraphOwner(contextGraphId);
    if (!owner) {
      throw new Error(
        `Context graph "${contextGraphId}" has no known creator. ` +
        `Wait for sync to complete or create it locally first.`,
      );
    }
    this.assertCallerIsOwner(owner, callerAgentAddress, 'manage participants');
    await requireMembersChangeable(this.contextGraphRegistrationsInFlight, contextGraphId, this.subscribedContextGraphs.get(contextGraphId)?.onChainId, () => this.readLocalContextGraphRegistrationStatus(contextGraphId), this.contextGraphRegistrationsUnused?.get(contextGraphId)?.number);

    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = contextGraphDataGraphUri(contextGraphId);
    const storedAllowedAgentAddresses = (await this.getCgMeta(contextGraphId)).allowedAgents
      .filter((address) => address.toLowerCase() === normalizedAgentAddress.toLowerCase());

    // Revoke in the authoritative chain roster before deleting or tombstoning
    // local metadata. A chain failure therefore cannot create a misleading
    // local success. The fresh roster check makes retries idempotent after a
    // chain-success/local-store-failure split.
    const registeredParticipantMutation = await prepareRegisteredParticipantMutation({
      operation: 'remove',
      contextGraphId,
      agentAddresses: [normalizedAgentAddress],
      chain: this.chain,
      // A roster behind the chain here does not delay the revocation, it
      // cancels it: the agent is filtered out as "not present", no transaction
      // is sent, and it stays on the chain roster while local state records a
      // removal. See `prepareRegisteredParticipantMutation`.
      rosterFreshness: 'live',
      resolveAuthority: () => withRpcUsageSite(
        CG_AUTH_RPC_SITES.memberRemove,
        () => this.resolveRegisteredContextGraphAuthority(
          contextGraphId,
          LIVE_PARTICIPANT_MUTATION_AUTHORITY_READ,
        ),
      ),
    });
    await commitRegisteredParticipantMutation({
      prepared: registeredParticipantMutation,
      invalidateRoster: (onChainId) => {
        this.onChainParticipantAgentsCache.delete(onChainId.toString());
      },
    });

    // Persist a LOCAL tombstone before deleting any positive local projection
    // so the recipient resolver excludes this agent from future sender-key
    // wraps even if peer sync later replicates the old allowlist. After the
    // chain mutation above, every remaining partial-failure state is therefore
    // fail-closed—even for an unregistered graph.
    await this.store.insert(await removalRows(this.store, contextGraphId, normalizedAgentAddress));
    for (const storedAddress of storedAllowedAgentAddresses) {
      await deleteByPatternWithoutCount(this.store, {
        graph: cgMetaGraph,
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.DKG_ALLOWED_AGENT,
        object: `"${storedAddress}"`,
      });
    }
    // Also drop any agent-delegation for this agent, otherwise their
    // node retains sync access via the delegation gate (peer-id /
    // op-key allowlist) even after the agent is removed from the
    // primary allowlist. See `inviteAgentToContextGraph` for the
    // matching write side.
    const delegationUri = `did:dkg:agent-delegation:${contextGraphId}:${normalizedAgentAddress.toLowerCase()}`;
    await deleteByPatternWithoutCount(this.store, { graph: cgMetaGraph, subject: delegationUri });
    this.invalidateListContextGraphsCache();
    this.contextGraphMetaProjection.markDirty(contextGraphId);
    this.deleteContextGraphMember(contextGraphId, 'agent', normalizedAgentAddress);
    // Reconciled after the projection is invalidated at the end of removal.
    // Drop any cached sender-key send state for this CG so the next
    // write re-resolves recipients (now excluding the revoked agent
    // via the tombstone) and mints a fresh epoch. Without this the
    // curator would keep using the pre-revoke chain key + epoch, which
    // was already distributed to the revoked agent.
    const cgPrefix = `${contextGraphId}\0`;
    for (const key of [...this.swmSenderKeySendStates.keys()]) {
      if (key.startsWith(cgPrefix)) {
        this.swmSenderKeySendStates.delete(key);
      }
    }
    await this.saveSwmSenderKeyState();
    // Authority generation is durable but fallible. It deliberately follows
    // confidentiality-critical sender-key invalidation: a failed metadata
    // UPDATE may leave catalog authority visibly incomplete, but it must never
    // leave a revoked member able to decrypt a subsequent private share.
    const rosterVersion = await this.advanceRfc64PrivateRosterVersionV1(contextGraphId);
    if (rosterVersion !== null) {
      await this.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId).catch((error) => {
        this.log.warn(
          ctx,
          `RFC-64 private roster removal remains incomplete for "${contextGraphId}": ${error instanceof Error ? error.message : String(error)}`,
        );
        return null;
      });
    }
    // Reconciled after the projection is invalidated at the end of removal.
    // `queueSharedMemoryGossipSubscription` may start a metadata projection
    // read while the revocation mutation is still completing. Invalidate once
    // more after all awaited removal work so that an in-flight pre-revoke
    // snapshot cannot become the clean cached value returned to the very next
    // admission check.
    this.contextGraphMetaProjection.markDirty(contextGraphId);
    this.queueSharedMemoryGossipSubscription(contextGraphId);

    this.log.info(ctx, `Removed agent ${normalizedAgentAddress} from context graph "${contextGraphId}" (tombstoned)`);
  }

  /**
   * Rename a context graph (updates its `schema:name` display label).
   *
   * Writes into the CG's `_meta` graph (used as the private/curated CG
   * definition index) and, for an open CG, also into the ONTOLOGY graph
   * (primary source for `listContextGraphs()` on open CGs), so the rename is
   * durable regardless of which graph type the CG was originally created
   * in. A private/curated CG's name stays in `_meta`, like its definition.
   * Previous display-name triples are wiped from both graphs first to
   * guarantee idempotent rename (no "two names in the store").
   *
   * Authorization: same as other CG mutations — only the creator can
   * rename. Enforced via `assertCallerIsOwner`.
   */
  async renameContextGraph(this: DKGAgent,
    contextGraphId: string,
    name: string,
    callerAgentAddress?: string,
  ): Promise<void> {
    const ctx = createOperationContext('system');
    const trimmed = typeof name === 'string' ? name.trim() : '';
    if (!trimmed) {
      throw new Error('Context graph name must be a non-empty string.');
    }

    const exists = await this.contextGraphExists(contextGraphId);
    if (!exists) {
      throw new Error(`Context graph "${contextGraphId}" does not exist`);
    }

    const owner = await this.getContextGraphOwner(contextGraphId);
    if (!owner) {
      throw new Error(
        `Context graph "${contextGraphId}" has no known creator. ` +
        `Wait for sync to complete or create it locally first.`,
      );
    }
    this.assertCallerIsOwner(owner, callerAgentAddress, 'rename context graph');

    const isPrivate = await this.isPrivateContextGraph(contextGraphId);
    await replaceContextGraphMetadataFact(this.store, contextGraphId, {
      predicate: DKG_ONTOLOGY.SCHEMA_NAME,
      object: `"${escapeSparqlLiteral(trimmed)}"`,
      graphs: contextGraphMetadataGraphs(contextGraphId, { curated: isPrivate }),
    });
    this.invalidateListContextGraphsCache();
    this.contextGraphMetaProjection.markDirty(contextGraphId);

    this.log.info(ctx, `Renamed context graph "${contextGraphId}" to "${trimmed}"`);
  }

  /**
   * List allowed agents for a context graph.
   */
  async getContextGraphAllowedAgents(this: DKGAgent, contextGraphId: string): Promise<string[]> {
    // Subtract `dkg:revokedAgent` tombstones from the allowlist union
    // so a curator who has called `removeAgentFromContextGraph` sees
    // their authoritative view, not the union with peer-sync-replicated
    // copies of the original allowlist. Without this, the /participants
    // endpoint and every sync-auth check that consults this method would
    // silently re-include a revoked agent the moment another node's
    // local CG metadata gossiped back (see C1 devnet harness for the
    // reproducer + `removeAgentFromContextGraph` for the write side).
    const meta = await this.getCgMeta(contextGraphId);
    const allowed = meta.allowedAgents;
    const revoked = new Set(meta.revokedAgents.map((addr) => addr.toLowerCase()));
    if (revoked.size === 0) return allowed;
    return allowed.filter((addr) => !revoked.has(addr.toLowerCase()));
  }

  // ---------------------------------------------------------------------------
  // Join Request — signed request / approval flow for curated CGs
  // ---------------------------------------------------------------------------

  /**
   * Create a signed join request for a curated context graph.
   * The requesting agent signs `keccak256(contextGraphId ‖ agentAddress ‖ timestamp)`
   * with its custodial wallet, producing a verifiable proof of identity.
   */
}
