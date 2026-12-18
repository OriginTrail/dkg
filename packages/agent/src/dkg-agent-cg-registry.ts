// SPDX-License-Identifier: Apache-2.0

/**
 * Context-graph registration / sub-graph subsystem extracted from dkg-agent.ts
 * as a mixin holder: on-chain registration + policy reads, stored
 * registration options, allowed-peers, sub-graph create/list/remove,
 * local-CG materialization, and endorsement trust-target helpers. 1:1 move;
 * methods take `this: DKGAgent` so cross-calls resolve against the composed
 * class.
 */


import { contextGraphBindingAbortReason, raceContextGraphBindingAgainstAbort } from './internal/context-graph-binding-abort.js';
import { createHash, randomUUID } from 'node:crypto';
import type { ApprovedPrivateReplicaAuthority } from './approved-private-replica.js';
import {
  resolveApprovedPrivateReplicaAuthorityWithinRuns,
  type ApprovedPrivateReplicaProofOutcome,
} from './approved-private-replica-proof-runs.js';
import {
  DKGNode, ProtocolRouter, GossipSubManager, TypedEventBus, DKGEvent,
  LibP2PNetwork, PeerResolver, StubNetworkStateRegistry,
  PROTOCOL_ACCESS, PROTOCOL_PUBLISH, PROTOCOL_SYNC, PROTOCOL_QUERY_REMOTE, PROTOCOL_STORAGE_ACK, PROTOCOL_STORAGE_ACK_V2, PROTOCOL_GET_CIPHERTEXT_CHUNK, PROTOCOL_VERIFY_PROPOSAL, PROTOCOL_JOIN_REQUEST,
  PROTOCOL_SWM_SENDER_KEY, PROTOCOL_SWM_UPDATE, PROTOCOL_SWM_SHARE_ACK, PROTOCOL_SWM_HOST_CATCHUP, PROTOCOL_MESSAGE,
  contextGraphPublishTopic, contextGraphWorkspaceTopic, contextGraphAppTopic, contextGraphUpdateTopic, contextGraphFinalizationTopic,
  contextGraphDataGraphUri, contextGraphMetaGraphUri, contextGraphWorkspaceGraphUri, contextGraphWorkspaceMetaGraphUri,
  contextGraphSharedMemoryUri,
  contextGraphVerifiableMemoryUri, contextGraphVerifiableMemoryMetaUri,
  contextGraphDataUri, contextGraphMetaUri, assertionLifecycleUri, contextGraphAssertionUri,
  deriveCuratorDidFromCgId,
  MemoryLayer, memoryLayerSlug,
  computeACKDigest,
  encodePublishRequest,
  encodeKAUpdateRequest,
  encodeGossipEnvelope,
  computeGossipSigningPayload,
  GOSSIP_ENVELOPE_VERSION,
  GOSSIP_TYPE_WORKSPACE_PUBLISH,
  encodeFinalizationMessage, type FinalizationMessageMsg,
  decodeGossipEnvelope, type GossipEnvelopeMsg,
  decodeEncryptedWorkspacePayload, ENCRYPTED_WORKSPACE_ENVELOPE_TYPE,
  decodeSwmSenderKeyMessage, SWM_SENDER_KEY_MESSAGE_TYPE,
  getGenesisQuads, computeNetworkId, SYSTEM_CONTEXT_GRAPHS, DKG_ONTOLOGY,
  Logger, createOperationContext, sparqlString, escapeSparqlLiteral, isSafeIri, assertSafeIri,
  TrustLevel,
  TRUST_LEVEL_PREDICATE,
  buildTrustLevelQuads,
  isTrustLevelQuad,
  buildAuthorAttestationTypedData, AUTHOR_SCHEME_VERSION_V1, type AuthorAttestationTypedData,
  buildAssertionSealQuads, buildAssertionPublishReceiptQuads,
  parseAssertionSealQuads, type AssertionSeal,
  WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
  WORKSPACE_RECIPIENT_ENCRYPTION_KEY_PURPOSE,
  computeWorkspaceAgentEncryptionKeyProofPayload,
  computeWorkspaceAgentEncryptionKeyRevocationPayload,
  decodeWorkspaceEncryptionKey,
  encodeWorkspaceEncryptionKey,
  workspaceAgentEncryptionKeyId,
  SWM_SENDER_KEY_PACKAGE_ACK_TYPE,
  SWM_SENDER_KEY_PACKAGE_ACK_RETRYABLE_REASON_CODES,
  SWM_SENDER_KEY_PACKAGE_VERSION,
  computeSwmSenderKeyMembershipHash,
  computeSwmSenderKeyPackageAAD,
  decodeWorkspacePublishRequest,
  decodeSwmSenderKeyPackage,
  decodeSwmSenderKeyPackageAck,
  decryptSwmSenderKeyMessage,
  decryptSwmSenderKeyPackage,
  encodeSwmSenderKeyMessage,
  encodeSwmSenderKeyPackage,
  encodeSwmSenderKeyPackageAck,
  encodeSwmShareAck,
  decodeSwmShareAck,
  encryptSwmSenderKeyMessage,
  encryptSwmSenderKeyPackage,
  generateEd25519Keypair,
  generateSwmSenderChainKey,
  generateSwmSenderEpochId,
  ratchetSwmSenderChainKey,
  uint64ForProto,
  SWM_SENDER_KEY_SKIPPED_MESSAGE_CACHE_LIMIT,
  type DKGNodeConfig, type OperationContext, type GetView, type AssertionDescriptor, type AssertionEvent, type AssertionState,
  type SwmSenderKeyMessageMsg,
  type SwmSenderKeyPackageAckReasonCode,
  type SwmSenderKeyPackageMsg,
  type WorkspaceRecipientEncryptionKey,
  InMemoryMessageIdempotencyStore,
  InMemoryProtocolOutboxStore,
  type MessageIdempotencyStore,
  type ProtocolOutboxStore,
  type ProtocolOutboxEntry,
  encryptV10PublishPayload,
  encryptChunked,
  buildCiphertextChunksRoot,
  computeGossipSigningPayloadV2,
  GOSSIP_TYPE_WORKSPACE_PUBLISH_CHUNKED,
  ciphertextChunkStoreGraph,
  ciphertextChunkStoreSubject,
  CIPHERTEXT_CHUNK_PREDICATE,
  type SubscriptionSource,
  SUBSCRIPTION_SOURCES,
  pickNetworkTunables,
  assertRdfLiteralMutf8Safe,
  contextGraphOnChainIdBindingQuery,
  contextGraphMetadataHomeGraph,
} from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, createTripleStore, deleteByPatternWithoutCount, tryUpdateWithTouchedGraphs, type TripleStore, type TripleStoreConfig, type Quad, type LargeLiteralStorageConfig } from '@origintrail-official/dkg-storage';
import { EVMChainAdapter, NoChainAdapter, enrichEvmError, buildKnowledgeAssetUal, CONTEXT_GRAPH_AUTHORITY_RPC_SITES as CG_AUTH_RPC_SITES, withRpcRequestContext, withRpcUsageSite, type EVMAdapterConfig, type ChainAdapter, type ContextGraphAuthorityReadOptions, type ContextGraphAuthoritySnapshot, type CreateContextGraphParams, type CreateOnChainContextGraphParams, type CreateOnChainContextGraphResult, type TxResult, type V10PublishingConvictionAccountInfo } from '@origintrail-official/dkg-chain';
import {
  DKGPublisher, PublishHandler, SharedMemoryHandler, UpdateHandler, ChainEventPoller, AccessHandler, AccessClient,
  PublishJournal, StaleWriteError,
  ACKCollector, StorageACKHandler,
  VerifyCollector, VerifyProposalHandler, buildVerificationMetadata,
  resolveWorkspaceAgentRecipients,
  computeTripleHashV10 as computeTripleHash, computeFlatKCRootV10 as computeFlatKCRoot, skolemizeByEntity, isReservedSubject, computePrivateRootV10 as computePrivateRoot,
  canonicalPublishPayload,
  resolveLiftWorkspaceSlice,
  validateLiftPublishPayload,
  subtractFinalizedExactQuads,
  TripleStoreAsyncLiftPublisher,
  TripleStoreAsyncPromoteQueue,
  FileWorkspacePublicSnapshotStore,
  parseWorkspacePublicSnapshotNQuads,
  type AsyncPromoteQueue, type AsyncPromoteQueueConfig,
  type PromoteJob, type PromoteListFilter,
  wrapAsRpcPreconditionIfApplicable,
  type PublishOptions, type PublishResult, type PhaseCallback, type KAMetadata, type CASCondition,
  type CollectedACK,
  type WorkspaceAgentRecipient,
  type WorkspaceAgentRecipientResolution,
  type WorkspaceAgentRecipientResolverInput,
  type WorkspaceSenderKeyEncryptInput,
  type SharedMemoryPublicSnapshotStorageConfig, type WorkspacePublicSnapshotStore,
  hasSubGraphRegistration, type UnregisteredSubGraphResolution,
} from '@origintrail-official/dkg-publisher';
import { resolveUnregisteredSubGraphFromPeers } from './peer-sub-graph-registration.js';
import { join } from 'node:path';
import {
  DKGQueryEngine, QueryHandler,
  emptyQueryResultForKind,
  validateReadOnlySparql,
  type QueryRequest, type QueryResponse, type QueryAccessConfig, type LookupType,
} from '@origintrail-official/dkg-query';
import { finalizedTargetPlan, projectFinalizedTargets, peekFinalizedTargets } from './internal/context-graph-authority/finalized-target-projection.js';
import { isRfc64AuthorityRpcCircuitOpenErrorV1 } from
  './rfc64/authority-rpc-circuit-breaker-v1.js';
import {
  finalizedContextGraphIdentityMismatchV1, finalizedContextGraphSnapshotMismatchV1, resolveFinalizedContextGraphNameBindingV1,
} from './internal/context-graph-authority/finalized-context-graph-binding.js';
import { DKGAgentWallet, type AgentWallet } from './agent-wallet.js';

import { ProfileManager } from './profile-manager.js';
import { DiscoveryClient, type SkillSearchOptions, type DiscoveredAgent, type DiscoveredOffering } from './discovery.js';
import { MessageHandler, type SkillHandler, type SkillRequest, type SkillResponse, type ChatHandler, type ChatAclCheck } from './messaging.js';
import { ed25519ToX25519Private, ed25519ToX25519Public } from './encryption.js';
import { AGENT_REGISTRY_CONTEXT_GRAPH, canonicalAgentDidSubject, collectPublishableMultiaddrs, type AgentProfileConfig } from './profile.js';
import {
  signAgentDelegation,
  verifyAgentDelegation,
  type SignedAgentDelegation,
} from './auth/agent-delegation.js';
import { SyncVerifyWorker } from './sync-verify-worker.js';
import {
  contextGraphReadAuthorityDependencyOf,
  type ContextGraphReadAuthorityDependency,
} from './context-graph-authority-dependency.js';
import { bindRandomSampling, type RandomSamplingHandle, type RandomSamplingStatus } from './random-sampling-bind.js';
import { connectToMultiaddr, ensurePeerConnected as ensurePeerConnectedAtom, primeCatchupConnections as primeCatchupConnectionsAtom } from './p2p/peer-connect.js';
import { Messenger, type SloProtocolStats } from './p2p/messenger.js';
import {
  createCGMemberEnumerator,
  type CGMemberEnumerator,
} from './swm/enumerate-cg-members.js';
import {
  chooseFanOutTier,
  executeSubstrateFanOut,
  classifySendResult,
  FANOUT_RESPONSE_REJECTED,
  FANOUT_RESPONSE_RETRYABLE,
  type FanOutBookkeeper,
  type FanOutPeerRecord,
  type FanOutPlan,
} from './swm/substrate-fanout.js';
import {
  createSwmAckQuorum,
  type SwmAckQuorum,
} from './swm/ack-quorum.js';
import { SwmHostModeStore, type SwmHostModeStoreLimits } from './swm/host-mode-store.js';
import {
  BEACON_ACCESS_POLICY_CURATED,
  BEACON_REANNOUNCE_INTERVAL_MS,
  DKG_CG_DISCOVERY_TOPIC,
  decodeCgDiscoveryBeacon,
  encodeCgDiscoveryBeacon,
  mintCgDiscoveryBeacon,
  verifyCgDiscoveryBeacon,
} from './swm/cg-discovery-beacon.js';
import { DiscoveryRateLimit } from './swm/discovery-rate-limit.js';
import {
  decodeSwmHostCatchupRequest,
  encodeSwmHostCatchupRequest,
  encodeSwmHostCatchupResponse,
  decodeSwmHostCatchupResponse,
  DEFAULT_MAX_BYTES as SWM_HOST_CATCHUP_DEFAULT_MAX_BYTES,
  DEFAULT_MAX_ENTRIES as SWM_HOST_CATCHUP_DEFAULT_MAX_ENTRIES,
  SWM_HOST_CATCHUP_WIRE_VERSION,
  type SwmHostCatchupResponseEntry,
} from './swm/host-catchup-wire.js';
import {
  CatchupReplayGuard,
  mintSignedCatchupRequest,
  verifySignedCatchupRequest,
} from './swm/host-catchup-sign.js';
import {
  createCiphertextChunkCatchupReplayGuard,
  decodeCiphertextChunkCatchupRequest,
  encodeCiphertextChunkCatchupRequest,
  encodeCiphertextChunkCatchupResponse,
  decodeCiphertextChunkCatchupResponse,
  mintSignedCiphertextChunkCatchupRequest,
  verifySignedCiphertextChunkCatchupRequest,
  CIPHERTEXT_CHUNK_CATCHUP_WIRE_VERSION,
  type CiphertextChunkCatchupRequest,
  type CiphertextChunkCatchupResponse,
} from './swm/ciphertext-chunk-catchup.js';
import { waitForPeerProtocol } from './p2p/protocol-readiness.js';
import { orderCatchupPeers } from './p2p/peer-selection.js';
import { reconcileWarmCoreConnections, type WarmCoreAgent } from './p2p/warm-core-connections.js';
import { fetchSyncPages, type SyncPageResult } from './sync/requester/page-fetch.js';
import { getSyncCheckpointKey } from './sync/checkpoint/state.js';
import { runDurableSync } from './sync/requester/durable-sync.js';
import { runSharedMemorySync } from './sync/requester/shared-memory-sync.js';
import { buildSyncRequestEnvelope, type SyncPhase } from './sync/auth/request-build.js';
import { authorizePrivateSyncRequest } from './sync/auth/request-authorize.js';
import { registerSyncHandler } from './sync/responder/sync-handler.js';
import { runSyncOnConnect } from './sync/on-connect/sync-on-connect.js';
import {
  generateCustodialAgent, registerSelfSovereignAgent, agentFromPrivateKey,
  ensureWorkspaceEncryptionKey,
  hashAgentToken,
  activeWorkspaceEncryptionKeys,
  appendCustodialWorkspaceEncryptionKey,
  revokeCustodialWorkspaceEncryptionKey,
  attachRevocationToWorkspaceEncryptionKey,
  migrateLegacyWorkspaceEncryptionFields,
  refreshDefaultEncryptionKeyView,
  type AgentKeyRecord,
  type KeystoreEntry,
  type WorkspaceEncryptionKeyEntry,
} from './agent-keystore.js';
import { GossipPublishHandler } from './gossip-publish-handler.js';
import { FinalizationHandler } from './finalization-handler.js';
import { reconcileContextGraph, RecentUalSet, type ChainReconcilerDeps, type OrdinalOutcome } from './chain-reconciler.js';
import { createCursorState, type CursorState } from './reconcile-cursor.js';
// rc.9 PR-10: JoinApprovalRetryQueue removed — substrate outbox
// (durable, SQLite-backed) replaces it. We keep a minimal local
// type alias so listPendingJoinApprovalRetries() retains its old
// public shape while it stubs out to []. PR-12 rebuilds the operator
// diagnostic surface on top of the substrate outbox and will return
// real entries with substrate-shaped metadata.
type JoinApprovalRetryEntry = {
  contextGraphId: string;
  agentAddress: string;
  attempts: number;
  firstFailureAt: number;
  nextAttemptAt: number;
  lastError: string;
};
import { multiaddr } from '@multiformats/multiaddr';
import { buildCclPolicyQuads, buildPolicyApprovalQuads, buildPolicyRevocationQuads, hashCclPolicy, type CclPolicyRecord, type PolicyApprovalBinding } from './ccl-policy.js';
import { CclEvaluator, parseCclPolicy, validateCclPolicy, type CclEvaluationResult, type CclFactTuple } from './ccl-evaluator.js';
import { buildCclEvaluationQuads } from './ccl-evaluation-publish.js';
import { buildManualCclFacts, resolveFactsFromSnapshot, type CclFactResolutionMode } from './ccl-fact-resolution.js';
import {
  strip, stripLiteral, jsonLdToQuads,
  type JsonLdContent,
} from './dkg-agent-utils.js';
import {
  PRIVATE_DATA_ANCHOR,
  SYNC_PAGE_SIZE,
  SYNC_PAGE_RETRY_ATTEMPTS,
  SYNC_TOTAL_TIMEOUT_MS,
  SYNC_PAGE_TIMEOUT_MS,
  SYNC_ROUTER_ATTEMPTS,
  SYNC_PROTOCOL_CHECK_ATTEMPTS,
  SYNC_PROTOCOL_CHECK_DELAY_MS,
  SYNC_AUTH_MAX_AGE_MS,
  JOIN_DELEGATION_VALIDITY_MS,
  JOIN_REQUEST_SEND_TIMEOUT_MS,
  SYNC_ACCESS_DENIED_MARKER,
  LOCAL_ACCESS_OPEN,
  LOCAL_ACCESS_CURATED,
  EVM_PUBLISH_CURATED,
  EVM_PUBLISH_OPEN,
  MAX_CONTEXT_GRAPH_PARTICIPANT_AGENTS,
  META_REFRESH_COOLDOWN_MS,
  SYNC_MIN_GRAPH_BUDGET_MS,
  DEBUG_SYNC_PROGRESS,
  DEFAULT_SWM_TTL_MS,
  SWM_CLEANUP_INTERVAL_MS,
  SYNC_DENIED_RESPONSE,
  GOSSIP_DIAL_COOLDOWN_MS,
  GOSSIP_DIAL_TIMEOUT_MS,
  CATCHUP_ON_CONNECT_COOLDOWN_MS,
  SYNC_RECONCILER_INTERVAL_MS,
  SYNC_STALENESS_THRESHOLD_MS,
  RANDOM_SAMPLING_BIND_RETRY_MS,
  STORAGE_ACK_REGISTRATION_RETRY_MS,
  JOIN_APPROVAL_RETRY_TICK_MS,
  MESSAGE_OUTBOX_TICK_MS,
  AGENT_PROFILE_HEARTBEAT_MS,
  AGENT_PROFILE_STALE_THRESHOLD_MS,
  WARM_CORE_CONNECTIONS_ENABLED,
  WARM_CORE_RECONCILE_INTERVAL_MS,
  WARM_CORE_MAX,
  WARM_CORE_KEEPALIVE_TAG,
  WARM_CORE_DIAL_TIMEOUT_MS,
  CIPHERTEXT_CHUNK_SIZE_BYTES,
  BOOT_CHAIN_IDENTITY_TIMEOUT_MS,
  MIN_STORAGE_ACK_REGISTRATION_RETRY_MS,
  TIMEOUT_SENTINEL,
  ON_CHAIN_PUBLISH_POLICY_CACHE_TTL_MS,
  CONTEXT_GRAPH_NAME_HASH_RESOLUTION_TIMEOUT_MS,
  SWM_SENDER_KEY_PENDING_DRAIN_LOG_CTX,
} from './dkg-agent-constants.js';
import { chainAuthorityReadBudgetsOf } from './chain-authority-read-budgets.js';
import { finalizedAuthorityColdResolutionOf } from
  './finalized-authority-cold-resolution.js';
import { isBoundedOperationTimeoutError, runBoundedOperation } from './bounded-operation.js';
import { raceWithBootTimeout, isTransientBootChainError } from './dkg-agent-boot.js';
import * as diagnostics from './dkg-agent-diagnostics.js';
import {
  ContextGraphNotFoundError,
  InvalidContentError,
  StaleSenderKeyTargetError,
  SwmSenderKeySetupRejectionError,
  SyncAccessDeniedError,
  type PreSignedAuthorAttestation,
  type LocalSwmSenderKeySendState,
  type LocalSwmSenderKeyReceiveState,
  type PendingSenderKeyEntry,
  type ACKSignerResolution,
  type SyncRequestEnvelope,
  type CclPublishedResultEntry,
  type CclPublishedEvaluationRecord,
  type PublishOpts,
  type PublishAsyncOpts,
  type PublishAsyncQuadEnvelope,
  type PublishAsyncContent,
  type PeerHealth,
  type PeerConnectionSnapshot,
  type PeerDiagnostics,
  type ChatSendResult,
  type ContextGraphSub,
  type ContextGraphSubscriptionRecord,
  type DurableContextGraphSubscriptionBinding,
  type ContextGraphSubscriptionStore,
  type ContextGraphMemberPrincipalType,
  type ContextGraphMemberStatus,
  type ContextGraphMembershipRecord,
  type ContextGraphMembershipStore,
  type DurableSyncDiagnostics,
  type SharedMemorySyncDiagnostics,
  type CatchupSyncDiagnostics,
  type DurableSyncResult,
  type SharedMemorySyncResult,
  type DKGAgentConfig,
  type ReplicationEvent,
} from './dkg-agent-types.js';
import {
  normalizePublishContextGraphId,
  isPublishAsyncQuadEnvelope,
  assertQuadArray,
  normalizeAgentDid,
  joinDelegationScope,
  normalizeSyncPhase,
  normalizeAdapterPublisherAddress,
  recoverCompactSigner,
  adapterOperationalPrivateKeyAddress,
  adapterHasOperationalPrivateKey,
  adapterGenericSignMessageMatchesAddress,
  adapterAdvertisesPublisherSigner,
  privateKeyAddress,
  inferAdapterPublisherAddress,
  defaultLargeLiteralStorage,
  createPublicSnapshotStore,
  applyDefaultLargeLiteralStorage,
  isLocalOxigraphConfig,
  sliceIntoCiphertextChunks,
} from './dkg-agent-helpers.js';
import {
  swmSenderStateKey,
  swmReceiverStateKey,
  serializeSwmSenderSendState,
  serializeSwmSenderReceiveState,
  serializePendingSenderKeyEntry,
  deserializeSwmSenderSendState,
  deserializeSwmSenderReceiveState,
  deserializePendingSenderKeyEntry,
} from './dkg-agent-swm-state.js';
import { DKGAgentBase } from './dkg-agent-base.js';
import { LocalContextGraphRegistrationStatusStore } from
  './local-context-graph-registration-status.js';
import type { DKGAgent } from './dkg-agent.js';
import type { ContextGraphFinalizedAbsenceDetailCode, ContextGraphUnregisteredEvidence } from './registered-context-graph-authority.js';
import {
  isCanonicalPositiveContextGraphId,
  localContextGraphIdMatchesCommittedNameHash,
} from './context-graph-binding-state.js';
import { contextGraphPolicyCacheKeyOf, localGraphSpeaksForSlot } from './context-graph-policy-cache-slot.js';
import {
  finalizedPublishPolicyIsFreshV1,
  readBoundFinalizedContextGraphAuthorityV1,
} from './context-graph-finalized-authority.js';
import {
  createContextGraphRegistrationReadPlan, validateRegistrationBatch,
  type ContextGraphRegistrationReadPlan,
} from './context-graph-registration-read-plan.js';
import {
  proveOnChainIdClaim,
  provenOnChainIdsFor,
  refutesOnChainBinding,
  type ProvenOnChainBinding,
} from './context-graph-claim-proof.js';

const CHAIN_ATTESTED_DECLARATION_SCAN_MAX = 512;
const CONTEXT_GRAPH_URI_PREFIX = 'did:dkg:context-graph:';

export type ContextGraphRegistrationBinding =
  | {
      kind: 'unregistered';
      /** Explicit VM non-applicability; never set by legacy lookup fallbacks. */
      unregisteredEvidence?: ContextGraphUnregisteredEvidence;
      /** Current participant-only authority for an approved private replica. */
      approvedPrivateReplicaAuthority?: ApprovedPrivateReplicaAuthority;
    }
  | {
      kind: 'registered';
      onChainId: bigint;
      provenance: 'authoritative' | 'ontology' | 'reverse-name-hash' | 'numeric-id' | 'name-hash';
      /** Same-request atomic evidence; never a persisted permission. */
      finalizedSnapshot?: ContextGraphAuthoritySnapshot;
    }
  | {
      kind: 'unavailable';
      reason:
        | 'local-chain-binding-unavailable'
        | 'local-existence-unavailable'
        | 'finalized-name-absence-unaccepted'
        | 'chain-name-binding-unavailable'
        | 'authority-circuit-open';
      detail?: string;
      /** Set where the failed lookup's own error says which dependency could not answer. */
      dependency?: ContextGraphReadAuthorityDependency;
      /** Set where a `finalized-name-absence-unaccepted` producer classifies its `detail`. */
      detailCode?: ContextGraphFinalizedAbsenceDetailCode;
    };

type BindingOptions = NonNullable<Parameters<DKGAgent['resolveContextGraphRegistrationBinding']>[1]>;
type RegistrationFallback = Exclude<ContextGraphRegistrationBinding, { kind: 'registered' }>;
type RegistrationDiscovery = ContextGraphRegistrationBinding | {
  kind: 'finalized-absence';
  fallback: RegistrationFallback;
};

/** Route once and keep the exact commitment across asynchronous discovery. */
export async function resolveRegistryBinding(
  agent: DKGAgent, chain: ChainAdapter, contextGraphId: string, options: BindingOptions,
  discover: (route: ContextGraphRegistrationRoute) => Promise<RegistrationDiscovery>,
): Promise<ContextGraphRegistrationBinding> {
  const route = selectContextGraphRegistrationRoute(agent, contextGraphId);
  if (!options.confirmCurrent) {
    const result = await discover(route);
    return result.kind === 'finalized-absence' ? result.fallback : result;
  }
  const unavailable = { kind: 'unavailable', reason: 'chain-name-binding-unavailable' } as const;
  try {
    const { expectedNameHash } = resolveFinalizedContextGraphNameBindingV1({
      resolveContextGraphNameHashBindingTarget: () => route.kind === 'local' ? route.target : null,
      contextGraphNameCommitment: id => agent.contextGraphNameCommitment(id),
      contextGraphWireId: hash => agent.contextGraphWireId(hash),
    }, contextGraphId, options.durableSubscriptionBinding);
    const discovery = await discover(route);
    if (discovery.kind === 'unavailable') return discovery;
    const binding = discovery.kind === 'finalized-absence' ? discovery.fallback : discovery;
    // Without a chain, a bare decimal is a local name. Possession and
    // explicit local policy are still checked by the strict read path.
    if (binding.kind === 'registered' && binding.provenance === 'numeric-id') {
      return chain instanceof NoChainAdapter ? { kind: 'unregistered' } : binding;
    }
    if (chain instanceof NoChainAdapter && binding.kind === 'unregistered') return binding;
    const key = expectedNameHash.toLowerCase();
    const budget = {
      signal: options.signal, label: 'current Context Graph registration',
      timeoutMs: options.registrationTimeoutMs ?? chainAuthorityReadBudgetsOf(agent).requestTimeoutMs,
    };
    if (binding.kind === 'registered' && (binding.provenance === 'authoritative' || binding.provenance === 'ontology')) {
      // A pinned slot may share a name with another slot. Check the current
      // identity at the pin itself without requiring a unique reverse match.
      const read = chain.getContextGraphNameHash;
      if (!read) return unavailable;
      const name = await runBoundedOperation(signal => read.call(chain, binding.onChainId, { signal }), budget);
      return name?.toLowerCase() === key ? binding : unavailable;
    }
    const lookup = chain.resolveContextGraphIdsByNameHashes;
    if (!lookup) return unavailable;
    const result = await runBoundedOperation(signal => lookup.call(chain, [key], { signal }), budget);
    const { registeredNames } = await validateRegistrationBatch([key], result, options.signal);
    const current = registeredNames.get(key);
    if (binding.kind === 'registered') return current === binding.onChainId ? binding : unavailable;
    return current === undefined ? binding : { kind: 'registered', onChainId: current, provenance: 'name-hash' };
  } catch (error) {
    options.signal?.throwIfAborted();
    return { ...unavailable, dependency: contextGraphReadAuthorityDependencyOf(error) };
  }
}

export type FinalizedContextGraphAuthorityTargetV1 =
  | Readonly<{
      kind: 'durable-binding';
      expectedNameHash: string;
      expectedOnChainId: bigint;
    }>
  | Readonly<{
      kind: 'resolved-snapshot';
      expectedNameHash: string;
      expectedOnChainId: bigint;
      finalizedSnapshot: ContextGraphAuthoritySnapshot;
    }>
  | Readonly<{
      kind: 'resolved-id';
      expectedNameHash: string;
      expectedOnChainId: bigint;
    }>;

export type FinalizedContextGraphAuthorityTargetsResolutionV1 = Readonly<
  | {
      kind: 'finalized-index';
      targets: ReadonlyMap<string, FinalizedContextGraphAuthorityTargetV1>;
    }
  | { kind: 'legacy-current' }
>;

function localContextGraphIdFromTerm(raw: unknown): string | undefined {
  const uri = typeof raw === 'string' ? raw.replace(/^<|>$/g, '') : '';
  return uri.startsWith(CONTEXT_GRAPH_URI_PREFIX) && uri.length > CONTEXT_GRAPH_URI_PREFIX.length
    ? uri.slice(CONTEXT_GRAPH_URI_PREFIX.length)
    : undefined;
}

type ContextGraphRegistrationRoute =
  | { kind: 'system' }
  | { kind: 'local'; target: NonNullable<ReturnType<DKGAgent['resolveContextGraphNameHashBindingTarget']>> }
  | { kind: 'numeric' }
  | { kind: 'name-hash' };

/** The shared route order for ordinary registration and prepared cold reads. */
function selectContextGraphRegistrationRoute(
  agent: {
    resolveContextGraphNameHashBindingTarget: OmitThisParameter<DKGAgent['resolveContextGraphNameHashBindingTarget']>;
  },
  contextGraphId: string,
): ContextGraphRegistrationRoute {
  if ((Object.values(SYSTEM_CONTEXT_GRAPHS) as string[]).includes(contextGraphId)) return { kind: 'system' };
  const target = agent.resolveContextGraphNameHashBindingTarget(contextGraphId);
  if (target !== null) return { kind: 'local', target };
  if (isCanonicalPositiveContextGraphId(contextGraphId)) return { kind: 'numeric' };
  return { kind: 'name-hash' };
}

export class ContextGraphRegistryMethods extends DKGAgentBase {
  /** Prepare bulk cold-registration reads without exposing hash routing to callers. */
  prepareContextGraphRegistrationReadPlan(this: DKGAgent,
    contextGraphIds: readonly string[],
    options: { signal: AbortSignal },
  ): Promise<ContextGraphRegistrationReadPlan | null> {
    const resolveByNameHashes = this.chain.resolveContextGraphIdsByNameHashes;
    return createContextGraphRegistrationReadPlan({
      nameHashForBatch: (contextGraphId) => (
        selectContextGraphRegistrationRoute(this, contextGraphId).kind === 'name-hash'
          ? this.contextGraphNameCommitment(contextGraphId)
          : undefined
      ),
      resolveByNameHashes: resolveByNameHashes === undefined
        ? undefined
        : (nameHashes, readOptions) => resolveByNameHashes.call(this.chain, nameHashes, readOptions),
    }, contextGraphIds, options.signal);
  }

  /**
   * Read the durable local registration marker without collapsing a missing
   * or malformed value into "unregistered". Callers that skip chain discovery
   * must require the explicit local-first marker.
   */
  async readLocalContextGraphRegistrationStatus(
    this: DKGAgent,
    contextGraphId: string,
    signal?: AbortSignal,
  ): Promise<'registered' | 'unregistered' | 'pending' | null> {
    return new LocalContextGraphRegistrationStatusStore({
      store: this.store,
      markProjectionDirty: (id) => this.contextGraphMetaProjection.markDirty(id),
    }).read(contextGraphId, signal);
  }

  /**
   * Canonical proof for the no-chain local-first path. Origin alone is not
   * enough: the graph must also lack a bound numeric slot and carry the exact
   * durable unregistered marker.
   */
  async isLocalFirstUnregisteredContextGraph(
    this: DKGAgent,
    contextGraphId: string,
    signal?: AbortSignal,
  ): Promise<boolean> {
    return this.localContextGraphProvenance.hasLocalCreate(contextGraphId)
      && this.subscribedContextGraphs.get(contextGraphId)?.onChainId === undefined
      && await this.readLocalContextGraphRegistrationStatus(contextGraphId, signal) === 'unregistered';
  }

  /**
   * Check whether a context graph has been registered on-chain.
   */
  async isContextGraphRegistered(this: DKGAgent, contextGraphId: string): Promise<boolean> {
    return await this.readLocalContextGraphRegistrationStatus(contextGraphId) === 'registered';
  }

  /**
   * OT-RFC-38 / LU-6 Phase B (Codex PR #610 round-2 #5) — cheap
   * preflight for the deferred-registration auto-register-then-
   * publish flow. Returns true iff this agent has at least one
   * locally-owned entity staged in shared memory for the given CG.
   *
   * Used by `memory.ts` to short-circuit BEFORE spending gas on
   * `registerContextGraph` when the publish would have failed anyway
   * (e.g. SWM empty because the agent never wrote, or the user
   * cleared SWM after staging). Pre-fix, the flow registered first
   * and then surfaced a 500 from the publish leg — wasting the
   * registration gas on a publish that couldn't succeed.
   *
   * Note: this only catches the "no local writes" case. Invalid
   * `selection.rootEntities` (referencing entities never staged)
   * still fails inside `publishFromSharedMemory` after register —
   * the cheap preflight here doesn't materialise the selection.
   */
  hasPendingSharedMemoryWrites(this: DKGAgent, contextGraphId: string): boolean {
    const owned = this.workspaceOwnedEntities.get(contextGraphId);
    return owned !== undefined && owned.size > 0;
  }

  /**
   * Resolve a numeric chain slot to one local Context Graph through the
   * canonical binding registry. Cold candidates come from durable numeric
   * bindings or authoritative Context Graph declarations; commitment identity
   * and live access policy reuse the shared binding/crypto authorities.
   */
  async resolveRandomSamplingLocalContextGraphId(
    this: DKGAgent,
    onChainContextGraphId: bigint,
    signal?: AbortSignal,
  ): Promise<string | undefined> {
    const direct = this.resolveLocalCgIdByOnChainId(onChainContextGraphId);
    const getNameHash = this.chain.getContextGraphNameHash;
    let committedNameHash: string | null | undefined;
    if (direct) {
      if (typeof getNameHash !== 'function') return direct;
      committedNameHash = await raceContextGraphBindingAgainstAbort(
        getNameHash.call(
          this.chain,
          onChainContextGraphId,
          signal ? { signal } : undefined,
        ),
        signal,
      );
      // An opt-out graph has no on-chain name commitment. Keep the existing
      // numeric subscription binding for that legacy case; a committed slot
      // must match the current name hash before it can direct proof repair.
      if (committedNameHash === null) return direct;
      if (committedNameHash && /^0x[0-9a-fA-F]{64}$/.test(committedNameHash)
        && localContextGraphIdMatchesCommittedNameHash(
          direct,
          committedNameHash,
          (candidate) => this.isWireIdKeyedSubscription(candidate),
        )) return direct;
    }

    const cacheKey = onChainContextGraphId.toString();
    const isSubscribed = (localCgId: string) =>
      this.subscribedContextGraphs.get(localCgId)?.subscribed === true;
    const cached = this.contextGraphBindingState.getChainAttestedResolution(
      cacheKey,
      isSubscribed,
    );
    if (cached.hit) return cached.localCgId;

    const rememberMiss = (): undefined => {
      this.contextGraphBindingState.rememberChainAttestedResolutionMiss(cacheKey);
      return undefined;
    };
    if (typeof getNameHash !== 'function') return rememberMiss();

    committedNameHash ??= await raceContextGraphBindingAgainstAbort(
      getNameHash.call(
        this.chain,
        onChainContextGraphId,
        signal ? { signal } : undefined,
      ),
      signal,
    );
    if (!committedNameHash || !/^0x[0-9a-fA-F]{64}$/.test(committedNameHash)) {
      return rememberMiss();
    }
    const matchesCommitment = (localCgId: string) =>
      localContextGraphIdMatchesCommittedNameHash(
        localCgId,
        committedNameHash,
        (candidate) => this.isWireIdKeyedSubscription(candidate),
      );

    const candidates = new Set<string>([
      ...this.subscribedContextGraphs.keys(),
      ...(this.config.syncContextGraphs ?? []),
    ]);
    const ontologyGraph = contextGraphDataGraphUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    const onChainIdPredicate = `${DKG_ONTOLOGY.DKG_CONTEXT_GRAPH}OnChainId`;
    try {
      const durableBindings = await raceContextGraphBindingAgainstAbort(this.store.query(`
        SELECT DISTINCT ?ctxGraph WHERE {
          GRAPH <${ontologyGraph}> {
            ?ctxGraph <${onChainIdPredicate}> ?onChainId .
            FILTER(STR(?onChainId) = ${sparqlString(cacheKey)})
          }
        }
        LIMIT 256
      `, {
        signal,
        source: 'agent.contextGraph.resolveChainAttestedBinding.durableIndex',
      }), signal);
      if (durableBindings.type === 'bindings') {
        for (const row of durableBindings.bindings) {
          const localCgId = localContextGraphIdFromTerm(row['ctxGraph']);
          if (localCgId) candidates.add(localCgId);
        }
      }
    } catch {
      if (signal?.aborted) throw contextGraphBindingAbortReason(signal);
      // Compatibility discovery below remains available when the durable
      // reverse index is absent or the older store cannot query it.
    }

    let matching = [...candidates].filter(matchesCommitment);
    if (matching.length === 0) {
      let declaredContextGraphIds: string[];
      try {
        declaredContextGraphIds = await raceContextGraphBindingAgainstAbort(
          this.contextGraphMetaProjection.listDeclaredContextGraphIds({
            signal,
            source: 'agent.contextGraph.resolveChainAttestedBinding.declarations',
          }),
          signal,
        );
      } catch {
        if (signal?.aborted) throw contextGraphBindingAbortReason(signal);
        return rememberMiss();
      }
      if (declaredContextGraphIds.length > CHAIN_ATTESTED_DECLARATION_SCAN_MAX) {
        return rememberMiss();
      }
      for (const localCgId of declaredContextGraphIds) candidates.add(localCgId);
      matching = [...candidates].filter(matchesCommitment);
    }
    if (matching.length !== 1) return rememberMiss();

    const localCgId = matching[0]!;
    const accessPolicy = await raceContextGraphBindingAgainstAbort(
      withRpcUsageSite(
        CG_AUTH_RPC_SITES.samplingBinding,
        () => this.readLiveOnChainAccessPolicy(
          cacheKey,
          createOperationContext('sync'),
          { signal },
        ),
      ),
      signal,
    );
    if (accessPolicy === null) return rememberMiss();
    if (accessPolicy === 1 && !isSubscribed(localCgId)) return rememberMiss();

    this.contextGraphBindingState.rememberChainAttestedResolution(
      cacheKey,
      localCgId,
      accessPolicy === 1,
    );
    return localCgId;
  }

  async getContextGraphOnChainId(
    this: DKGAgent,
    contextGraphId: string,
    options: {
      signal?: AbortSignal;
      source?: string;
      onRpcRead?: () => void;
    } = {},
  ): Promise<string | null> {
    const binding = await this.resolveContextGraphOnChainIdBinding(contextGraphId, options);
    return binding?.onChainId ?? null;
  }

  /**
   * Resolve Context Graph authority targets at one explicit finalized horizon.
   *
   * Indexed adapters prefer projecting every requested name commitment and
   * its complete authority snapshot together. A single target retains its
   * older atomic capability, while older batch adapters may still return IDs
   * for a caller-owned follow-up snapshot batch. Callers decide whether an
   * explicitly legacy adapter permits a current-state compatibility path.
   */
  async resolveFinalizedContextGraphAuthorityTargetsV1(
    this: DKGAgent,
    contextGraphIds: readonly string[],
    options: ContextGraphAuthorityReadOptions & Readonly<{
      onRpcRead?: () => void;
      /** Fresh durable identities used only by restart repair before install. */
      durableBindingHints?: ReadonlyMap<
        string,
        Readonly<DurableContextGraphSubscriptionBinding>
      >;
    }> = {},
  ): Promise<FinalizedContextGraphAuthorityTargetsResolutionV1> {
    const { onRpcRead, durableBindingHints, ...chainReadOptions } = options;
    const indexReader = this.chain.contextGraphAuthorityIndexRevisionReader;
    if (indexReader === undefined) return { kind: 'legacy-current' };

    // A canonical durable binding already owns the exact numeric authority
    // slot. Do not reverse-resolve its name commitment: historical duplicate
    // commitments make that lookup deliberately ambiguous even though the
    // locally persisted binding remains authoritative. The caller still owns
    // a finalized numeric snapshot batch and validates its id/name evidence.
    const plan = finalizedTargetPlan(
      this, this.contextGraphBindingState.authorityIndexOnChainIdFor.bind(this.contextGraphBindingState),
      contextGraphIds, durableBindingHints,
    );
    const { targets, reverseBindingTargets } = plan;
    if (reverseBindingTargets.length === 0) {
      return { kind: 'finalized-index', targets };
    }

    const resolveSnapshots = indexReader.resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes;
    if (resolveSnapshots !== undefined) {
      options.signal?.throwIfAborted();
      onRpcRead?.();
      // Registration classification gates private catalog admission and read
      // access. A background reconciliation must not sit behind the ordinary
      // background RPC reserve until the authority read's fail-closed deadline
      // expires; use the same bounded foreground authority lane as explicit
      // security reads, while retaining the caller's cancellation signal.
      const snapshotsByNameHash = await withRpcRequestContext(
        { requestClass: 'foreground', admissionPriority: 'authority', signal: options.signal },
        () => resolveSnapshots.call(
          indexReader,
          reverseBindingTargets.map(({ expectedNameHash }) => expectedNameHash),
          chainReadOptions,
        ),
      );
      // Custom readers may not honor cancellation or may return a superset.
      // Publish only exact logical targets after the caller's final fence.
      options.signal?.throwIfAborted();
      return projectFinalizedTargets(plan, snapshotsByNameHash);
    }

    if (reverseBindingTargets.length === 1) {
      const resolveSnapshot = indexReader
        .resolveFinalizedContextGraphAuthoritySnapshotByNameHash;
      if (resolveSnapshot !== undefined) {
        const [{ contextGraphId, expectedNameHash }] = reverseBindingTargets;
        onRpcRead?.();
        const finalizedSnapshot = await resolveSnapshot.call(
          indexReader,
          expectedNameHash,
          chainReadOptions,
        );
        if (finalizedSnapshot !== null) {
          targets.set(contextGraphId, Object.freeze({
            kind: 'resolved-snapshot' as const,
            expectedNameHash,
            expectedOnChainId: BigInt(finalizedSnapshot.contextGraphId),
            finalizedSnapshot,
          }));
        }
        return { kind: 'finalized-index', targets };
      }
    }

    const resolveMany = indexReader.resolveFinalizedContextGraphIdsByNameHashes;
    if (resolveMany !== undefined) {
      options.signal?.throwIfAborted();
      onRpcRead?.();
      const resolvedByNameHash = await resolveMany.call(
        indexReader,
        reverseBindingTargets.map(({ expectedNameHash }) => expectedNameHash),
        chainReadOptions,
      );
      // Custom readers may not honor cancellation or may return a superset.
      // Publish only exact logical targets after the caller's final fence.
      options.signal?.throwIfAborted();
      for (const { contextGraphId, expectedNameHash } of reverseBindingTargets) {
        const expectedOnChainId = resolvedByNameHash.get(expectedNameHash);
        if (expectedOnChainId !== undefined) {
          targets.set(contextGraphId, Object.freeze({
            kind: 'resolved-id' as const,
            expectedNameHash,
            expectedOnChainId,
          }));
        }
      }
      return { kind: 'finalized-index', targets };
    }

    const resolveOne = indexReader.resolveFinalizedContextGraphIdByNameHash;
    if (resolveOne === undefined) return { kind: 'legacy-current' };
    for (const { contextGraphId, expectedNameHash } of reverseBindingTargets) {
      onRpcRead?.();
      const expectedOnChainId = await resolveOne.call(
        indexReader,
        expectedNameHash,
        chainReadOptions,
      );
      if (expectedOnChainId !== null) {
        targets.set(contextGraphId, Object.freeze({
          kind: 'resolved-id' as const,
          expectedNameHash,
          expectedOnChainId,
        }));
      }
    }
    return { kind: 'finalized-index', targets };
  }

  /**
   * Single-target authority boundary used by RFC-64. Indexed absence remains
   * finalized absence; only adapters with no finalized capability use the
   * explicit legacy current-state resolver.
   */
  async resolveFinalizedContextGraphAuthorityTargetV1(
    this: DKGAgent,
    contextGraphId: string,
    options: ContextGraphAuthorityReadOptions & Readonly<{
      onRpcRead?: () => void;
    }> = {},
  ): Promise<FinalizedContextGraphAuthorityTargetV1 | null> {
    if (this.contextGraphRegistrationsInFlight?.has(contextGraphId)) {
      throw new Error(
        `Context Graph "${contextGraphId}" registration is in flight; finalized authority discovery is suspended`,
      );
    }
    // A durable local-first graph deliberately has no chain target. RFC-64
    // authenticates that lane from its local owner metadata instead.
    if (await this.isLocalFirstUnregisteredContextGraph(contextGraphId)) return null;

    const resolution = await this.resolveFinalizedContextGraphAuthorityTargetsV1(
      [contextGraphId],
      options,
    );
    if (resolution.kind === 'finalized-index') {
      return resolution.targets.get(contextGraphId) ?? null;
    }

    const explicitNameHash = this.subscribedContextGraphs.get(contextGraphId)?.onChainHash;
    const expectedNameHash = explicitNameHash
      ? this.contextGraphWireId(explicitNameHash)
      : this.contextGraphNameCommitment(contextGraphId);
    const resolved = await this.getContextGraphOnChainId(contextGraphId, options);
    return resolved === null
      ? null
      : Object.freeze({
          kind: 'resolved-id' as const,
          expectedNameHash,
          expectedOnChainId: BigInt(resolved),
        });
  }

  /**
   * Canonical registration-discovery boundary for policy consumers.
   *
   * A locally indexed graph must resolve through its current/durable binding
   * owner; failures remain unavailable and cannot fall through to cold lookup.
   * A graph with no local binding may be addressed by numeric id or discovered
   * from its immutable name commitment. Callers never infer registration from
   * a nullable id and therefore cannot confuse an authority outage with an
   * unregistered graph.
   */
  async resolveContextGraphRegistrationBinding(
    this: DKGAgent,
    contextGraphId: string,
    options: {
      signal?: AbortSignal;
      registrationTimeoutMs?: number;
      confirmCurrent?: true;
      /** Return atomic name/policy evidence to this scoped read only. */
      retainFinalizedSnapshot?: boolean;
      /**
       * Freshly loaded durable subscription row for this exact candidate.
       * This may establish only the immutable numeric binding; current policy
       * and roster are still read after this method returns.
       */
      durableSubscriptionBinding?: Readonly<DurableContextGraphSubscriptionBinding>;
      /** Read-authority-only proof that exact RFC-64 absence was accepted. */
      allowAcceptedRfc64FinalizedAbsence?: boolean;
      /** Read/sync-only proof from this receiver's durable private approval. */
      allowApprovedPrivateReplicaFinalizedAbsence?: boolean;
      /** Bounded read/sync callers may reuse a locally fenced absence proof. */
      freshness?: 'live' | 'bounded';
    } = {},
  ): Promise<ContextGraphRegistrationBinding> {
    return resolveRegistryBinding(this, this.chain, contextGraphId, options,
      route => ContextGraphRegistryMethods.prototype.discoverRegistration.call(this, contextGraphId, options, route));
  }

  private async discoverRegistration(this: DKGAgent, contextGraphId: string, options: BindingOptions,
    route: ContextGraphRegistrationRoute,
  ): Promise<RegistrationDiscovery> {
    if (route.kind === 'system') {
      return { kind: 'unregistered' };
    }

    if (this.contextGraphRegistrationsInFlight?.has(contextGraphId)) {
      return {
        kind: 'unavailable',
        reason: 'local-chain-binding-unavailable',
        detail: 'registration is in flight; chain binding discovery is suspended',
      };
    }

    // Rehydration deliberately resolves authority before installing the
    // subscription. Without this explicit same-row hint, the authoritative
    // on-chain id persisted by the prior process is invisible here and the
    // node unnecessarily starts cold name discovery. The durable row is a
    // trusted binding owner, exactly as it is after installation; validate it
    // through the canonical binding state. A graph-id mismatch fails closed.
    // A malformed or out-of-range id is not trusted, but may be repaired only
    // by the strict finalized name index below (never local-first inference,
    // numeric routing, ontology state, or the legacy scalar reverse resolver).
    // A valid shortcut establishes only name -> numeric id;
    // resolveRegisteredContextGraphAuthority() still owns the policy + roster
    // read before admission: fresh current state, or, for scoped query reads,
    // a finalized snapshot the reader served within its accepted age.
    const durableBinding = options.durableSubscriptionBinding;
    let strictFinalizedDurableBindingRepair = false;
    if (durableBinding !== undefined) {
      if (durableBinding.contextGraphId !== contextGraphId) {
        return {
          kind: 'unavailable',
          reason: 'local-chain-binding-unavailable',
          detail: 'durable subscription binding belongs to a different Context Graph',
        };
      }
      if (durableBinding.onChainId !== undefined) {
        const authoritativeOnChainId = this.contextGraphBindingState
          .authorityIndexOnChainIdFor(contextGraphId, {
            onChainId: durableBinding.onChainId,
          });
        if (authoritativeOnChainId === undefined) {
          strictFinalizedDurableBindingRepair = true;
        } else {
          return {
            kind: 'registered',
            onChainId: BigInt(authoritativeOnChainId),
            provenance: 'authoritative',
          };
        }
      }
    }

    // A graph created by this node is explicitly local-first until its own
    // registration transaction commits. Do not turn SWM signing/gossip into a
    // chain availability dependency during that phase. The provenance set is
    // populated only by the local create boundary (and its durable graph-level
    // origin journal), while the RDF status is the transactionally updated register
    // boundary; neither fact is inferred from remote discovery.
    if (
      !strictFinalizedDurableBindingRepair
      && this.localContextGraphProvenance.hasLocalCreate(contextGraphId)
    ) {
      try {
        if (await this.isLocalFirstUnregisteredContextGraph(contextGraphId, options.signal)) {
          return { kind: 'unregistered', unregisteredEvidence: 'local-create' };
        }
      } catch (err) {
        return {
          kind: 'unavailable',
          reason: 'local-existence-unavailable',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }

    const localTarget = route.kind === 'local' ? route.target : null;
    const hasBindingCandidate = !strictFinalizedDurableBindingRepair
      && localTarget !== null
      && this.contextGraphBindingState.hasBindingCandidate(
        localTarget.localId,
        localTarget.subscription,
      );
    // Reverse local binding candidates need hot, bounded revalidation and must
    // fail promptly. A valid authoritative binding takes the zero-RPC fast path
    // below. A graph with no candidate (including an invalid durable value)
    // needs the bounded cold name-hash index path; under the process RPC
    // governor that work can legitimately outlive the policy-read deadline
    // without being unhealthy.
    const registrationResolutionTimeoutMs = options.registrationTimeoutMs
      ?? (hasBindingCandidate
        ? chainAuthorityReadBudgetsOf(this).requestTimeoutMs
        : CONTEXT_GRAPH_NAME_HASH_RESOLUTION_TIMEOUT_MS);

    /**
     * Bind an unregistered result to the current durable private-join proof.
     *
     * Finalized-index adapters use this proof after exact finalized absence.
     * Legacy adapters use it only after their compatibility lookup has already
     * returned unregistered. In both cases, retaining the source-qualified
     * peer gate on the typed result is what keeps SWM consumers from either
     * widening through merged metadata or rejecting a valid approved join.
     */
    type ChangedBinding = { kind: 'binding-changed'; failure: Extract<RegistrationFallback, { kind: 'unavailable' }> };
    const resolveApprovedPrivateReplicaUnregisteredBinding = async (
      source: 'legacy-current' | 'finalized-absence',
    ):
      Promise<RegistrationFallback | ChangedBinding | null> => {
      if (options.allowApprovedPrivateReplicaFinalizedAbsence !== true) return null;
      const approved = this.localApprovedAgentByCG?.get(contextGraphId);
      if (approved === undefined) return null;
      let proof: ApprovedPrivateReplicaProofOutcome;
      try {
        proof = await resolveApprovedPrivateReplicaAuthorityWithinRuns(this, contextGraphId, approved, {
          approvalStillHolds: () => this.localApprovedAgentByCG.get(contextGraphId)?.toLowerCase()
            === approved.toLowerCase(),
          readMetadataRevision: () => this.contextGraphMetaProjection
            .readContextGraphAuthorityFactsRevision(contextGraphId),
        }, {
          timeoutMs: chainAuthorityReadBudgetsOf(this).requestTimeoutMs,
          signal: options.signal,
          onRerun: (cause, run) => this.log.info(
            createOperationContext('system'),
            `Approved member proof for "${contextGraphId}" runs again (${cause}, run ${run})`,
          ),
        });
      } catch (err) {
        return {
          kind: 'unavailable',
          reason: 'finalized-name-absence-unaccepted',
          detail: err instanceof Error ? err.message : String(err),
          dependency: contextGraphReadAuthorityDependencyOf(err),
          detailCode: isBoundedOperationTimeoutError(err) ? 'replica-proof-timeout' : 'replica-proof-error',
        };
      }
      if (proof.kind !== 'proved') {
        // Approval removal while the proof was in flight restores ordinary
        // legacy behaviour. A still-present marker with no matching proof is
        // an authority failure and must not fall through to merged metadata.
        return this.localApprovedAgentByCG.has(contextGraphId)
          ? {
              kind: 'unavailable',
              reason: 'finalized-name-absence-unaccepted',
              detail: 'local private join approval has no current source-qualified replica proof',
              detailCode: proof.kind === 'absent' ? 'replica-proof-absent' : 'replica-metadata-moved',
            }
          : null;
      }
      const privateResolution = proof.resolution;

      options.signal?.throwIfAborted();
      // Registration can start while either store-backed proof is in flight.
      // Never publish unregistered authority or the legacy registered-metadata
      // compatibility result across that boundary.
      const bindingId = localTarget?.localId ?? contextGraphId;
      if (
        this.contextGraphRegistrationsInFlight?.has(contextGraphId)
        || this.contextGraphBindingState.hasBindingCandidate(
          bindingId,
          this.subscribedContextGraphs.get(bindingId),
        )
      ) {
        return {
          kind: 'binding-changed',
          failure: {
            kind: 'unavailable', reason: 'finalized-name-absence-unaccepted',
            detail: 'Context Graph binding changed during private replica registration discovery',
            detailCode: 'replica-binding-changed',
          },
        };
      }
      if (privateResolution.kind === 'confirmed-registered-meta') {
        return source === 'legacy-current'
          ? {
              kind: 'unregistered',
              approvedPrivateReplicaAuthority: privateResolution.authority,
            }
          : {
              kind: 'unavailable',
              reason: 'finalized-name-absence-unaccepted',
              detail: 'exact private metadata claims a registered Context Graph; finalized absence cannot authorize it as an unregistered replica',
              detailCode: 'replica-registered-metadata',
            };
      }
      const privateAuthority: ApprovedPrivateReplicaAuthority = privateResolution.authority;
      return {
        kind: 'unregistered',
        // The legacy adapter lane permits participant reads, but cannot prove
        // chain absence. Only the finalized lane may exempt VM catch-up.
        ...(source === 'legacy-current' ? {} : {
          unregisteredEvidence: 'approved-private-replica-finalized-absence' as const,
        }),
        approvedPrivateReplicaAuthority: privateAuthority,
      };
    };

    const resolveLegacyUnregisteredBinding = async ():
      Promise<ContextGraphRegistrationBinding> => {
      // An accepted owner policy remains stronger than participant-only
      // authority. Its caller rechecks policy activation after this await.
      if (options.allowAcceptedRfc64FinalizedAbsence === true) {
        return { kind: 'unregistered' };
      }
      const replica = await resolveApprovedPrivateReplicaUnregisteredBinding('legacy-current');
      return replica?.kind === 'binding-changed' ? replica.failure : replica ?? { kind: 'unregistered' };
    };

    // A durable numeric binding is already authoritative and must stay on the
    // zero-RPC fast path. Invalid durable values may be repaired only by the
    // finalized name index below; they bypass every local/ontology/legacy
    // fallback and remain unavailable when that strict index cannot prove one
    // active numeric binding.
    if (!strictFinalizedDurableBindingRepair && localTarget !== null) {
      const currentBinding = this.contextGraphBindingState.currentBindingFor(
        localTarget.localId,
        localTarget.subscription,
      );
      if (currentBinding?.bindingKind === 'authoritative') {
        return {
          kind: 'registered',
          onChainId: BigInt(currentBinding.onChainId),
          provenance: 'authoritative',
        };
      }
      if (
        localTarget.subscription.onChainId !== undefined
        || localTarget.nameHash === undefined
      ) {
        try {
          const binding = await runBoundedOperation(
            (signal) => this.resolveContextGraphOnChainIdBinding(contextGraphId, {
              signal,
              source: 'agent.contextGraph.registrationBinding',
            }),
            {
              label: `resolveContextGraphOnChainIdBinding(${contextGraphId})`,
              timeoutMs: registrationResolutionTimeoutMs,
              signal: options.signal,
            },
          );
          if (binding !== null) {
            return {
              kind: 'registered',
              onChainId: BigInt(binding.onChainId),
              provenance: binding.provenance,
            };
          }
          // A retained local row without an admitted binding is not proof
          // that a graph is unregistered. Continue to the finalized capability
          // discriminator below; only its explicit legacy-current result may
          // reach the compatibility lane.
        } catch (err) {
          return {
            kind: 'unavailable',
            reason: 'local-chain-binding-unavailable',
            detail: err instanceof Error ? err.message : String(err),
            dependency: contextGraphReadAuthorityDependencyOf(err),
          };
        }
      }
    }

    // A canonical decimal names a chain slot unless an exact local graph exists.
    if (
      !strictFinalizedDurableBindingRepair
      && isCanonicalPositiveContextGraphId(contextGraphId)
    ) {
      let localGraphExists: boolean;
      try {
        localGraphExists = await runBoundedOperation(
          (signal) => this.contextGraphExists(contextGraphId, { signal }),
          {
            label: `contextGraphExists(${contextGraphId})`,
            timeoutMs: chainAuthorityReadBudgetsOf(this).requestTimeoutMs,
            signal: options.signal,
          },
        );
      } catch (err) {
        return {
          kind: 'unavailable',
          reason: 'local-existence-unavailable',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
      if (!localGraphExists) {
        return {
          kind: 'registered',
          onChainId: BigInt(contextGraphId),
          provenance: 'numeric-id',
        };
      }
    }

    // Non-authoritative names require the finalized index. Only a scoped read
    // may consume its same-request policy evidence; other callers re-read policy.
    // Finalized absence needs independently accepted unregistered authority.
    // Every other absence/failure stays unavailable and cannot fall through.
    const indexReader = this.chain.contextGraphAuthorityIndexRevisionReader;
    if (indexReader !== undefined) {
      try {
        // The index resolution is a detached single flight per graph: this
        // caller's registration deadline bounds only its own wait. A cold
        // name walk that outlives the deadline keeps running under the cold
        // budget and is retained by the chain reader, so the retry that
        // follows the fail-closed answer is served from the projection.
        //
        // Registration discovery reads the same finalized authority index as
        // the catalog refresh pass and the VM reconcile lane, so it shares
        // the one circuit instead of staying the last ungoverned lane into
        // the pool: its exhaustion now trips the circuit for every other
        // reader, and a real provider read here proves recovery for them too.
        //
        // It takes the FOREGROUND lane, not the bulk serializer. This
        // boundary backs query, crypto and Context Graph operations, it
        // fails closed, and its budget here is the request-scoped authority
        // deadline whenever the graph has a local binding candidate — queued
        // behind a cold whole-contract scan it would spend that budget
        // waiting and deny a policy decision on a node whose pool is healthy.
        //
        // It is not one caller-driven read, though: unscoped-query admission
        // fans this boundary out once per candidate graph, up to
        // `SCALAR_REGISTRATION_PREPARATION_CONCURRENCY` (32) scalar
        // preparations at a time. The foreground lane's own permit is what
        // bounds that fan-out to a single probe against an exhausted pool;
        // the siblings are then refused at the re-evaluated admission gate.
        const repairHints = strictFinalizedDurableBindingRepair && durableBinding !== undefined
          ? {
              durableBindingHints: new Map([[contextGraphId, {
                contextGraphId,
                onChainId: durableBinding.onChainId,
                onChainHash: durableBinding.onChainHash,
              }]]),
            }
          : undefined;
        // Keep graph IDs, repair hints and freshness distinct even with delimiters.
        const flightKey = JSON.stringify([
          'registration-binding', contextGraphId, options.freshness ?? 'live',
          repairHints === undefined ? null : [durableBinding?.onChainId ?? null, durableBinding?.onChainHash ?? null],
        ]);
        // Eligible readers may use retained evidence during cooldown, but a
        // cache miss must defer; only normal circuit admission may reach RPC.
        const mayServeAcceptedUnregisteredProjection =
          options.allowAcceptedRfc64FinalizedAbsence === true
          || (
            options.allowApprovedPrivateReplicaFinalizedAbsence === true
            && this.localApprovedAgentByCG?.has(contextGraphId) === true
          );
        const resolveTargets = (flightSignal: AbortSignal) => this.rfc64AuthorityReadCoordinatorV1.runForeground(
            flightSignal,
            (readSignal, evidence) => this.resolveFinalizedContextGraphAuthorityTargetsV1(
              [contextGraphId],
              {
                ...evidence.agentResolverReadOptions(readSignal),
                ...(options.freshness === undefined
                  ? {}
                  : { freshness: options.freshness }),
                ...repairHints,
              },
            ),
            mayServeAcceptedUnregisteredProjection
              ? { retainedFallback: (signal) => peekFinalizedTargets(
                  finalizedTargetPlan(
                    this, this.contextGraphBindingState.authorityIndexOnChainIdFor.bind(this.contextGraphBindingState),
                    [contextGraphId], repairHints?.durableBindingHints,
                  ),
                  this.chain.contextGraphAuthorityIndexRevisionReader,
                  { signal, ...(options.freshness === undefined ? {} : { freshness: options.freshness }) },
                ) }
              : undefined,
          );
        const label = `resolveFinalizedContextGraphRegistrationBinding(${contextGraphId})`;
        // A strict caller owns its work. Propagate cancellation through
        // foreground admission rather than launching a detached cache warmup.
        const resolution = options.confirmCurrent
          ? await runBoundedOperation(resolveTargets, {
              label, timeoutMs: registrationResolutionTimeoutMs, signal: options.signal,
            })
          : await finalizedAuthorityColdResolutionOf(this).read(flightKey, resolveTargets, {
              label, requestTimeoutMs: registrationResolutionTimeoutMs, signal: options.signal,
            });
        const finalizedBinding = await (async (): Promise<RegistrationDiscovery | null> => {
          // An older reader object without any finalized name capability is
          // an explicitly legacy adapter and may use the compatibility path.
          if (resolution.kind === 'legacy-current') {
            if (strictFinalizedDurableBindingRepair) {
              throw new Error(
                'invalid durable binding requires the finalized Context Graph authority index',
              );
            }
            return null;
          }
          const target = resolution.targets.get(contextGraphId);
          if (target === undefined) {
            // An already accepted owner policy is stronger and may be public
            // or carry a wider signed private roster. Preserve that canonical
            // path instead of masking it with this receiver's local approval.
            if (
              !strictFinalizedDurableBindingRepair
              && options.allowAcceptedRfc64FinalizedAbsence === true
            ) {
              return {
                kind: 'finalized-absence',
                fallback: { kind: 'unregistered', unregisteredEvidence: 'accepted-rfc64-finalized-absence' },
              };
            }
            // A locally approved private replica may use exact finalized name
            // absence only while its current approval, metadata, membership,
            // and receiver delegation all still validate. This is participant
            // read/sync authority, not a generic accepted owner policy.
            if (
              !strictFinalizedDurableBindingRepair
              && !hasBindingCandidate
              && options.allowApprovedPrivateReplicaFinalizedAbsence === true
            ) {
              const privateBinding =
                await resolveApprovedPrivateReplicaUnregisteredBinding('finalized-absence');
              if (privateBinding !== null) {
                // A failed replica proof limits only unregistered fallback.
                // A binding race still invalidates this route completely.
                if (privateBinding.kind === 'binding-changed') return privateBinding.failure;
                return { kind: 'finalized-absence', fallback: privateBinding };
              }
            }
            return {
              kind: 'finalized-absence',
              fallback: {
                kind: 'unavailable', reason: 'finalized-name-absence-unaccepted',
                detail: 'finalized name absence has no accepted unregistered authority',
                detailCode: 'no-accepted-authority',
              },
            };
          }
          if (
            target.expectedOnChainId <= 0n
            || target.expectedOnChainId >= (1n << 256n)
          ) {
            throw new Error('finalized Context Graph id is outside uint256');
          }
          const mismatch = options.confirmCurrent && !options.retainFinalizedSnapshot
            ? finalizedContextGraphIdentityMismatchV1 : finalizedContextGraphSnapshotMismatchV1;
          if (
            target.kind === 'resolved-snapshot'
            && mismatch(target.finalizedSnapshot, {
              onChainId: target.expectedOnChainId,
              nameHash: target.expectedNameHash,
            }) !== undefined
          ) {
            throw new Error('finalized Context Graph authority snapshot does not match the requested active graph');
          }
          return {
            kind: 'registered',
            onChainId: target.expectedOnChainId,
            provenance: localTarget === null ? 'name-hash' : 'reverse-name-hash',
            ...(options.retainFinalizedSnapshot && target.kind === 'resolved-snapshot'
              ? { finalizedSnapshot: target.finalizedSnapshot } : {}),
          } as const;
        })();
        if (finalizedBinding !== null) return finalizedBinding;
      } catch (err) {
        return {
          kind: 'unavailable',
          // A cooldown is a deferral, not a failed chain read: nothing was
          // asked of the pool. Reporting it as a binding failure would have a
          // caller and its telemetry treat an unrelated graph's exhaustion as
          // this graph's chain problem.
          reason: isRfc64AuthorityRpcCircuitOpenErrorV1(err)
            ? 'authority-circuit-open'
            : 'chain-name-binding-unavailable',
          detail: err instanceof Error ? err.message : String(err),
        };
      }
    }

    if (strictFinalizedDurableBindingRepair) {
      return {
        kind: 'unavailable',
        reason: 'chain-name-binding-unavailable',
        detail: 'invalid durable binding could not be repaired by the finalized Context Graph authority index',
      };
    }

    // Compatibility-only path for adapters with no finalized name index.
    if (localTarget !== null) {
      try {
        const binding = await runBoundedOperation(
          (signal) => this.resolveContextGraphOnChainIdBinding(contextGraphId, {
            signal,
            source: 'agent.contextGraph.registrationBinding',
          }),
          {
            label: `resolveContextGraphOnChainIdBinding(${contextGraphId})`,
            timeoutMs: registrationResolutionTimeoutMs,
            signal: options.signal,
          },
        );
        if (binding === null) return resolveLegacyUnregisteredBinding();
        return {
          kind: 'registered',
          onChainId: BigInt(binding.onChainId),
          provenance: binding.provenance,
        };
      } catch (err) {
        return {
          kind: 'unavailable',
          reason: 'local-chain-binding-unavailable',
          detail: err instanceof Error ? err.message : String(err),
          dependency: contextGraphReadAuthorityDependencyOf(err),
        };
      }
    }

    const resolveByNameHash = this.chain.resolveContextGraphIdByNameHash;
    if (typeof resolveByNameHash !== 'function') return resolveLegacyUnregisteredBinding();
    try {
      const nameHash = this.contextGraphNameCommitment(contextGraphId);
      const onChainId = await runBoundedOperation(
        (signal) => resolveByNameHash.call(this.chain, nameHash, { signal }),
        {
          label: `resolveContextGraphIdByNameHash(${nameHash})`,
          timeoutMs: registrationResolutionTimeoutMs,
          signal: options.signal,
        },
      );
      return onChainId === null || onChainId <= 0n
        ? resolveLegacyUnregisteredBinding()
        : { kind: 'registered', onChainId, provenance: 'name-hash' };
    } catch (err) {
      return {
        kind: 'unavailable',
        reason: 'chain-name-binding-unavailable',
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  /** Compatibility projection; authority-sensitive code uses the typed result. */
  async resolveContextGraphNumericIdForPolicy(
    this: DKGAgent,
    contextGraphId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<bigint | null> {
    const binding = await this.resolveContextGraphRegistrationBinding(contextGraphId, options);
    return binding.kind === 'registered' ? binding.onChainId : null;
  }

  /** Resolve an id together with the provenance required by the binding owner. */
  async resolveContextGraphOnChainIdBinding(
    this: DKGAgent,
    contextGraphId: string,
    options: { signal?: AbortSignal; source?: string; onRpcRead?: () => void } = {},
  ): Promise<(
    | { onChainId: string; provenance: 'authoritative' | 'ontology' }
    | { onChainId: string; provenance: 'reverse-name-hash'; nameHash: string }
  ) | null> {
    const currentBinding = await this.resolveCurrentNameHashContextGraphBinding(
      contextGraphId,
      { signal: options.signal, onRpcRead: options.onRpcRead },
    );
    if (currentBinding !== undefined) return currentBinding;

    // The durable RDF binding: ontology for a public graph, the graph's own
    // `_meta` for a curated one (reported with the same provenance). Both are
    // claims (see context-graph-claim-proof.ts), and a subject can carry any
    // number of them, so ask only for the ones this chain proves: no other
    // claim can then push the proven one out of the answer. With none proven
    // the list is empty and matches nothing, but the store is still read, so
    // a failing store fails closed instead of reading as an unregistered graph.
    const result = await this.store.query(
      contextGraphOnChainIdBindingQuery(contextGraphId, {
        onChainIds: this.provenOnChainIdsFor(contextGraphId),
        includeConflicts: true,
      }),
      {
        signal: options.signal,
        source: options.source ?? 'agent.contextGraph.onChainId',
      },
    );
    if (result.type !== 'bindings') return null;
    let resolvedId: string | null = null;
    for (const binding of result.bindings) {
      const value = binding['id'];
      if (typeof value !== 'string') continue;
      const proven = this.provenOnChainContextGraphClaim(contextGraphId, value.replace(/^"|"$/g, ''));
      if (proven === null) continue;
      if (resolvedId !== null && resolvedId !== proven.onChainId) {
        throw new Error(`Context Graph "${contextGraphId}" has conflicting proven on-chain ids ${resolvedId} and ${proven.onChainId}`);
      }
      resolvedId = proven.onChainId;
    }
    return resolvedId === null ? null : { onChainId: resolvedId, provenance: 'ontology' };
  }

  /**
   * The on-chain ids this node's chain facts prove for `contextGraphId`
   * (`provenOnChainIdsFor` in context-graph-claim-proof.ts).
   */
  provenOnChainIdsFor(this: DKGAgent, contextGraphId: string): string[] {
    // Shared read paths also run on the partial agents unit fixtures build,
    // which have no facts map.
    const facts = this.onChainContextGraphFacts;
    if (facts === undefined || facts.size === 0) return [];
    return provenOnChainIdsFor(contextGraphId, facts, (localId) => this.isWireIdKeyedSubscription(localId));
  }

  /**
   * The binding an off-chain claim names, when this node's own chain proves
   * it; otherwise null (`proveOnChainIdClaim` in context-graph-claim-proof.ts,
   * against the name hash this node read for the claimed slot). No RPC is
   * spent: a slot this node has no facts for proves nothing.
   */
  provenOnChainContextGraphClaim(
    this: DKGAgent,
    contextGraphId: string,
    claimedOnChainId: string,
  ): ProvenOnChainBinding | null {
    return proveOnChainIdClaim(
      contextGraphId,
      claimedOnChainId,
      // `?.`: partial agents built by unit fixtures have no facts map.
      this.onChainContextGraphFacts?.get(claimedOnChainId)?.nameHash,
      (localId) => this.isWireIdKeyedSubscription(localId),
    );
  }

  /**
   * Clear every binding to `onChainId` that this chain refutes, now that the
   * slot's committed name hash is known (`refutesOnChainBinding` in
   * context-graph-claim-proof.ts decides, from the hash passed in). Returns
   * the ids it unbound.
   *
   * Store discovery used to bind every ontology claim unchecked, and a Core
   * auto-subscribes what it discovers and persists the binding, so upgraded
   * nodes restore other networks' graphs under this chain's ids. Such a
   * binding can only fail: RFC-64 rejects its evidence as an invalid
   * identity, a reverse lookup of the id can return it instead of the graph
   * the slot names, and every authority read of it fails closed as a stale
   * mapping.
   */
  clearRefutedOnChainContextGraphBindings(
    this: DKGAgent,
    onChainId: string,
    committedNameHash: string,
  ): string[] {
    const isWireIdKeyedRow = (localId: string) => this.isWireIdKeyedSubscription(localId);
    const refuted = [...this.subscribedContextGraphs]
      .filter(([localId, row]) => refutesOnChainBinding(localId, row, onChainId, committedNameHash, isWireIdKeyedRow))
      .map(([localId]) => localId);
    for (const localId of refuted) this.unbindSubscriptionOnChainId(localId);
    return refuted;
  }

  /**
   * Resolve whether the TARGET context graph on a StorageACK requires curated
   * payload handling. The source SWM graph is intentionally not part of this
   * decision: a private local staging graph cannot override the target CG's
   * immutable on-chain access policy.
   *
   * Resolution order is ACK-specific and intentional:
   *   1. An immutable chain-event cache hit is authoritative (public or curated).
   *   2. On cache miss, a local projection bound to this very slot may shortcut to curated.
   *   3. Otherwise, lazily read the numeric target id from chain and cache a
   *      valid public/curated enum for subsequent ACKs.
   *
   * Returns `null` when the policy is genuinely indeterminate. StorageACKHandler
   * treats that as fail-closed.
   */
  async resolveCgCurationForAck(
    this: DKGAgent,
    cgId: string,
    ctx: OperationContext = createOperationContext('resolve'),
  ): Promise<boolean | null> {
    const cached = this.onChainAccessPolicyCache.get(cgId);
    if (cached !== undefined) {
      return cached === 1;
    }

    try {
      if (localGraphSpeaksForSlot(this.subscribedContextGraphs.get(cgId), cgId) && await this.isPrivateContextGraph(cgId)) return true;
    } catch {
      // A failed local projection is not authoritative; continue to chain.
    }

    const getAccessPolicy = this.chain.getContextGraphAccessPolicy;
    if (typeof getAccessPolicy !== 'function') {
      return null;
    }

    let numericId: bigint;
    try {
      numericId = BigInt(cgId);
    } catch {
      return null;
    }
    if (numericId <= 0n) {
      return null;
    }

    try {
      const policy = await getAccessPolicy.call(this.chain, numericId);
      if (policy === 0 || policy === 1) {
        this.onChainAccessPolicyCache.set(cgId, policy);
        return policy === 1;
      }
      return null;
    } catch (err) {
      this.log.warn(
        ctx,
        `isCgCurated: chain.getContextGraphAccessPolicy(${cgId}) failed — treating as UNKNOWN (fail-closed at handler): ` +
        (err instanceof Error ? err.message : String(err)),
      );
      return null;
    }
  }

  /**
   * Issue #872 — best-effort read of the on-chain
   * `(accessPolicy, publishPolicy)` enum pair for a CG. Sources, in
   * order:
   *
   *   1. {@link onChainAccessPolicyCache} / {@link onChainPublishPolicyCache} —
   *      populated eagerly by the `ContextGraphCreated` chain-event
   *      handler. The keys are the on-chain numeric ids; if the caller
   *      passed a cleartext local id, we re-key via
   *      {@link subscribedContextGraphs} or {@link getContextGraphOnChainId}.
   *
   *   2. Local `_meta` / ontology triple store for `accessPolicy`
   *      only. The CG creator also persists `dkg:publishPolicy` in
   *      `_meta` at create time, but that triple is not updated by
   *      `updatePublishPolicy`, so it is never used as an
   *      authorization-positive publish-policy answer here.
   *
   *   3. Direct chain RPC (Codex round-3 fix): for registered CGs
   *      where the cache leaves `publishPolicy` undefined/stale, or
   *      where steps 1 and 2 still leave `accessPolicy` undefined,
   *      query the contract directly via
   *      `chain.getContextGraphAccessPolicy` /
   *      `chain.getContextGraphPublishPolicy`. The result populates
   *      the in-memory cache so subsequent calls don't re-query.
   *
   * Steps 2 and 3 are GATED on {@link isContextGraphRegistered}
   * (Codex round-2 fix): unregistered locally-created CGs reflect
   * create-time *intent* via local triples, not an on-chain
   * commitment, and the chain itself has no record. Treating local
   * source as authoritative pre-registration would bypass the
   * owner-guard on a CG the curator hasn't actually committed to.
   *
   * Returns `{}` (both fields `undefined`) when neither source has an
   * answer. Callers MUST treat `undefined` fields as unknown — fail
   * closed for policy-gated decisions rather than assuming a
   * permissive default. Failures in the chain RPC fallback (RPC
   * unavailable, contract not deployed, transient errors) are logged
   * and the field is left undefined.
   */
  async getContextGraphOnChainPolicy(this: DKGAgent, contextGraphId: string, options?: {
    /**
     * Cap the age (ms) of a cached `publishPolicy` entry this call will accept;
     * default `ON_CHAIN_PUBLISH_POLICY_CACHE_TTL_MS` (60s). `publishPolicy` is
     * mutable on-chain (`PublishPolicyUpdated`) and the agent has no event
     * watcher, so the cache can be stale-PERMISSIVE for up to its age after an
     * owner downgrades open→curated publish. Most callers (e.g. the
     * import-artifact owner guard) tolerate the full 60s. A SECURITY-POSITIVE
     * admission decision (host-mode self-signed plaintext ingest, see
     * `isConfirmedPublicForHostMode`) passes a SHORT window
     * (`HOST_MODE_PUBLISH_POLICY_MAX_CACHE_AGE_MS` = 5s): an open→curated
     * downgrade is then honored within seconds, AND — because the resolver
     * writes through to this same cache — the chain RPC is rate-capped to ~1
     * per window per CG instead of an `eth_call` on every admitted envelope
     * (Branimir review #1239 follow-on). An RPC failure/timeout still leaves
     * `publishPolicy` undefined → the caller fails closed. (`accessPolicy` is
     * immutable on-chain, so its cache read below is left un-TTL'd.) The same
     * bound caps the age of a publish bit taken from the finalized authority
     * index, which is never taken from a projection served as `stale-cache`.
     */
    publishPolicyMaxCacheAgeMs?: number;
    /**
     * Caller deadline for the chain lookups: the on-chain id resolution and
     * the finalized snapshot read. An aborted lookup leaves its field unknown.
     */
    signal?: AbortSignal;
  }): Promise<{
    accessPolicy?: number;
    publishPolicy?: number;
  }> {
    const signal = options?.signal;
    // With a finalized authority index, a named graph's id comes only from the
    // finalized registration binding. The current-state binding falls back to
    // a live registry range scan, which a member of a graph that was never
    // registered paid twice on every share: minutes on a public chain (#2827
    // follow-up). A legacy adapter and a numeric id keep that binding. Either
    // way the id is looked up at most once per call.
    let onChainIdLookup: Promise<string | null> | undefined;
    const resolveOnChainId = (): Promise<string | null> => {
      onChainIdLookup ??= (async () => {
        if (
          this.chain?.contextGraphAuthorityIndexRevisionReader === undefined
          || typeof this.resolveContextGraphRegistrationBinding !== 'function'
          || isCanonicalPositiveContextGraphId(contextGraphId)
        ) {
          return this.getContextGraphOnChainId(contextGraphId, { signal }).catch(() => null);
        }
        const binding = await this.resolveContextGraphRegistrationBinding(contextGraphId, { signal })
          .catch(() => null);
        return binding?.kind === 'registered' ? binding.onChainId.toString() : null;
      })();
      return onChainIdLookup;
    };
    // Keep the explicitly-created local-first state off the registry lookup
    // path. The registration guard below used to run only after the cache
    // re-key step had already called `getContextGraphOnChainId()` (twice on a
    // cache miss), so a perfectly valid WM -> SWM share still depended on two
    // name-hash RPC lookups even though its durable marker said unregistered.
    // Match `resolveContextGraphRegistrationBinding()`'s strict provenance
    // rule: only this node's local-create projection plus the explicit durable
    // `unregistered` value can short-circuit. Missing/malformed state and
    // remotely discovered graphs continue through authoritative resolution.
    if (this.localContextGraphProvenance.hasLocalCreate(contextGraphId)) {
      try {
        if (await this.isLocalFirstUnregisteredContextGraph(contextGraphId)) {
          return {};
        }
      } catch {
        // Preserve the existing fail-closed/best-effort path on a store read
        // failure; never infer unregistered from unavailable local state.
      }
    }

    // Keyed by slot id, which an all-digit name can equal: see contextGraphPolicyCacheKeyOf.
    const cacheKey = await contextGraphPolicyCacheKeyOf(contextGraphId, {
      subscriptionOf: (id) => this.subscribedContextGraphs.get(id),
      hasLocalBindingTarget: (id) => this.resolveContextGraphNameHashBindingTarget(id) !== null,
      localGraphExists: (id) => this.contextGraphExists(id, { signal }),
      resolveOnChainId,
    });
    let accessPolicy = cacheKey === undefined ? undefined : this.onChainAccessPolicyCache.get(cacheKey);
    // Codex review on #872 — `publishPolicy` is mutable on-chain
    // (`PublishPolicyUpdated`) but the cache is only seeded by
    // `ContextGraphCreated`. Treat entries older than
    // `ON_CHAIN_PUBLISH_POLICY_CACHE_TTL_MS` as stale so the chain-RPC
    // fallback below re-verifies before the caller relaxes the
    // import-artifact owner guard. The accessPolicy cache is left
    // untouched here: it's also used by SWM gossip authorization paths
    // (lines ~1779, ~8403, ~10073) where stale-permissive cannot
    // escalate privilege (gossip decrypt is gated by sender-key
    // issuance) and stale-restrictive only causes a transient deny.
    // A security-positive caller can shrink the accepted publish-bit age (e.g.
    // the host-mode admission gate passes ~5s) so an open→curated downgrade is
    // re-verified within seconds, while still rate-capping the chain RPC to ~1
    // per window per CG. Default is the general 60s TTL. The same bound applies
    // to a publish bit taken from the finalized authority index below.
    const publishPolicyMaxAgeMs = options?.publishPolicyMaxCacheAgeMs
      ?? ON_CHAIN_PUBLISH_POLICY_CACHE_TTL_MS;
    const isPublishPolicyCacheFresh = (key: string): boolean => {
      const fetchedAt = this.onChainPublishPolicyCacheUpdatedAt.get(key);
      if (fetchedAt === undefined) return false;
      return Date.now() - fetchedAt <= publishPolicyMaxAgeMs;
    };
    let publishPolicy = cacheKey !== undefined && isPublishPolicyCacheFresh(cacheKey)
      ? this.onChainPublishPolicyCache.get(cacheKey)
      : undefined;
    // Track the resolved numeric on-chain id so we can both look it
    // up in the cache (round-2) and use it as the chain-RPC fallback
    // key (round-3). Lazily resolved — creators may pass the
    // numeric id directly in which case no extra SPARQL is needed.
    let onChainId: string | undefined;

    if (accessPolicy === undefined || publishPolicy === undefined) {
      onChainId = this.subscribedContextGraphs.get(contextGraphId)?.onChainId
        ?? (await resolveOnChainId())
        ?? undefined;
      if (onChainId && onChainId !== contextGraphId) {
        if (accessPolicy === undefined) accessPolicy = this.onChainAccessPolicyCache.get(onChainId);
        if (publishPolicy === undefined && isPublishPolicyCacheFresh(onChainId)) {
          publishPolicy = this.onChainPublishPolicyCache.get(onChainId);
        }
      }
    }

    // Codex review (round 2, finding B): the local access-policy
    // fallback below reads triples that `createContextGraph` writes
    // synchronously — BEFORE
    // `registerContextGraph` confirms the CG on-chain. For a CG
    // that's still in the local-only `unregistered` state, those
    // triples reflect the creator's *intent*, not an on-chain
    // commitment. Treating them as authoritative would let the read
    // relaxation kick in for a CG the curator hasn't actually
    // committed to making public, bypassing the owner guard.
    //
    // Codex review (round 6, line 15487 — 2026-06-01): the prior gate
    // only consulted `dkg:registrationStatus = "registered"`, which
    // `registerContextGraph` writes ON THE CREATOR'S NODE only. Non-
    // creator peers bootstrap CG metadata via `ensureContextGraphLocally`
    // with status="unregistered" and never flip it. After a daemon
    // restart the chain-event cache loses its in-memory entries, the
    // status check still returns false, this gate fails closed, and
    // cross-agent reads on legitimately public+open CGs regress to
    // 403 for non-creators.
    //
    // Accept any of these as proof of an on-chain commitment:
    //   - `dkg:registrationStatus = "registered"` (creator path), OR
    //   - a non-zero numeric `onChainId` already resolved from
    //     subscribed state or local meta (replicator path — the
    //     on-chain id is only ever known if the chain assigned it).
    //
    // An unregistered locally-created CG has neither, so the gate
    // still fails closed for it.
    if (accessPolicy === undefined || publishPolicy === undefined) {
      const registeredViaStatus = await this.isContextGraphRegistered(contextGraphId).catch(() => false);
      let registeredViaOnChainId = false;
      if (!registeredViaStatus) {
        if (onChainId === undefined) {
          onChainId = this.subscribedContextGraphs.get(contextGraphId)?.onChainId
            ?? (await resolveOnChainId())
            ?? undefined;
        }
        if (onChainId) {
          try {
            registeredViaOnChainId = BigInt(onChainId) > 0n;
          } catch {
            registeredViaOnChainId = false;
          }
        }
      }
      if (!registeredViaStatus && !registeredViaOnChainId) {
        return {
          ...(accessPolicy === 0 || accessPolicy === 1 ? { accessPolicy } : {}),
          ...(publishPolicy === 0 || publishPolicy === 1 ? { publishPolicy } : {}),
        };
      }
    }

    if (accessPolicy === undefined) {
      const stored = await this.readLocalAccessPolicyEnum(contextGraphId).catch(() => undefined);
      if (stored !== undefined) accessPolicy = stored;
    }

    // Codex review (round 3): non-creator peers never receive the
    // `dkg:publishPolicy` triple — it's only written to local
    // `_meta` on the creator's node. They observe the chain event
    // at subscribe time which populates the in-memory caches above,
    // but those caches are lost on daemon restart. Without a
    // durable replicated source, `publishPolicy` permanently
    // disappears for non-creator peers once the chain poller's
    // replay window rolls past the create block — which makes
    // `isPublicOpenContextGraph()` return false and cross-agent
    // `/import-artifact/*` reads regress to 403 on legitimately
    // public + open CGs.
    //
    // Fall back to a direct chain RPC for the missing fields. The
    // fallback is gated on `registered === true` above so an
    // unregistered local-only CG cannot poison the answer; the
    // chain itself is the authoritative source. Failures (RPC
    // unavailable, contract not deployed, transient errors) leave
    // the field undefined and the daemon route falls back to the
    // strict guard — fail-closed.
    if (
      (accessPolicy === undefined || publishPolicy === undefined)
      && this.chain
    ) {
      if (onChainId === undefined) {
        onChainId = this.subscribedContextGraphs.get(contextGraphId)?.onChainId
          ?? (await resolveOnChainId())
          ?? undefined;
      }
      let numericId: bigint | undefined;
      if (onChainId) {
        try {
          const parsed = BigInt(onChainId);
          if (parsed > 0n) numericId = parsed;
        } catch {
          numericId = undefined;
        }
      }
      if (numericId !== undefined) {
        const rpcCtx = createOperationContext('resolve');
        // Finalized authority index FIRST. The snapshot carries both policy
        // bits, is name-hash bound to this graph, and is answered from the
        // reader's retained projection without RPC in the steady state, so a
        // slow public endpoint no longer turns every share/host decision
        // into a fail-closed timeout. Only a graph the finalized index has
        // no snapshot for (or an adapter without the capability) continues
        // to the current-state RPC reads below for both bits; an inactive or
        // mis-bound snapshot and a timed-out finalized read stay UNKNOWN
        // (fail-closed) rather than paying a second deadline on the same
        // endpoints. A valid snapshot always settles the immutable access
        // bit, but its MUTABLE publish bit only when the projection was
        // served fresh; otherwise that one bit takes the bounded
        // current-state read.
        // A partial test host bound to this prototype may lack the resolver
        // mixin; treat it exactly like an adapter without the index reader.
        const readFinalizedSnapshot = this.chain.contextGraphAuthorityIndexRevisionReader
          ?.readContextGraphAuthorityIndexSnapshots !== undefined
          && typeof this.readFinalizedContextGraphAuthoritySnapshotV1 === 'function'
          ? (id: bigint, readOptions: { label: string }) => (
              this.readFinalizedContextGraphAuthoritySnapshotV1(id, { ...readOptions, signal })
            )
          : undefined;
        const finalizedPolicy = await readBoundFinalizedContextGraphAuthorityV1(
          {
            readSnapshot: readFinalizedSnapshot,
            isWireIdKeyedSubscription: (localId) => this.isWireIdKeyedSubscription(localId),
            warn: (warnCtx, message) => this.log.warn(warnCtx, message),
          },
          {
            reader: 'getContextGraphOnChainPolicy',
            contextGraphId,
            onChainId: onChainId!,
            numericId,
            // An id spelled as its slot addressed the slot itself: nothing local to bind.
            namedBy: onChainId !== contextGraphId.trim() ? 'name' : 'slot',
          },
          rpcCtx,
        );
        if (finalizedPolicy.kind === 'policies') {
          // Immutable on chain: the snapshot settles it at any provenance.
          if (accessPolicy === undefined) {
            accessPolicy = finalizedPolicy.accessPolicy;
            this.onChainAccessPolicyCache.set(onChainId!, accessPolicy);
          }
          // Mutable on chain: a projection the reader could not refresh
          // (`stale-cache`) can be minutes old, and would keep an open→curated
          // downgrade invisible to the host-mode gate for that whole window.
          // Consume the bit only from a fresh projection no older than this
          // caller accepts, and date the cache entry by when its data was
          // observed so the local cache cannot extend that age. A bit that
          // is not consumed is not cached either.
          if (
            publishPolicy === undefined
            && finalizedPublishPolicyIsFreshV1(finalizedPolicy.served, publishPolicyMaxAgeMs)
          ) {
            publishPolicy = finalizedPolicy.publishPolicy;
            this.onChainPublishPolicyCache.set(onChainId!, publishPolicy);
            this.onChainPublishPolicyCacheUpdatedAt.set(
              onChainId!,
              Date.now() - finalizedPolicy.served.ageMs,
            );
          }
        }
        // `absent` and `unsupported` carry no finalized evidence, so both
        // current-state reads stay available. A `policies` answer settled the
        // access bit above; a publish bit it could not answer fresh may still
        // take the bounded current-state read. Every other outcome keeps both
        // bits UNKNOWN.
        const noFinalizedEvidence = finalizedPolicy.kind === 'absent'
          || finalizedPolicy.kind === 'unsupported';
        const accessFallbackAllowed = noFinalizedEvidence;
        const publishFallbackAllowed = noFinalizedEvidence
          || finalizedPolicy.kind === 'policies';
        // Round-4 fix: bound each chain-RPC call so an unreachable
        // RPC stack (every endpoint returning 429 / hanging on
        // connect) cannot block the caller past the daemon-ready
        // budget. The fallback is an optimisation — failing fast
        // and returning undefined is correct (fail-closed via the
        // strict guard at the route layer). The default 2.5s is tight
        // enough to stay well under the 45s daemon-ready budget even when
        // both fallbacks fire back-to-back, while still allowing a
        // single slow eth_call hop to succeed under normal load; operators
        // on slow public endpoints raise it via `chain.authorityReadTimeoutMs`.
        const CHAIN_RPC_FALLBACK_TIMEOUT_MS = chainAuthorityReadBudgetsOf(this).requestTimeoutMs;
        const withTimeout = <T,>(p: Promise<T>, label: string): Promise<T | typeof TIMEOUT_SENTINEL> => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const timeout = new Promise<typeof TIMEOUT_SENTINEL>((resolve) => {
            timer = setTimeout(() => {
              this.log.warn(
                rpcCtx,
                `getContextGraphOnChainPolicy: chain.${label}(${onChainId}) timed out after ${CHAIN_RPC_FALLBACK_TIMEOUT_MS}ms — treating as UNKNOWN (fail-closed)`,
              );
              resolve(TIMEOUT_SENTINEL);
            }, CHAIN_RPC_FALLBACK_TIMEOUT_MS);
            // Allow node to exit even if the chain promise never
            // settles (test scenario: dead RPC + fake daemon).
            timer.unref?.();
          });
          return Promise.race([
            p.finally(() => { if (timer) clearTimeout(timer); }),
            timeout,
          ]);
        };
        if (publishFallbackAllowed && publishPolicy === undefined) {
          const getPublishPolicy = this.chain.getContextGraphPublishPolicy;
          if (typeof getPublishPolicy === 'function') {
            try {
              const result = await withTimeout(
                getPublishPolicy.call(this.chain, numericId),
                'getContextGraphPublishPolicy',
              );
              if (result !== TIMEOUT_SENTINEL) {
                const pp = result?.publishPolicy;
                if (pp === 0 || pp === 1) {
                  publishPolicy = pp;
                  this.onChainPublishPolicyCache.set(onChainId!, pp);
                  this.onChainPublishPolicyCacheUpdatedAt.set(onChainId!, Date.now());
                }
              }
            } catch (err) {
              this.log.warn(
                rpcCtx,
                `getContextGraphOnChainPolicy: chain.getContextGraphPublishPolicy(${onChainId}) failed — treating as UNKNOWN (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
        if (accessFallbackAllowed && accessPolicy === undefined) {
          const getAccessPolicy = this.chain.getContextGraphAccessPolicy;
          if (typeof getAccessPolicy === 'function') {
            try {
              const ap = await withTimeout(
                getAccessPolicy.call(this.chain, numericId),
                'getContextGraphAccessPolicy',
              );
              if (ap !== TIMEOUT_SENTINEL && (ap === 0 || ap === 1)) {
                accessPolicy = ap;
                this.onChainAccessPolicyCache.set(onChainId!, ap);
              }
            } catch (err) {
              this.log.warn(
                rpcCtx,
                `getContextGraphOnChainPolicy: chain.getContextGraphAccessPolicy(${onChainId}) failed — treating as UNKNOWN (fail-closed): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        }
      }
    }

    return {
      ...(accessPolicy === 0 || accessPolicy === 1 ? { accessPolicy } : {}),
      ...(publishPolicy === 0 || publishPolicy === 1 ? { publishPolicy } : {}),
    };
  }

  /**
   * A context graph's access policy and owner now, both from one finalized authority snapshot of the graph this id is
   * registered as: active, and bound to the name the chain committed. Never from the policy cache, whose keys mix slot
   * numbers with local names (a local graph named "42" would take slot 42's entry), nor from local metadata, which can
   * lag a transfer.
   * - `accessPolicy` (0 public, 1 private) never changes on chain: a projection served stale still says it.
   * - `owner`, lowercased, moves on chain: only a projection served fresh says it.
   * `undefined` when the index cannot tell (none, a graph not registered, inactive or bound to another name, an unread
   * projection): a caller deciding what this node may do with the graph fails closed.
   */
  async getContextGraphOnChainAccess(
    this: DKGAgent,
    contextGraphId: string,
    options: { signal?: AbortSignal; maxAgeMs?: number } = {},
  ): Promise<{ accessPolicy: 0 | 1; owner?: string } | undefined> {
    const { signal } = options;
    if (
      this.chain?.contextGraphAuthorityIndexRevisionReader?.readContextGraphAuthorityIndexSnapshots === undefined
      || typeof this.readFinalizedContextGraphAuthoritySnapshotV1 !== 'function'
    ) return undefined;
    // Through its registration, a number too: a local graph named "42" may be bound to another slot than 42.
    const binding = typeof this.resolveContextGraphRegistrationBinding === 'function'
      ? await this.resolveContextGraphRegistrationBinding(contextGraphId, { signal }).catch(() => null)
      : null;
    if (binding?.kind !== 'registered') return undefined;
    const onChainId = binding.onChainId.toString();
    const read = await readBoundFinalizedContextGraphAuthorityV1(
      {
        readSnapshot: (id, readOptions) => this.readFinalizedContextGraphAuthoritySnapshotV1(id, { ...readOptions, signal }),
        isWireIdKeyedSubscription: (localId) => this.isWireIdKeyedSubscription(localId),
        warn: (ctx, message) => this.log.warn(ctx, message),
      },
      {
        reader: 'getContextGraphOnChainAccess',
        contextGraphId,
        onChainId,
        numericId: BigInt(onChainId),
        // Only a bare slot reference goes unchecked: the id is the slot's own number, and its registration says the
        // caller passed the slot. A name bound to the slot of its own number is still a name.
        namedBy: binding.provenance === 'numeric-id' && onChainId === contextGraphId.trim() ? 'slot' : 'name',
      },
      createOperationContext('resolve'),
    );
    if (read.kind !== 'policies') return undefined;
    // Ownership moves on chain, as the publish bit does: it is taken only from a projection served fresh.
    const fresh = finalizedPublishPolicyIsFreshV1(read.served, options.maxAgeMs ?? ON_CHAIN_PUBLISH_POLICY_CACHE_TTL_MS);
    return { accessPolicy: read.accessPolicy, ...(fresh ? { owner: read.owner.toLowerCase() } : {}) };
  }

  /**
   * Issue #872 — read the persisted `dkg:accessPolicy` literal from
   * the ontology graph (open CGs) or `_meta` (curated CGs) and map it
   * back to the on-chain enum (`"public"` → `0`, `"private"` → `1`).
   * Returns `undefined` when no triple is present locally. Used by
   * {@link getContextGraphOnChainPolicy} as a fallback after the
   * chain-event cache miss.
   */
  async readLocalAccessPolicyEnum(this: DKGAgent, contextGraphId: string): Promise<number | undefined> {
    if ((Object.values(SYSTEM_CONTEXT_GRAPHS) as string[]).includes(contextGraphId)) {
      return undefined;
    }
    const stripped = (await this.getCgMeta(contextGraphId)).accessPolicy;
    if (stripped === 'public') return 0;
    if (stripped === 'private') return 1;
    return undefined;
  }

  /**
   * OT-RFC-38 / LU-6 Phase B — read create-time `publishPolicy` and
   * `publishAuthorityAccountId` persisted by `createContextGraph`.
   * Returns `{}` when neither is set, mirroring the existing
   * "register-time-only knobs are undefined" behaviour for legacy CGs
   * created before this PR landed.
   *
   * Consumed by the deferred-registration auto-register call in the
   * VM-publish daemon route (`memory.ts`) to preserve the user's
   * create-time choice instead of silently falling back to the
   * access-policy-derived default. Codex PR #610 fd5b31f1 follow-up.
   */
  async getStoredContextGraphRegistrationOptions(this: DKGAgent, contextGraphId: string): Promise<{
    publishPolicy?: number;
    publishAuthorityAccountId?: bigint;
  }> {
    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const contextGraphUri = `did:dkg:context-graph:${contextGraphId}`;
    const result = await this.store.query(
      `SELECT ?pp ?paa WHERE { GRAPH <${cgMetaGraph}> {
        OPTIONAL { <${contextGraphUri}> <${DKG_ONTOLOGY.DKG_PUBLISH_POLICY}> ?pp }
        OPTIONAL { <${contextGraphUri}> <${DKG_ONTOLOGY.DKG_PUBLISH_AUTHORITY_ACCOUNT_ID}> ?paa }
      } } LIMIT 1`,
      { source: 'agent.contextGraph.registrationOptions' },
    );
    if (result.type !== 'bindings' || result.bindings.length === 0) return {};
    const row = result.bindings[0] ?? {};
    const out: { publishPolicy?: number; publishAuthorityAccountId?: bigint } = {};
    const rawPp = row['pp'];
    if (typeof rawPp === 'string') {
      const stripped = rawPp.replace(/^"|"$/g, '');
      const n = Number(stripped);
      if (n === 0 || n === 1) out.publishPolicy = n;
    }
    const rawPaa = row['paa'];
    if (typeof rawPaa === 'string') {
      const stripped = rawPaa.replace(/^"|"$/g, '');
      try {
        const v = BigInt(stripped);
        if (v > 0n) out.publishAuthorityAccountId = v;
      } catch { /* not a valid bigint literal — skip */ }
    }
    return out;
  }

  /**
   * Get the peer allowlist for a context graph (if curated).
   * Returns null if no allowlist is set (open CG).
   */
  async getContextGraphAllowedPeers(
    this: DKGAgent,
    contextGraphId: string,
    options: { signal?: AbortSignal } = {},
  ): Promise<string[] | null> {
    const peers = (await this.getCgMeta(contextGraphId, { signal: options.signal })).allowedPeers;
    return peers.length > 0 ? peers : null;
  }

  // ── Sub-Graph Management ───────────────────────────────────────────────

  /**
   * Create a named sub-graph within a context graph.
   * Registers it in the CG's `_meta` graph and creates the named graph in storage.
   * Sub-graphs use convention-based URI partitioning — no on-chain enforcement in V10.0.
   *
   * V10.0 replication behavior:
   * - Registration triples are stored locally by the admin. Peers also auto-register
   *   sub-graphs on gossip publish, SWM write, and finalization replay paths:
   *   `gossip-publish-handler.ts`, `workspace-handler.ts`, and
   *   `finalization-handler.ts` call `ensureSubGraph()` and backfill the full
   *   `_meta` registration when it is missing. Shared-memory sync does the same
   *   when it stores a sub-graph's rows (`synced-sub-graph-registration.ts`).
   * - Because `subGraphName` is carried on the wire (in the workspace publish request
   *   and the N-Quads' named-graph field), replicated data is routed into the correct
   *   sub-graph named graph on receiving nodes — not into the root data graph.
   * - On-chain contracts are unaware of sub-graphs; enforcement remains convention-based.
   */
  async createSubGraph(this: DKGAgent, contextGraphId: string, subGraphName: string, opts?: {
    description?: string;
    authorizedWriters?: string[];
  }): Promise<{ uri: string }> {
    const { validateSubGraphName, contextGraphSubGraphUri: sgUri } = await import('@origintrail-official/dkg-core');
    const validation = validateSubGraphName(subGraphName);
    if (!validation.valid) throw new Error(`Invalid sub-graph name "${subGraphName}": ${validation.reason}`);

    const exists = await this.contextGraphExists(contextGraphId);
    if (!exists) throw new Error(`Context graph "${contextGraphId}" does not exist`);

    const gm = new GraphManager(this.store);
    const uri = sgUri(contextGraphId, subGraphName);

    // Idempotency: check if already registered before inserting
    const existing = await this.listSubGraphs(contextGraphId);
    if (existing.some(sg => sg.name === subGraphName)) {
      this.log.info(
        createOperationContext('system'),
        `Sub-graph "${subGraphName}" already exists in context graph "${contextGraphId}" → ${uri}`,
      );
      return { uri };
    }

    const { generateSubGraphRegistration } = await import('@origintrail-official/dkg-publisher');
    const registrationQuads = generateSubGraphRegistration({
      contextGraphId,
      subGraphName,
      createdBy: this.peerId,
      authorizedWriters: opts?.authorizedWriters,
      description: opts?.description,
      timestamp: new Date(),
    });

    await gm.ensureSubGraph(contextGraphId, subGraphName);
    await this.store.insert(registrationQuads);
    this.contextGraphMetaProjection.markDirty(contextGraphId);

    this.log.info(
      createOperationContext('system'),
      `Created sub-graph "${subGraphName}" in context graph "${contextGraphId}" → ${uri}`,
    );
    return { uri };
  }

  /**
   * List registered sub-graphs for a context graph.
   * Queries the CG's `_meta` graph for `dkg:SubGraph` registrations.
   */
  async listSubGraphs(this: DKGAgent, contextGraphId: string): Promise<Array<{
    uri: string;
    name: string;
    createdBy: string;
    createdAt?: string;
    description?: string;
  }>> {
    return (await this.getCgMeta(contextGraphId)).subGraphs;
  }

  /**
   * Whether a write may go into `subGraphName`: registered here, or found and
   * registered by asking the graph's owner and connected peers (#3293).
   */
  async resolveSubGraphRegistration(this: DKGAgent, contextGraphId: string, subGraphName: string): Promise<UnregisteredSubGraphResolution> {
    if (await hasSubGraphRegistration(this.store, contextGraphId, subGraphName)) return { registered: true };
    return resolveUnregisteredSubGraphFromPeers(this, contextGraphId, subGraphName);
  }

  /**
   * Remove a sub-graph registration from `_meta` and drop its named graphs.
   * Does NOT delete on-chain data — this is a local bookkeeping operation.
   */
  async removeSubGraph(this: DKGAgent, contextGraphId: string, subGraphName: string): Promise<void> {
    const { validateSubGraphName } = await import('@origintrail-official/dkg-core');
    const validation = validateSubGraphName(subGraphName);
    if (!validation.valid) throw new Error(`Invalid sub-graph name "${subGraphName}": ${validation.reason}`);

    const gm = new GraphManager(this.store);

    const { subGraphDeregistrationSparql } = await import('@origintrail-official/dkg-publisher');
    const metaGraph = `did:dkg:context-graph:${contextGraphId}/_meta`;
    try {
      const sparql = subGraphDeregistrationSparql(contextGraphId, subGraphName);
      const updated = await tryUpdateWithTouchedGraphs(
        this.store,
        sparql,
        [metaGraph],
        {
          source: 'agent.cg.removeSubGraph.registration',
          writtenGraphs: [metaGraph],
        },
      );
      if (!updated) {
        await this.store.query(sparql, {
          source: 'agent.cg.removeSubGraph.registrationFallback',
        });
      }
    } catch {
      // SPARQL DELETE WHERE may not be supported — delete quads manually
      const subGraphUri = `did:dkg:context-graph:${contextGraphId}/${subGraphName}`;
      await deleteByPatternWithoutCount(this.store, { graph: metaGraph, subject: subGraphUri });
    }

    const dataUri = gm.subGraphUri(contextGraphId, subGraphName);
    const metaUri = gm.subGraphMetaUri(contextGraphId, subGraphName);
    const privateUri = gm.subGraphPrivateUri(contextGraphId, subGraphName);
    const swmUri = gm.sharedMemoryUri(contextGraphId, subGraphName);
    const swmMetaUri = gm.sharedMemoryMetaUri(contextGraphId, subGraphName);
    for (const uri of [dataUri, metaUri, privateUri, swmUri, swmMetaUri]) {
      try { await this.store.dropGraph(uri); } catch { /* graph may not exist */ }
    }

    // Remove both historical assertions and current per-KA graphs in every memory layer.
    const sgBase = `did:dkg:context-graph:${contextGraphId}/${subGraphName}`;
    for (const suffix of ['assertion', ...[MemoryLayer.WorkingMemory, MemoryLayer.SharedWorkingMemory,
      MemoryLayer.VerifiableMemory].map(memoryLayerSlug)]) {
      const prefix = `${sgBase}/${suffix}/`;
      for (const graph of await listGraphsByPrefix(this.store, prefix)) {
        if (graph.startsWith(prefix)) await this.store.dropGraph(graph);
      }
    }

    // Clear SWM ownership cache for this sub-graph
    const ownershipKey = `${contextGraphId}\0${subGraphName}`;
    this.publisher.clearSubGraphOwnership(ownershipKey);
    this.contextGraphMetaProjection.markDirty(contextGraphId);

    this.log.info(
      createOperationContext('system'),
      `Removed sub-graph "${subGraphName}" from context graph "${contextGraphId}"`,
    );
  }

  /**
   * Idempotent "ensure" variant of createContextGraph for boot-time defaults.
   * If the context graph already exists locally, just ensures GossipSub subscription
   * and registry entry. If not, inserts definition triples. No on-chain registration
   * — use {@link registerContextGraph} for that.
   *
   * For curated CGs (detected by access policy in existing triples, or by the
   * caller passing `curated: true`), definition triples are written to the CG's
   * own `_meta` graph — never to ONTOLOGY — so they don't leak to the network.
   */
  async ensureContextGraphLocal(this: DKGAgent, opts: {
    id: string;
    name: string;
    description?: string;
    curated?: boolean;
  }): Promise<void> {
    const ctx = createOperationContext('system');

    // OT-RFC-56 §4.6: this writer inserts the CG registration record RAW into
    // the network-replicated ONTOLOGY graph, bypassing the guarded publish
    // routes — the exact producer hole behind the 2026-07-08 mainnet
    // "skyocean" 177KB-description poison. Enforce the protocol literal
    // limit BEFORE any write; caller-correctable (CG creation is interactive).
    assertRdfLiteralMutf8Safe(`"${opts.name}"`, {
      label: 'contextGraph.name', subject: opts.id, predicate: DKG_ONTOLOGY.SCHEMA_NAME,
    });
    if (opts.description) {
      assertRdfLiteralMutf8Safe(`"${opts.description}"`, {
        label: 'contextGraph.description', subject: opts.id, predicate: DKG_ONTOLOGY.SCHEMA_DESCRIPTION,
      });
    }

    const exists = await this.contextGraphExists(opts.id);
    if (exists) {
      // Bootstrap is a subscriber path: do NOT mint or backfill ownership
      // here. Creator/curator are stamped by `createContextGraph` (explicit
      // create) and `registerContextGraph` (explicit on-chain mint). When
      // every node backfilled itself on boot the `_meta` graph accumulated
      // one curator triple per node and `getContextGraphOwner`'s
      // `LIMIT 1` made ownership nondeterministic — any subscriber could
      // win the unordered query and look like the curator.
      this.subscribeToContextGraph(opts.id, { syncMode: 'always-on' });
      const existing = this.subscribedContextGraphs.get(opts.id);
      this.setContextGraphSubscription(opts.id, {
        ...existing,
        name: opts.name,
        subscribed: true,
        synced: true,
        metaSynced: true,
        syncMode: existing?.syncMode ?? 'always-on',
      });
      return;
    }

    const gm = new GraphManager(this.store);
    gm.assertNewContextGraphId(opts.id);
    const contextGraphUri = contextGraphDataGraphUri(opts.id);
    const cgMetaGraph = contextGraphMetaGraphUri(opts.id);
    const now = new Date().toISOString();

    // Curated CGs write definition triples to _meta so they stay invisible
    // to other nodes that sync ONTOLOGY. Open CGs go to ONTOLOGY for
    // network-wide discovery.
    const defGraph = contextGraphMetadataHomeGraph(opts.id, { curated: opts.curated === true });

    // No creator/curator triples here — bootstrap is a subscriber-style
    // path. Ownership is established only when a node explicitly calls
    // `createContextGraph` (UI flow) or `registerContextGraph` (on-chain
    // mint), which both stamp the calling node. Stamping every booting
    // node would let `getContextGraphOwner` ("LIMIT 1" over `dkg:curator`)
    // resolve to an arbitrary subscriber and create a registration race
    // where node B mints a second V10 CG before node A's `onChainId`
    // propagates.
    const quads: Quad[] = [
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.RDF_TYPE, object: DKG_ONTOLOGY.DKG_CONTEXT_GRAPH, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.SCHEMA_NAME, object: `"${opts.name}"`, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_CREATED_AT, object: `"${now}"`, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_GOSSIP_TOPIC, object: `"${contextGraphPublishTopic(opts.id)}"`, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_REPLICATION_POLICY, object: `"full"`, graph: defGraph },
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_ACCESS_POLICY, object: `"${opts.curated ? 'private' : 'public'}"`, graph: defGraph },
    ];

    // _meta triples: only registration status. `dkg:curator` is written
    // by `registerContextGraph` (or `createContextGraph` for the UI
    // create path) so exactly one node owns the graph locally.
    quads.push(
      { subject: contextGraphUri, predicate: DKG_ONTOLOGY.DKG_REGISTRATION_STATUS, object: `"unregistered"`, graph: cgMetaGraph },
    );

    if (opts.description) {
      quads.push({
        subject: contextGraphUri,
        predicate: DKG_ONTOLOGY.SCHEMA_DESCRIPTION,
        object: `"${opts.description}"`,
        graph: defGraph,
      });
    }

    await this.store.insert(quads);
    await gm.ensureNewContextGraph(opts.id);

    this.subscribeToContextGraph(opts.id, { syncMode: 'always-on' });
    this.setContextGraphSubscription(opts.id, {
      name: opts.name,
      subscribed: true,
      synced: true,
      metaSynced: true,
    });

    this.log.info(ctx, `Ensured context graph "${opts.id}" locally (${opts.curated ? 'curated' : 'open'})`);
  }

  async resolveEndorsementTrustTargets(this: DKGAgent,
    contextGraphId: string,
    targetUalOrRoot: string,
  ): Promise<string[]> {
    assertSafeIri(targetUalOrRoot);
    const dataGraph = assertSafeIri(contextGraphDataGraphUri(contextGraphId));
    const metaGraph = assertSafeIri(contextGraphMetaGraphUri(contextGraphId));
    const target = `<${targetUalOrRoot}>`;
    const namespaces = ['http://dkg.io/ontology/', 'https://dkg.network/ontology#'];
    const existsPatterns = [
      `GRAPH ?vmg { ${target} ?p ?o } FILTER(STRSTARTS(STR(?vmg), "${dataGraph}/_verifiable_memory/") || STR(?vmg) = "${dataGraph}") BIND(${target} AS ?hit)`,
      `GRAPH <${metaGraph}> { ${target} ?p ?o } BIND(${target} AS ?hit)`,
      ...namespaces.flatMap((ns) => [
        `GRAPH <${metaGraph}> { ?ka <${ns}rootEntity> ${target} } BIND(${target} AS ?hit)`,
        `GRAPH <${metaGraph}> { ?ka <${ns}partOf> ${target} } BIND(?ka AS ?hit)`,
      ]),
    ];

    const exists = await this.store.query(
      `SELECT ?hit WHERE { ${existsPatterns.map((p) => `{ ${p} }`).join(' UNION ')} } LIMIT 1`,
      { source: 'agent.endorsement.resolveTarget.exists' },
    );
    if (exists.type !== 'bindings' || exists.bindings.length === 0) {
      throw new Error(
        `Endorsement target ${targetUalOrRoot} was not found in context graph ${contextGraphId}`,
      );
    }

    // Read-both note (RFC ka-metadata-trim P3.1): the first pattern matches
    // the collapsed shape (`rootEntity` directly on the UAL target), the
    // second the legacy `<ual>/<n> partOf <ual>` token rows synced from older
    // nodes. Both were already queried here — no migration needed.
    const rootPatterns = namespaces.flatMap((ns) => [
      `GRAPH <${metaGraph}> { ${target} <${ns}rootEntity> ?root . }`,
      `GRAPH <${metaGraph}> { ?ka <${ns}partOf> ${target} ; <${ns}rootEntity> ?root . }`,
    ]);
    const roots = await this.store.query(
      `SELECT DISTINCT ?root WHERE { ${rootPatterns.map((p) => `{ ${p} }`).join(' UNION ')} }`,
      { source: 'agent.endorsement.resolveTarget.roots' },
    );
    const rootEntities = roots.type === 'bindings'
      ? (roots.bindings as Record<string, string>[]).map((row) => row.root).filter(Boolean)
      : [];
    return rootEntities.length > 0 ? rootEntities : [targetUalOrRoot];
  }

  async stampTrustLevel(this: DKGAgent,
    graph: string,
    subjects: Iterable<string>,
    level: TrustLevel,
  ): Promise<void> {
    const quads = buildTrustLevelQuads(subjects, level, graph) as Quad[];
    for (const quad of quads) {
      await deleteByPatternWithoutCount(this.store, {
        graph: quad.graph,
        subject: quad.subject,
        predicate: TRUST_LEVEL_PREDICATE,
      });
    }
    if (quads.length > 0) {
      await this.store.insert(quads);
    }
  }

  async getSubjectsForRoots(this: DKGAgent, graph: string, roots: Iterable<string>): Promise<string[]> {
    const safeGraph = assertSafeIri(graph);
    const rootEntities = [...new Set([...roots].filter(Boolean))];
    if (rootEntities.length === 0) return [];
    const filterClauses = rootEntities
      .map(e => `(STR(?s) = ${sparqlString(e)} || STRSTARTS(STR(?s), ${sparqlString(e + '/.well-known/genid/')}))`)
      .join(' || ');
    const result = await this.store.query(
      `SELECT DISTINCT ?s WHERE { GRAPH <${safeGraph}> { ?s ?p ?o . FILTER(${filterClauses}) } }`,
      { source: 'agent.endorsement.resolveRootSubjects' },
    );
    const subjects = new Set(rootEntities);
    if (result.type === 'bindings') {
      for (const row of result.bindings as Record<string, string>[]) {
        if (row.s) subjects.add(row.s);
      }
    }
    return [...subjects];
  }

  // ENDORSE

}

async function listGraphsByPrefix(store: TripleStore, prefix: string): Promise<string[]> {
  return store.listGraphsByPrefix
    ? store.listGraphsByPrefix(prefix)
    : (await store.listGraphs()).filter((graph) => graph.startsWith(prefix));
}
