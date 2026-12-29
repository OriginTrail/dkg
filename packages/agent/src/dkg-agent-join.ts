
import { assertContextGraphNameFree } from './context-graph-names.js';
import { verifiedDelegationKeyIds, verifyJoinEncryptionKeyBundle } from './internal/join-encryption-key-bundle.js';
import { answerJoinFromHeldApproval, readApprovedMemberMetadataPending } from './internal/context-graph-authority/approved-member-metadata-pending.js';
import { joinAdmissionActiveMembers, joinPolicyMemberCount } from './internal/context-graph-authority/join-admission-members.js';
import { applyJoinIngressLimit, decideJoinRequest } from './internal/deferred-join-requests.js';
import type { PeerSyncConnection } from './p2p/peer-connection.js';
// SPDX-License-Identifier: Apache-2.0

/**
 * Join-request subsystem extracted from dkg-agent.ts as a mixin holder:
 * delegation signing/verification, pending join-request persistence,
 * approve/reject/redeliver flows, private join notifications, and
 * cross-curator join-request forwarding. 1:1 move; methods take
 * `this: DKGAgent` so cross-calls resolve against the composed class.
 */

import { createHash } from 'node:crypto';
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
  MemoryLayer,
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
  OPEN_ENROLLMENT_MAX_MEMBERS,
  OPEN_ENROLLMENT_MAX_APPROVALS_PER_HOUR,
  isBoundedOpenEnrollmentPolicy,
} from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, createTripleStore, deleteByPatternWithoutCount, tryReplaceSubjectAtomically, tryUpdateWithTouchedGraphs, type TripleStore, type TripleStoreConfig, type Quad, type LargeLiteralStorageConfig } from '@origintrail-official/dkg-storage';
import { EVMChainAdapter, NoChainAdapter, enrichEvmError, buildKnowledgeAssetUal, CONTEXT_GRAPH_AUTHORITY_RPC_SITES as CG_AUTH_RPC_SITES, withRpcUsageSite, type EVMAdapterConfig, type ChainAdapter, type CreateContextGraphParams, type CreateOnChainContextGraphParams, type CreateOnChainContextGraphResult, type TxResult, type V10PublishingConvictionAccountInfo } from '@origintrail-official/dkg-chain';
import {
  DKGPublisher, PublishHandler, SharedMemoryHandler, UpdateHandler, ChainEventPoller, AccessHandler, AccessClient,
  PublishJournal, StaleWriteError,
  ACKCollector, StorageACKHandler,
  VerifyCollector, VerifyProposalHandler, buildVerificationMetadata,
  resolveWorkspaceAgentRecipients,
  resolveWorkspaceAgentRecipientKeys,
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
} from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { join } from 'node:path';
import {
  DKGQueryEngine, QueryHandler,
  emptyQueryResultForKind,
  validateReadOnlySparql,
  type QueryRequest, type QueryResponse, type QueryAccessConfig, type LookupType,
} from '@origintrail-official/dkg-query';
import { DKGAgentWallet, type AgentWallet } from './agent-wallet.js';

import { ProfileManager } from './profile-manager.js';
import { DiscoveryClient, type SkillSearchOptions, type DiscoveredAgent, type DiscoveredOffering } from './discovery.js';
import { MessageHandler, type SkillHandler, type SkillRequest, type SkillResponse, type ChatHandler, type ChatAclCheck } from './messaging.js';
import { ed25519ToX25519Private, ed25519ToX25519Public } from './encryption.js';
import { AGENT_REGISTRY_CONTEXT_GRAPH, canonicalAgentDidSubject, type AgentProfileConfig } from './profile.js';
import {
  computeDelegationDigest,
  computeWorkspaceEncryptionKeysAttestationDigest,
  signAgentDelegation,
  verifyAgentDelegation,
  type SignedAgentDelegation,
} from './auth/agent-delegation.js';
import { SyncVerifyWorker } from './sync-verify-worker.js';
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
  verifyWorkspaceEncryptionKeyBinding,
  type AgentKeyRecord,
  type KeystoreEntry,
  type WorkspaceEncryptionKeyEntry,
} from './agent-keystore.js';
import { GossipPublishHandler } from './gossip-publish-handler.js';
import { FinalizationHandler } from './finalization-handler.js';
import { reconcileContextGraph, RecentUalSet, type ChainReconcilerDeps, type OrdinalOutcome } from './chain-reconciler.js';
import { createCursorState, type CursorState } from './reconcile-cursor.js';
import { listQueuedJoinApprovals, noteJoinMessageDelivered, type JoinApprovalRetryEntry } from './pending-join-approvals.js';
import { multiaddr } from '@multiformats/multiaddr';
import {
  requesterHasDirectLoopbackConnection,
  selectCuratorJoinDialAddress,
} from './curator-dial-address.js';
import {
  isJoinRequestGeneration, requesterJoinRequestSummary, requesterJoinStateFromRow, requesterJoinStateKey, requesterJoinStateQuery,
  requesterJoinStateRows, requesterJoinStateSubjects, REQUESTER_JOIN_STATE_GRAPH, curatorBindingOfRequest,
  type RequesterJoinRequestState, type RequesterJoinRequestStatus, type RequesterJoinRequestSummary,
} from './requester-join-state-record.js';
import {
  automaticJoinRequest, automaticJoinRequestResult, manualJoinRequest, manualJoinRequestResult, mayDecideJoinRequest,
  requestAfterFailedSend, requestRejectedBy, type AutomaticJoinRequest, type AutomaticJoinRequestDropped, type AutomaticJoinRequestResult, type JoinRequestRule,
  type JoinRequestDelivery, type JoinRequestReplyOutcome, type RequesterJoinDecision,
} from './requester-join-policy.js';
import type { UserGraphRequest } from './dkg-agent-requester-join-intent.js';
import { joinRequestRefusal, type JoinRequestReply, type JoinRequestVerdict } from './join-request-reply.js';
export type { RequesterJoinRequestState, RequesterJoinRequestStatus } from './requester-join-state-record.js';
import {
  withCuratorJoinRequestStoreLock, withJoinApprovalLock, withJoinEncryptionKeyCacheLock,
  withRequesterJoinForwardLock, withRequesterJoinGraphLock, withRequesterJoinStateLock,
} from './requester-join-locks.js';
import { approvedJoinSubscription } from './context-graph-subscription-policy.js';
import { recoverCuratorConnectionBeforeQueueing } from './curator-peer-connection.js';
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
  CHAIN_POLICY_READ_TIMEOUT_MS,
  SWM_SENDER_KEY_PENDING_DRAIN_LOG_CTX,
} from './dkg-agent-constants.js';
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
  type ContextGraphSubscriptionStore,
  type ContextGraphMemberPrincipalType,
  type ContextGraphMemberStatus,
  type ContextGraphMembershipRecord,
  type ContextGraphMembershipStore,
  type ContextGraphJoinPolicyMode,
  type ContextGraphJoinPolicyRecord,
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
import type { DKGAgent } from './dkg-agent.js';
import type { PreparedContextGraphAgentInviteMutation } from './dkg-agent-context-graph.js';
import type { ContextGraphJoinAdmissionLockToken } from './context-graph-join-admission-lock.js';
import {
  ContextGraphJoinAdmission,
  contextGraphJoinRequestDigest,
  type ContextGraphJoinAdmissionHost,
  type IncomingJoinRequestDecision,
} from './context-graph-join-admission.js';
import { pruneTerminalJoinRequestRecords } from './join-request-retention.js';

const JOIN_REQUEST_INGRESS_WINDOW_MS = 60_000;
const JOIN_REQUEST_INGRESS_PER_PEER = 20;
const JOIN_REQUEST_INGRESS_PER_AGENT = 6;
const JOIN_REQUEST_INGRESS_PER_CONTEXT_GRAPH = 100;
const JOIN_REQUEST_INGRESS_MAX_QUEUE_DEPTH = 64;

export interface ContextGraphJoinPolicyStatus {
  contextGraphId: string;
  mode: ContextGraphJoinPolicyMode;
  source: 'default' | 'persisted';
  ownerDid: string;
  ownerAgentAddress: string;
  maxMembers?: number;
  maxApprovalsPerHour?: number;
  /** Absent while the member list cannot be read. */
  memberCount?: number;
  approvalsLastHour?: number;
  nodeApprovalsLastHour?: number;
  updatedAt?: number;
}

interface JoinPolicyTarget {
  ownerDid: string;
  ownerAgentAddress: string;
  memberCount?: number;
}

export type { IncomingJoinRequestDecision } from './context-graph-join-admission.js';

function joinAdmissionRepairKey(
  contextGraphId: string,
  delegation: SignedAgentDelegation,
): string {
  return `${contextGraphId}::${contextGraphJoinRequestDigest(delegation)}`;
}

const JOIN_REQUEST_GENERATION_PREDICATE = 'https://dkg.network/ontology#requestGeneration';
const JOIN_ENCRYPTION_KEY_CACHE_GRAPH = 'urn:dkg:local:join-encryption-key-cache';
const JOIN_ENCRYPTION_KEY_CACHE_ISSUED_AT =
  'urn:dkg:local:join-encryption-key-cache:issued-at-ms';
const JOIN_ENCRYPTION_KEY_CACHE_KEY_SET_DIGEST =
  'urn:dkg:local:join-encryption-key-cache:key-set-digest';
const JOIN_ENCRYPTION_KEY_CACHE_DIGEST_RE = /^0x[0-9a-f]{64}$/i;

/** Agents whose join requests one query reads. */
const REQUESTER_JOIN_STATE_READ_BATCH = 200;
const requesterJoinStateCache = new WeakMap<DKGAgent, Map<string, RequesterJoinRequestState>>();

interface StorePendingJoinRequestOptions {
  emitNotification?: boolean;
  beforePersist?: () => Promise<void>;
}

function sameStringSet(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left.size !== right.size) return false;
  for (const value of left) {
    if (!right.has(value)) return false;
  }
  return true;
}

function deriveJoinRequestGeneration(delegation: SignedAgentDelegation): string {
  return ethers.hexlify(computeDelegationDigest(delegation)).toLowerCase();
}

function curatorJoinDialAddress(agent: DKGAgent, requesterPeerId: string): string | undefined {
  return selectCuratorJoinDialAddress(agent.node.multiaddrs, agent.peerId, {
    preferLoopback: requesterHasDirectLoopbackConnection(
      agent.node.libp2p.getConnections(), requesterPeerId,
    ),
  });
}

function joinApprovalPayload(
  agent: DKGAgent,
  contextGraphId: string,
  agentAddress: string,
  requestGeneration: string,
  curatorBinding: Awaited<ReturnType<DKGAgent['readRfc64CurrentCuratorAuthorityBindingV1']>>,
): (targetPeerId: string) => string {
  return (targetPeerId) => {
    const curatorDialAddress = curatorJoinDialAddress(agent, targetPeerId);
    return JSON.stringify({
      type: 'join-approved',
      contextGraphId,
      agentAddress,
      requestGeneration,
      ...(curatorDialAddress === undefined ? {} : { curatorDialAddress }),
      ...(curatorBinding === null ? {} : {
        curatorAgentAddress: curatorBinding.agentAddress,
        curatorAuthorityEra: curatorBinding.authorityEra,
      }),
    });
  };
}

/** A request on record. */
interface RecordedJoinRequest {
  readonly kind: 'started';
  readonly requestGeneration: string;
  /** The state it replaced, for when it does not go out. */
  readonly previous: RequesterJoinRequestState | null;
}
/** One that has yet to be sent. */
interface StartedJoinRequest extends RecordedJoinRequest {
  readonly delegation: SignedAgentDelegation;
  /** Takes back that its agent is the one remembered for the graph (`rememberJoinIntent`). */
  readonly forgetIntent: (unlessApproved?: boolean) => Promise<void>;
  /** For a request by hand: that the user wants the graph with it. */
  readonly asking?: UserGraphRequest;
}

export class JoinRequestMethods extends DKGAgentBase {
  async flushJoinApprovalDurably(this: DKGAgent): Promise<void> {
    // Local/debounced stores expose flush; remote transactional adapters make
    // their awaited mutation durable directly and intentionally omit it.
    await this.store.flush?.();
  }

  hasRetryableContextGraphJoinAdmission(
    this: DKGAgent,
    contextGraphId: string,
    delegation: SignedAgentDelegation,
  ): boolean {
    return this.getRetryableContextGraphJoinAdmission(contextGraphId, delegation) !== null;
  }

  getRetryableContextGraphJoinAdmission(
    this: DKGAgent,
    contextGraphId: string,
    delegation: SignedAgentDelegation,
  ): { policyEpoch: number | undefined } | null {
    const key = joinAdmissionRepairKey(contextGraphId, delegation);
    const repair = this.contextGraphJoinAdmissionRepairDigests.get(key);
    if (!repair) return null;
    if (repair.expiresAt <= Date.now()) {
      this.contextGraphJoinAdmissionRepairDigests.delete(key);
      return null;
    }
    return { policyEpoch: repair.policyEpoch };
  }

  markRetryableContextGraphJoinAdmission(
    this: DKGAgent,
    contextGraphId: string,
    delegation: SignedAgentDelegation,
    policyEpoch?: number,
  ): void {
    const now = Date.now();
    if (this.contextGraphJoinAdmissionRepairDigests.size > 10_000) {
      for (const [key, repair] of this.contextGraphJoinAdmissionRepairDigests) {
        if (repair.expiresAt <= now) this.contextGraphJoinAdmissionRepairDigests.delete(key);
      }
    }
    const key = joinAdmissionRepairKey(contextGraphId, delegation);
    const existingPolicyEpoch = this.contextGraphJoinAdmissionRepairDigests.get(key)?.policyEpoch;
    const effectivePolicyEpoch = policyEpoch ?? existingPolicyEpoch;
    this.contextGraphJoinAdmissionRepairDigests.set(
      key,
      {
        expiresAt: now + JOIN_REQUEST_INGRESS_WINDOW_MS,
        ...(effectivePolicyEpoch === undefined
          ? {}
          : { policyEpoch: effectivePolicyEpoch }),
      },
    );
  }

  clearRetryableContextGraphJoinAdmission(
    this: DKGAgent,
    contextGraphId: string,
    delegation: SignedAgentDelegation,
  ): void {
    this.contextGraphJoinAdmissionRepairDigests.delete(
      joinAdmissionRepairKey(contextGraphId, delegation),
    );
  }

  /** Atomically check and charge one stage of the join-ingress rate limits. */
  chargeContextGraphJoinIngressBuckets(
    this: DKGAgent,
    entries: Array<{ kind: string; value: string; limit: number; label: string }>,
  ): void {
    const now = Date.now();
    const cutoff = now - JOIN_REQUEST_INGRESS_WINDOW_MS;
    if (
      now - this.contextGraphJoinIngressLastCleanupAt >= JOIN_REQUEST_INGRESS_WINDOW_MS
      || this.contextGraphJoinIngressBuckets.size > 10_000
    ) {
      for (const [key, timestamps] of this.contextGraphJoinIngressBuckets) {
        const active = timestamps.filter((timestamp) => timestamp > cutoff);
        if (active.length === 0) this.contextGraphJoinIngressBuckets.delete(key);
        else this.contextGraphJoinIngressBuckets.set(key, active);
      }
      this.contextGraphJoinIngressLastCleanupAt = now;
    }

    const boundedKey = (kind: string, value: string) =>
      `${kind}:${createHash('sha256').update(value).digest('hex')}`;
    const checks: Array<[string, number, string]> = entries.map((entry) => [
      boundedKey(entry.kind, entry.value),
      entry.limit,
      entry.label,
    ]);
    for (const [key, limit, label] of checks) {
      const active = (this.contextGraphJoinIngressBuckets.get(key) ?? [])
        .filter((timestamp) => timestamp > cutoff);
      if (active.length >= limit) {
        throw new Error(`Join-request ${label} rate limit exceeded; retry later.`);
      }
    }

    for (const [key] of checks) {
      const active = (this.contextGraphJoinIngressBuckets.get(key) ?? [])
        .filter((timestamp) => timestamp > cutoff);
      active.push(now);
      this.contextGraphJoinIngressBuckets.set(key, active);
    }
  }

  /**
   * Bound the transport-authenticated peer and queue depth before any
   * attacker-controlled CG lookup or signature work. Payload identities are
   * deliberately not charged until the delegation has been verified.
   */
  reserveContextGraphJoinIngress(
    this: DKGAgent,
    contextGraphId: string,
    carrierPeerId: string,
  ): () => void {
    return applyJoinIngressLimit(this, carrierPeerId, () => (
      this.reserveContextGraphJoinIngressSlot(contextGraphId, carrierPeerId)
    ));
  }

  private reserveContextGraphJoinIngressSlot(
    this: DKGAgent,
    contextGraphId: string,
    carrierPeerId: string,
  ): () => void {
    const depth = this.contextGraphJoinIngressDepth.get(contextGraphId) ?? 0;
    if (depth >= JOIN_REQUEST_INGRESS_MAX_QUEUE_DEPTH) {
      throw new Error(`Join-request queue for "${contextGraphId}" is busy; retry later.`);
    }
    this.chargeContextGraphJoinIngressBuckets([{
      kind: 'peer',
      value: carrierPeerId,
      limit: JOIN_REQUEST_INGRESS_PER_PEER,
      label: 'peer',
    }]);
    this.contextGraphJoinIngressDepth.set(contextGraphId, depth + 1);

    let released = false;
    return () => {
      if (released) return;
      released = true;
      const current = this.contextGraphJoinIngressDepth.get(contextGraphId) ?? 1;
      if (current <= 1) this.contextGraphJoinIngressDepth.delete(contextGraphId);
      else this.contextGraphJoinIngressDepth.set(contextGraphId, current - 1);
    };
  }

  /** Charge payload-derived limits only after the signature binds both fields. */
  chargeVerifiedContextGraphJoinIngress(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
  ): void {
    applyJoinIngressLimit(this, agentAddress, () => this.chargeContextGraphJoinIngressBuckets([
      {
        kind: 'cg',
        value: contextGraphId,
        limit: JOIN_REQUEST_INGRESS_PER_CONTEXT_GRAPH,
        label: 'context graph',
      },
      {
        kind: 'agent',
        value: agentAddress.toLowerCase(),
        limit: JOIN_REQUEST_INGRESS_PER_AGENT,
        label: 'agent',
      },
    ]));
  }

  /** Serialize policy changes and admission decisions for one CG. */
  async withContextGraphJoinAdmissionLock<T>(
    this: DKGAgent,
    contextGraphId: string,
    operation: (token: ContextGraphJoinAdmissionLockToken) => Promise<T>,
  ): Promise<T> {
    return this.contextGraphJoinAdmissionLockManager.withLock(contextGraphId, operation);
  }

  resolveLocalJoinPolicyOwnerAddress(this: DKGAgent, ownerDid: string): string | null {
    const ownerNorm = normalizeAgentDid(ownerDid);
    return [...this.localAgents.keys()].find(
      (address) => ownerNorm === normalizeAgentDid(`did:dkg:agent:${address}`),
    ) ?? null;
  }

  async assertJoinPolicyTarget(
    this: DKGAgent, contextGraphId: string, callerAgentAddress: string | undefined, requirePrivate: true,
  ): Promise<JoinPolicyTarget & { memberCount: number }>;
  async assertJoinPolicyTarget(
    this: DKGAgent, contextGraphId: string, callerAgentAddress: string | undefined, requirePrivate: boolean,
  ): Promise<JoinPolicyTarget>;
  async assertJoinPolicyTarget(
    this: DKGAgent, contextGraphId: string, callerAgentAddress: string | undefined, requirePrivate: boolean,
  ): Promise<JoinPolicyTarget> {
    if ((Object.values(SYSTEM_CONTEXT_GRAPHS) as string[]).includes(contextGraphId)) {
      throw new Error('Open enrollment cannot be configured for a system context graph.');
    }
    await this.assertContextGraphOwner(contextGraphId, callerAgentAddress, 'manage join policy');
    const ownerDid = await this.getContextGraphOwner(contextGraphId);
    if (!ownerDid) {
      throw new Error(`Context graph "${contextGraphId}" has no registered owner.`);
    }
    const ownerAgentAddress = this.resolveLocalJoinPolicyOwnerAddress(ownerDid);
    if (!ownerAgentAddress) {
      throw new Error(
        `Open enrollment requires an agent-owned context graph whose exact owner is registered on this node. Owner=${ownerDid}`,
      );
    }
    if (requirePrivate) {
      const accessPolicy = await this.getExplicitAccessPolicy(contextGraphId);
      if (accessPolicy !== 'private') {
        throw new Error(
          `Open enrollment is only available for context graphs with an explicit private access policy; "${contextGraphId}" is ${accessPolicy ?? 'unconfirmed'}.`,
        );
      }
    }
    // This is a total private-recipient cap, not merely an allowlist-row cap:
    // participant agents receive ciphertext keys and private read authority too.
    // Preserve the finalized chain roster for registered private graphs;
    // unregistered graphs use the effective store-backed metadata union.
    // Open enrollment needs the count: an unread list is refused, not counted as 0.
    const memberCount = await withRpcUsageSite(
      CG_AUTH_RPC_SITES.joinPolicyRoster,
      () => joinPolicyMemberCount(this, contextGraphId, requirePrivate),
    );
    return { ownerDid, ownerAgentAddress, ...(memberCount === undefined ? {} : { memberCount }) };
  }

  async getContextGraphJoinPolicy(
    this: DKGAgent,
    contextGraphId: string,
    callerAgentAddress?: string,
  ): Promise<ContextGraphJoinPolicyStatus> {
    const target = await this.assertJoinPolicyTarget(contextGraphId, callerAgentAddress, false);
    const stored = this.config.contextGraphJoinPolicyStore
      ? await this.config.contextGraphJoinPolicyStore.load(contextGraphId)
      : null;
    if (!stored) {
      return {
        contextGraphId,
        mode: 'manual',
        source: 'default',
        ownerDid: target.ownerDid,
        ownerAgentAddress: target.ownerAgentAddress,
        memberCount: target.memberCount,
      };
    }
    const ownerMatches = normalizeAgentDid(stored.ownerDid) === normalizeAgentDid(target.ownerDid);
    const safeMode: ContextGraphJoinPolicyMode = isBoundedOpenEnrollmentPolicy(stored, contextGraphId) && ownerMatches
      ? 'open'
      : 'manual';
    const usage = await this.config.contextGraphJoinPolicyStore!
      .getAutomaticApprovalUsage(contextGraphId, Date.now());
    return {
      contextGraphId,
      mode: safeMode,
      source: 'persisted',
      ownerDid: target.ownerDid,
      ownerAgentAddress: target.ownerAgentAddress,
      ...(safeMode === 'open' && stored.maxMembers ? { maxMembers: stored.maxMembers } : {}),
      ...(safeMode === 'open' && stored.maxApprovalsPerHour
        ? { maxApprovalsPerHour: stored.maxApprovalsPerHour }
        : {}),
      memberCount: target.memberCount,
      approvalsLastHour: usage.contextGraphApprovalsLastHour,
      nodeApprovalsLastHour: usage.nodeApprovalsLastHour,
      updatedAt: stored.updatedAt,
    };
  }

  async setContextGraphJoinPolicy(
    this: DKGAgent,
    contextGraphId: string,
    input: {
      mode: ContextGraphJoinPolicyMode;
      maxMembers?: number;
      maxApprovalsPerHour?: number;
      acknowledgeOpenEnrollment?: boolean;
    },
    callerAgentAddress?: string,
  ): Promise<ContextGraphJoinPolicyStatus> {
    if (input.mode !== 'manual' && input.mode !== 'open') {
      throw new Error('Join policy mode must be "manual" or "open".');
    }
    const policyStore = this.config.contextGraphJoinPolicyStore;
    if (!policyStore) {
      throw new Error('Durable context graph join-policy storage is not configured.');
    }

    const isDisable = input.mode === 'manual';
    if (isDisable) {
      // Do not publish a cancellation signal until the caller is proven to be
      // the current exact owner. The target is checked again under the lock,
      // but this preflight prevents a non-owner local token from transiently
      // forcing legitimate automatic admissions back to pending.
      await this.assertJoinPolicyTarget(contextGraphId, callerAgentAddress, false);
      this.contextGraphJoinPolicyDisableIntentCounts.set(
        contextGraphId,
        (this.contextGraphJoinPolicyDisableIntentCounts.get(contextGraphId) ?? 0) + 1,
      );
    }
    try {
      return await this.withContextGraphJoinAdmissionLock(contextGraphId, async () => {
      const target = await this.assertJoinPolicyTarget(
        contextGraphId,
        callerAgentAddress,
        input.mode === 'open',
      );
      if (input.mode === 'open' && input.acknowledgeOpenEnrollment !== true) {
        throw new Error('Open enrollment requires explicit acknowledgement. Re-run with --yes.');
      }
      if (input.mode === 'open') {
        if (!Number.isInteger(input.maxMembers) || input.maxMembers! <= 0 || input.maxMembers! > OPEN_ENROLLMENT_MAX_MEMBERS) {
          throw new Error(`maxMembers must be an integer between 1 and ${OPEN_ENROLLMENT_MAX_MEMBERS}.`);
        }
        if (!Number.isInteger(input.maxApprovalsPerHour) || input.maxApprovalsPerHour! <= 0 || input.maxApprovalsPerHour! > OPEN_ENROLLMENT_MAX_APPROVALS_PER_HOUR) {
          throw new Error(
            `maxApprovalsPerHour must be an integer between 1 and ${OPEN_ENROLLMENT_MAX_APPROVALS_PER_HOUR}.`,
          );
        }
        if (target.memberCount !== undefined && input.maxMembers! < target.memberCount) {
          throw new Error(
            `maxMembers cannot be lower than the current active private-member count (${target.memberCount}).`,
          );
        }
      }

      // `updatedAt` doubles as a monotonic policy epoch. Millisecond wall-clock
      // alone can collide across rapid disable/re-enable transitions, so advance
      // past the previous record even when both writes occur in the same tick.
      const previousRecord = await policyStore.load(contextGraphId);
      const now = Math.max(Date.now(), (previousRecord?.updatedAt ?? 0) + 1);
      const record: ContextGraphJoinPolicyRecord = {
        version: 1,
        contextGraphId,
        mode: input.mode,
        ownerDid: target.ownerDid,
        ...(input.mode === 'open'
          ? {
              maxMembers: input.maxMembers!,
              maxApprovalsPerHour: input.maxApprovalsPerHour!,
            }
          : {}),
        updatedAt: now,
      };
      try {
        await policyStore.saveWithAudit(record, {
          timestamp: now,
          contextGraphId,
          eventType: 'join_policy_changed',
          actor: `did:dkg:agent:${callerAgentAddress ?? target.ownerAgentAddress}`,
          outcome: input.mode,
          policyVersion: record.version,
          details: input.mode === 'open'
            ? {
                maxMembers: record.maxMembers,
                maxApprovalsPerHour: record.maxApprovalsPerHour,
              }
            : undefined,
        });
      } catch (error) {
        throw new Error(
          `Join policy transition was not persisted: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      return {
        contextGraphId,
        mode: record.mode,
        source: 'persisted',
        ownerDid: target.ownerDid,
        ownerAgentAddress: target.ownerAgentAddress,
        ...(record.maxMembers ? { maxMembers: record.maxMembers } : {}),
        ...(record.maxApprovalsPerHour ? { maxApprovalsPerHour: record.maxApprovalsPerHour } : {}),
        memberCount: target.memberCount,
        updatedAt: record.updatedAt,
      };
      });
    } finally {
      if (isDisable) {
        const remaining = (this.contextGraphJoinPolicyDisableIntentCounts.get(contextGraphId) ?? 1) - 1;
        if (remaining <= 0) this.contextGraphJoinPolicyDisableIntentCounts.delete(contextGraphId);
        else this.contextGraphJoinPolicyDisableIntentCounts.set(contextGraphId, remaining);
      }
    }
  }

  /**
   * An idempotent retry from an already-admitted member may refresh its
   * transport credential, but it must not roll that credential backwards or
   * swap the signed peer/key at the same issuance timestamp.
   */
  async assertAlreadyMemberDelegationRefresh(
    this: DKGAgent,
    contextGraphId: string,
    delegation: SignedAgentDelegation,
    carrierPeerId: string,
  ): Promise<void> {
    const signedPeerId = delegation.delegateePeerId;
    if (!signedPeerId || signedPeerId !== carrierPeerId) {
      throw new Error(
        'Already-member delegation refresh carrier mismatch: ' +
        `signed delegateePeerId=${signedPeerId || '<missing>'}, carrier=${carrierPeerId}`,
      );
    }
    if (!Number.isSafeInteger(delegation.issuedAtMs) || delegation.issuedAtMs < 0) {
      throw new Error('Already-member delegation refresh has an invalid issuedAtMs');
    }
    const incomingExpiresAtMs = delegation.expiresAtMs ?? 0;
    if (!Number.isSafeInteger(incomingExpiresAtMs) || incomingExpiresAtMs < 0) {
      throw new Error('Already-member delegation refresh has an invalid expiresAtMs');
    }

    const metaGraph = assertSafeIri(contextGraphMetaGraphUri(contextGraphId));
    const delegationUri = assertSafeIri(
      `did:dkg:agent-delegation:${contextGraphId}:${delegation.agentAddress.toLowerCase()}`,
    );
    const result = await this.store.query(
      `SELECT ?issuedAt ?expiresAt ?peer ?opKey WHERE {
        GRAPH <${metaGraph}> {
          <${delegationUri}> <${DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT}> ?issuedAt .
          OPTIONAL { <${delegationUri}> <${DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT}> ?expiresAt }
          OPTIONAL { <${delegationUri}> <${DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_PEER}> ?peer }
          OPTIONAL { <${delegationUri}> <${DKG_ONTOLOGY.DKG_ALLOWED_DELEGATEE_KEY}> ?opKey }
        }
      } LIMIT 1`,
      { source: 'agent.delegationRefresh.currentState' },
    );
    if (result.type !== 'bindings' || result.bindings.length === 0) return;

    const row = result.bindings[0] as Record<string, string>;
    const currentIssuedAtMs = Number(stripLiteral(row['issuedAt'] ?? ''));
    const currentExpiresAtMs = row['expiresAt'] == null
      ? 0
      : Number(stripLiteral(row['expiresAt']));
    if (
      !Number.isSafeInteger(currentIssuedAtMs) || currentIssuedAtMs < 0 ||
      !Number.isSafeInteger(currentExpiresAtMs) || currentExpiresAtMs < 0
    ) {
      throw new Error('Stored already-member delegation has an invalid validity timestamp');
    }
    if (delegation.issuedAtMs < currentIssuedAtMs) {
      throw new Error(
        `Stale already-member delegation refresh: issuedAtMs ${delegation.issuedAtMs} ` +
        `is older than active credential ${currentIssuedAtMs}`,
      );
    }
    if (delegation.issuedAtMs > currentIssuedAtMs) return;

    const currentPeerId = row['peer'] == null ? '' : stripLiteral(row['peer']);
    const currentOpKey = row['opKey'] == null ? '' : stripLiteral(row['opKey']).toLowerCase();
    const incomingOpKey = delegation.delegateeOpKey?.toLowerCase() ?? '';
    if (
      signedPeerId !== currentPeerId ||
      incomingOpKey !== currentOpKey ||
      incomingExpiresAtMs !== currentExpiresAtMs
    ) {
      throw new Error(
        `Conflicting already-member delegation refresh at issuedAtMs ${delegation.issuedAtMs}`,
      );
    }
  }

  /**
   * Delegate the bounded ingress, classification, policy, repair, and commit
   * phases to the focused admission service.
   */
  async processIncomingJoinRequest(
    this: DKGAgent,
    contextGraphId: string,
    delegation: SignedAgentDelegation,
    agentName: string | undefined,
    carrierPeerId: string,
    options: { ingressReserved?: boolean } = {},
  ): Promise<IncomingJoinRequestDecision> {
    const requestGeneration = this.getJoinRequestGeneration(delegation);
    const request = { contextGraphId, agentAddress: delegation.agentAddress, carrierPeerId, requestGeneration };
    return decideJoinRequest(this, request, () => this.createContextGraphJoinAdmission().process({
      contextGraphId,
      delegation,
      requestGeneration,
      agentName,
      carrierPeerId,
      ingressReserved: options.ingressReserved === true,
      carrierIsThisNode: carrierPeerId === this.peerId,
    }));
  }

  /** Bind agent capabilities to the admission service's explicit host boundary. */
  private createContextGraphJoinAdmission(this: DKGAgent): ContextGraphJoinAdmission {
    const host: ContextGraphJoinAdmissionHost = {
      policyStore: this.config.contextGraphJoinPolicyStore,
      verifyJoinRequest: (contextGraphId, delegation) => {
        this.verifyJoinRequest(contextGraphId, delegation);
      },
      getRetryableAdmission: (contextGraphId, delegation) =>
        this.getRetryableContextGraphJoinAdmission(contextGraphId, delegation),
      markRetryableAdmission: (contextGraphId, delegation, policyEpoch) => {
        this.markRetryableContextGraphJoinAdmission(contextGraphId, delegation, policyEpoch);
      },
      clearRetryableAdmission: (contextGraphId, delegation) => {
        this.clearRetryableContextGraphJoinAdmission(contextGraphId, delegation);
      },
      reserveIngress: (contextGraphId, carrierPeerId) =>
        this.reserveContextGraphJoinIngress(contextGraphId, carrierPeerId),
      chargeVerifiedIngress: (contextGraphId, agentAddress) => {
        this.chargeVerifiedContextGraphJoinIngress(contextGraphId, agentAddress);
      },
      validateEncryptionKeyBundle: (delegation, carrierPeerId) => {
        this.validateJoinEncryptionKeyBundle(delegation, carrierPeerId);
      },
      cacheVerifiedEncryptionKeys: (delegation, carrierPeerId) =>
        this.cacheVerifiedJoinEncryptionKeys(delegation, carrierPeerId),
      withAdmissionLock: (contextGraphId, operation) =>
        this.withContextGraphJoinAdmissionLock(contextGraphId, operation),
      isPolicyDisableRequested: (contextGraphId) =>
        (this.contextGraphJoinPolicyDisableIntentCounts.get(contextGraphId) ?? 0) > 0,
      getContextGraphMeta: (contextGraphId) => this.getCgMeta(contextGraphId),
      getActiveMembers: (contextGraphId) => withRpcUsageSite(
        CG_AUTH_RPC_SITES.joinAdmissionRoster,
        () => joinAdmissionActiveMembers(this, contextGraphId),
      ),
      getContextGraphOwner: (contextGraphId) => this.getContextGraphOwner(contextGraphId),
      resolveLocalOwnerAddress: (ownerDid) => this.resolveLocalJoinPolicyOwnerAddress(ownerDid),
      assertAlreadyMemberDelegationRefresh: (contextGraphId, delegation, carrierPeerId) =>
        this.assertAlreadyMemberDelegationRefresh(contextGraphId, delegation, carrierPeerId),
      prepareMemberRefresh: ({
        admissionLockToken,
        contextGraphId,
        delegation,
        ownerAgentAddress,
      }) => this.prepareInviteAgentToContextGraph(
        admissionLockToken,
        contextGraphId,
        delegation.agentAddress,
        ownerAgentAddress,
        delegation,
      ),
      commitPreparedMemberRefresh: ({ admissionLockToken, contextGraphId, prepared }) =>
        this.commitPreparedInviteAgentToContextGraph(
          admissionLockToken,
          contextGraphId,
          prepared,
        ),
      hasRejectedJoinRequest: async (contextGraphId, agentAddress, requestGeneration) =>
        await this.getStoredJoinRequestGeneration(contextGraphId, agentAddress, 'rejected') === requestGeneration,
      notifyJoinRejection: (contextGraphId, agentAddress, requestGeneration) => {
        this.notifyJoinRejection(contextGraphId, agentAddress, requestGeneration).catch(() => {});
      },
      getJoinRequestStatus: (contextGraphId, agentAddress) =>
        this.getJoinRequestStatus(contextGraphId, agentAddress),
      hasJoinRequestRecord: (contextGraphId, agentAddress) =>
        this.hasJoinRequestRecord(contextGraphId, agentAddress),
      markJoinRequestApproved: (contextGraphId, agentAddress) =>
        this.markJoinRequestApproved(contextGraphId, agentAddress),
      flushJoinApprovalDurably: () => this.flushJoinApprovalDurably(),
      publishApprovalAuthorityProfile: () => this.reannounceApprovalAuthorityProfile(),
      notifyJoinApproval: (contextGraphId, agentAddress, requestGeneration) => {
        this.notifyJoinApproval(contextGraphId, agentAddress, requestGeneration).catch(() => {});
      },
      countPendingJoinRequests: (contextGraphId) => this.countPendingJoinRequests(contextGraphId),
      storePendingJoinRequest: (contextGraphId, delegation, agentName, beforePersist) =>
        this.storePendingJoinRequest(
          contextGraphId,
          delegation,
          agentName,
          { emitNotification: false, beforePersist },
        ),
      emitPendingJoinRequest: ({ contextGraphId, agentAddress, agentName }) => {
        this.eventBus.emit(DKGEvent.JOIN_REQUEST_RECEIVED, {
          contextGraphId,
          agentAddress,
          agentName,
        });
      },
      assertJoinPolicyTarget: (contextGraphId, ownerAgentAddress, requirePrivate) =>
        this.assertJoinPolicyTarget(contextGraphId, ownerAgentAddress, requirePrivate),
      assertActiveEncryptionKey: async (agentAddress) => {
        await resolveWorkspaceAgentRecipientKeys(this.store, agentAddress);
      },
      prepareJoinRequestApproval: ({
        admissionLockToken,
        contextGraphId,
        agentAddress,
        ownerAgentAddress,
      }) => this.prepareJoinRequestApproval(
        admissionLockToken,
        contextGraphId,
        agentAddress,
        ownerAgentAddress,
      ),
      commitPreparedJoinRequestApproval: ({
        admissionLockToken,
        contextGraphId,
        agentAddress,
        prepared,
      }) => this.commitPreparedJoinRequestApproval(
        admissionLockToken,
        contextGraphId,
        agentAddress,
        prepared,
        false,
      ),
    };
    return new ContextGraphJoinAdmission(host);
  }

  getJoinRequestGeneration(
    this: DKGAgent,
    delegation: SignedAgentDelegation,
  ): string {
    return deriveJoinRequestGeneration(delegation);
  }
  requesterJoinStateCache(this: DKGAgent): Map<string, RequesterJoinRequestState> {
    let cache = requesterJoinStateCache.get(this);
    if (!cache) {
      cache = new Map<string, RequesterJoinRequestState>();
      requesterJoinStateCache.set(this, cache);
    }
    return cache;
  }

  async readRequesterJoinRequestState(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string, options: { signal?: AbortSignal } = {},
  ): Promise<RequesterJoinRequestState | null> {
    const key = requesterJoinStateKey(contextGraphId, agentAddress);
    const cached = this.requesterJoinStateCache().get(key);
    if (cached) return cached;

    const subjects = requesterJoinStateSubjects(contextGraphId, agentAddress);
    const result = await this.store.query(requesterJoinStateQuery(subjects), options);
    const rows = result.type === 'bindings' ? result.bindings : [];
    const row = subjects.flatMap((subject) => rows.filter(({ request }) => request === subject))[0];
    const state = row === undefined ? null : requesterJoinStateFromRow(row);
    if (state === null) return null;
    this.requesterJoinStateCache().set(key, state);
    return state;
  }

  /**
   * This node's join requests for the graph, one at most for each of `agentAddresses`, in their order and in any
   * state. Without them it reads those of all local agents, also of one whose key is held elsewhere: whatever the
   * node decides by them, it has to see the same ones each time. One query reads all that are not cached, whatever
   * the number of agents that have one. It leaves the cache alone: a request can change while the query runs.
   */
  async readRequesterJoinRequestSummaries(
    this: DKGAgent,
    contextGraphId: string,
    agentAddresses: readonly string[] = [...this.localAgents.keys()],
  ): Promise<RequesterJoinRequestSummary[]> {
    const cache = this.requesterJoinStateCache();
    const cached = (agentAddress: string) => cache.get(requesterJoinStateKey(contextGraphId, agentAddress));
    const unread = agentAddresses.filter((agentAddress) => cached(agentAddress) === undefined)
      .flatMap((agentAddress) => requesterJoinStateSubjects(contextGraphId, agentAddress));
    const stored = new Map<string, RequesterJoinRequestState | null>();
    for (let start = 0; start < unread.length; start += REQUESTER_JOIN_STATE_READ_BATCH) {
      const result = await this.store.query(
        requesterJoinStateQuery(unread.slice(start, start + REQUESTER_JOIN_STATE_READ_BATCH)),
      );
      if (result.type !== 'bindings') continue;
      for (const row of result.bindings) stored.set(row['request'] ?? '', requesterJoinStateFromRow(row));
    }
    return agentAddresses.flatMap((agentAddress) => {
      const state = cached(agentAddress) ?? requesterJoinStateSubjects(contextGraphId, agentAddress).map((subject) => stored.get(subject)).find(Boolean);
      if (!state) return [];
      return [requesterJoinRequestSummary(agentAddress, state)];
    });
  }

  async writeRequesterJoinRequestState(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    state: RequesterJoinRequestState,
  ): Promise<void> {
    const key = requesterJoinStateKey(contextGraphId, agentAddress);
    const cache = this.requesterJoinStateCache();
    const previous = cache.get(key);
    const [subject, ...ofEarlierVersions] = requesterJoinStateSubjects(contextGraphId, agentAddress);
    const curatorPeerId = state.curatorPeerId?.trim();
    if (state.curatorPeerId !== undefined && !curatorPeerId) {
      throw new Error('Invalid requester join-state curator peer id');
    }
    const curatorAgentAddress = state.curatorAgentAddress?.trim().toLowerCase();
    const curatorAuthorityEra = state.curatorAuthorityEra?.trim();
    if (
      (curatorAgentAddress === undefined) !== (curatorAuthorityEra === undefined)
      || (curatorAgentAddress !== undefined && !/^0x[0-9a-f]{40}$/u.test(curatorAgentAddress))
      || (curatorAuthorityEra !== undefined && !/^(0|[1-9][0-9]*)$/u.test(curatorAuthorityEra))
    ) {
      throw new Error('Invalid requester join-state curator authority binding');
    }
    const rowsOf = (stored: RequesterJoinRequestState): Quad[] => requesterJoinStateRows(stored)
      .map(([predicate, object]) => ({ graph: REQUESTER_JOIN_STATE_GRAPH, subject, predicate, object }));
    const quads = rowsOf({ ...state, curatorPeerId, curatorAgentAddress, curatorAuthorityEra });
    try {
      const updatedAtomically = await tryUpdateWithTouchedGraphs(
        this.store,
        `DELETE {
          GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> { <${subject}> ?p ?o . }
        }
        INSERT {
          GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> {
            ${quads.map(({ predicate, object }) => `<${subject}> <${predicate}> ${object} .`).join('\n            ')}
          }
        }
        WHERE {
          OPTIONAL { GRAPH <${REQUESTER_JOIN_STATE_GRAPH}> { <${subject}> ?p ?o . } }
        }`,
        [REQUESTER_JOIN_STATE_GRAPH], { writtenGraphs: [REQUESTER_JOIN_STATE_GRAPH] },
      );
      if (!updatedAtomically) {
        // Compatibility fallback for custom stores without SPARQL UPDATE.
        // Restore the prior row best-effort if the replacement insert fails.
        await deleteByPatternWithoutCount(this.store, { graph: REQUESTER_JOIN_STATE_GRAPH, subject });
        try {
          await this.store.insert(quads);
        } catch (error) {
          if (previous) {
            try {
              await this.store.insert(rowsOf(previous));
            } catch {
              // Preserve the original mutation failure; the cache is evicted
              // below so a later read observes the backend's actual state.
            }
          }
          throw error;
        }
      }
      for (const old of ofEarlierVersions) await deleteByPatternWithoutCount(this.store, { graph: REQUESTER_JOIN_STATE_GRAPH, subject: old });
      await this.store.flush?.();
      cache.set(key, state);
    } catch (error) {
      cache.delete(key);
      throw error;
    } finally {
      this.fenceRequesterJoinStateChange(contextGraphId);
    }
  }

  /**
   * The join proof behind an approved replica's reads, catalog roster and
   * catalog authority is bound to the requester state. That state lives in
   * its own graph, so store-level invalidation does not reach the context
   * graph's facts revision, which is what those paths compare after the reads
   * that follow the proof. Move it here for every attempted change, including
   * one that failed part-way, so an in-flight result is discarded.
   */
  private fenceRequesterJoinStateChange(this: DKGAgent, contextGraphId: string): void {
    this.contextGraphMetaProjection.markDirty(contextGraphId);
  }

  async clearRequesterJoinRequestState(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
  ): Promise<void> {
    const key = requesterJoinStateKey(contextGraphId, agentAddress);
    const cache = this.requesterJoinStateCache();
    try {
      // The one that counts goes last: were it gone alone, an older one behind it would count again.
      for (const subject of requesterJoinStateSubjects(contextGraphId, agentAddress).reverse()) {
        await deleteByPatternWithoutCount(this.store, { graph: REQUESTER_JOIN_STATE_GRAPH, subject });
      }
      await this.store.flush?.();
      cache.delete(key);
    } catch (error) {
      cache.delete(key);
      throw error;
    } finally {
      this.fenceRequesterJoinStateChange(contextGraphId);
    }
  }

  /**
   * Put a request on record as pending, or say why `rule` drops it. What the rule
   * goes by is read, and the state written, under the lock that records decisions. `previous` is the state it replaced: a
   * caller goes back to it when the request does not go out. `asking` is the request, when the user makes it by hand.
   */
  async setRequesterJoinRequestPending<Dropped extends AutomaticJoinRequestDropped = never>(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    requestGeneration: string,
    curatorPeerId: string,
    issuedAtMs?: number,
    rule: JoinRequestRule<Dropped> = manualJoinRequest,
    asking?: Pick<UserGraphRequest, 'isWanted'>,
  ): Promise<RecordedJoinRequest | Dropped> {
    if (!isJoinRequestGeneration(requestGeneration)) {
      throw new Error('Invalid join request generation');
    }
    const trustedCuratorPeerId = curatorPeerId.trim();
    if (!trustedCuratorPeerId) {
      throw new Error('Requester join state requires a curator peer id');
    }
    return withRequesterJoinStateLock(this, requesterJoinStateKey(contextGraphId, agentAddress), async () => {
      const previous = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
      const requests = await this.readRequesterJoinRequestSummaries(contextGraphId);
      const wish = await this.readGraphWish(contextGraphId);
      const pending = rule({
        requestGeneration, curatorPeerId: trustedCuratorPeerId, sentAt: Date.now(), wantedSince: wish.wantedSince(asking),
        ...(issuedAtMs === undefined ? {} : { issuedAtMs }),
      }, previous, requests, previous === null ? undefined : wish.hasLeft(previous));
      if (pending.kind !== 'pending') return pending;
      await this.writeRequesterJoinRequestState(contextGraphId, agentAddress, pending.state);
      return { kind: 'started', requestGeneration, previous };
    });
  }

  /**
   * Apply a trusted curator decision only to the generation it names.
   * Terminal states are immutable; a duplicate of the same decision is an
   * idempotent success, while stale or conflicting decisions are ignored.
   * An approval also carries how it subscribes the graph from here on
   * (`approvedJoinSubscription`), and is not applied when the user has left a
   * graph the node asked for.
   */
  async decideRequesterJoinRequest(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    requestGeneration: string,
    status: 'approved' | 'rejected',
    expectedCuratorPeerId?: string,
    curatorBinding?: Readonly<{ agentAddress: string; authorityEra: string }>,
    onlyManual = false, // Leaves a request alone that the node sends again by itself.
  ): Promise<RequesterJoinDecision> {
    if (!isJoinRequestGeneration(requestGeneration)) return { kind: 'stale' };
    const key = requesterJoinStateKey(contextGraphId, agentAddress);
    return withRequesterJoinStateLock(this, key, async () => {
      const current = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
      if (!current || current.requestGeneration !== requestGeneration) return { kind: 'stale' };
      if (onlyManual && current.origin !== 'manual') return { kind: 'stale' };
      // Request generations are derived from the signed delegation, not the
      // invite-supplied curator. A user can therefore re-forward the same
      // generation to another curator while an older response is in flight.
      // Keep this guard under the requester-state lock so the old curator
      // cannot terminate the replacement request between a read and write.
      // Legacy pending rows without curator provenance retain the existing
      // trusted-sender fallback used by live decision notifications.
      // A request that the node sent again may be with several nodes of the
      // curator, and each of them may decide it.
      let { curatorPeerId } = current;
      if (expectedCuratorPeerId && curatorPeerId !== undefined) {
        if (!mayDecideJoinRequest(current, expectedCuratorPeerId)) return { kind: 'stale' };
        curatorPeerId = expectedCuratorPeerId;
      }
      const normalizedBinding = curatorBinding && curatorBindingOfRequest(curatorBinding);
      if (normalizedBinding === null) return { kind: 'stale' };
      let decided: RequesterJoinDecision = { kind: 'rejected', isNew: current.status !== 'rejected' };
      if (status === 'approved') {
        const subscription = await approvedJoinSubscription(
          contextGraphId, current.origin, () => this.subscribedContextGraphs.get(contextGraphId),
          async () => {
            const wish = await this.readGraphWish(contextGraphId);
            return () => wish.hasLeft(current);
          },
        );
        if (subscription === 'withdrawn') return { kind: 'withdrawn' };
        decided = { kind: 'approved', subscription };
      }
      if (current.status === status) {
        if (
          status === 'approved'
          && normalizedBinding !== undefined
          && (
            current.curatorAgentAddress !== normalizedBinding.curatorAgentAddress
            || current.curatorAuthorityEra !== normalizedBinding.curatorAuthorityEra
          )
        ) {
          await this.writeRequesterJoinRequestState(contextGraphId, agentAddress, { ...current, ...normalizedBinding });
        }
        return decided;
      }
      if (current.status !== 'pending') return { kind: 'stale' };
      await this.writeRequesterJoinRequestState(contextGraphId, agentAddress, {
        ...current, status, curatorPeerId, ...(status === 'approved' ? normalizedBinding : undefined),
      });
      return decided;
    });
  }

  /**
   * Canonical requester-side rejection finalizer shared by live curator
   * notifications and delayed outbox NACKs. Sender authentication stays at
   * each transport edge; the generation/curator transition is revalidated
   * atomically here before common cleanup and notification run. The curator's
   * node may tell the same rejection in an answer and in a notice; the user is
   * told once. Resolves whether the request is rejected now.
   */
  async finalizeRequesterJoinRejection(
    this: DKGAgent,
    input: {
      contextGraphId: string;
      agentAddress: string;
      requestGeneration: string;
      expectedCuratorPeerId: string;
      /** `refused` ends only a request that the node does not send again by itself. */
      verdict: JoinRequestVerdict;
      /** Another node's text, as `joinRequestRefusal` cleaned it. */
      reason?: string;
      /** How it was told, for the event and the log. */
      source: 'join-rejected' | 'join-request-outbox-response';
    },
  ): Promise<boolean> {
    const decision = await this.decideRequesterJoinRequest(
      input.contextGraphId,
      input.agentAddress,
      input.requestGeneration,
      'rejected',
      input.expectedCuratorPeerId,
      undefined,
      input.verdict === 'refused',
    );
    if (decision.kind !== 'rejected') return false;

    this.upsertContextGraphMember({
      contextGraphId: input.contextGraphId,
      principalType: 'agent',
      principalId: input.agentAddress,
      role: 'requester',
      status: 'removed',
      source: 'join-rejected',
    });
    this.joinRequestAcceptedBy.delete(this.joinRequestTrackingKey(
      input.contextGraphId,
      input.agentAddress,
      input.requestGeneration,
    ));
    const localHint = this.localApprovedAgentByCG.get(input.contextGraphId);
    if (localHint === input.agentAddress.toLowerCase()) {
      this.localApprovedAgentByCG.delete(input.contextGraphId);
    }

    if (!decision.isNew) return true;
    const { reason } = input;
    const ctx = createOperationContext('system');
    if (input.source === 'join-request-outbox-response') {
      this.log.warn(
        ctx,
        `Queued join request for "${input.contextGraphId}" was rejected by curator ${input.expectedCuratorPeerId.slice(-8)}${reason ? `: ${reason}` : ''}`,
      );
    } else {
      this.log.info(ctx, `Join request rejected for "${input.contextGraphId}"`);
    }
    this.eventBus.emit(DKGEvent.JOIN_REJECTED, {
      contextGraphId: input.contextGraphId,
      agentAddress: input.agentAddress,
      ...(reason ? { reason } : {}),
      source: input.source,
    });
    return true;
  }

  /**
   * Return a just-applied decision to pending when the notification handler
   * could not commit its downstream durable state. The generation/status
   * guard prevents compensation from overwriting a newer request or a
   * concurrent conflicting decision; with `curatorPeerId`, a decision of
   * another curator is left alone too. Resolves whether it changed the state.
   */
  async restoreRequesterJoinDecisionAfterFailedApply(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    requestGeneration: string,
    appliedStatus: 'approved' | 'rejected',
    curatorPeerId?: string,
  ): Promise<boolean> {
    const key = requesterJoinStateKey(contextGraphId, agentAddress);
    return withRequesterJoinStateLock(this, key, async () => {
      const current = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
      if (
        !current ||
        current.requestGeneration !== requestGeneration ||
        current.status !== appliedStatus ||
        (curatorPeerId !== undefined && current.curatorPeerId !== curatorPeerId)
      ) {
        return false;
      }
      await this.writeRequesterJoinRequestState(contextGraphId, agentAddress, {
        ...current,
        status: 'pending',
      });
      return true;
    });
  }

  async restoreRequesterJoinStateAfterFailedForward(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    failedGeneration: string,
    previous: RequesterJoinRequestState | null,
  ): Promise<boolean> {
    const key = requesterJoinStateKey(contextGraphId, agentAddress);
    return withRequesterJoinStateLock(this, key, async () => {
      const current = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
      // A decision may have raced the transport result. Never roll back a
      // terminal decision, nor a newer request that started after this one.
      if (
        !current ||
        current.requestGeneration !== failedGeneration ||
        current.status !== 'pending'
      ) {
        return false;
      }
      if (previous) {
        await this.writeRequesterJoinRequestState(contextGraphId, agentAddress, requestAfterFailedSend(previous, current));
      } else {
        await this.clearRequesterJoinRequestState(contextGraphId, agentAddress);
      }
      return true;
    });
  }

  /**
   * Reconcile a join-request NACK that arrives after the original send was
   * durably queued. Only the invite-supplied curator may terminate the exact
   * pending generation. Normal completion, including a malformed/stale no-op,
   * deliberately tells Messenger to drop the outbox row. A durable-state
   * failure throws so the row remains queued and can be reconciled again.
   */
  async handleJoinRequestOutboxResponse(
    this: DKGAgent,
    input: {
      peerId: string;
      requestPayload: Uint8Array;
      response: Uint8Array;
    },
  ): Promise<void> {
    noteJoinMessageDelivered(this.messenger, input.requestPayload);
    let responseBody: JoinRequestReply | null;
    try {
      responseBody = JSON.parse(new TextDecoder().decode(input.response));
    } catch {
      return;
    }
    if (responseBody?.ok !== false) return;

    let requestBody: {
      contextGraphId?: unknown;
      delegation?: SignedAgentDelegation;
      requestGeneration?: unknown;
    };
    try {
      requestBody = JSON.parse(new TextDecoder().decode(input.requestPayload));
    } catch {
      return;
    }
    const contextGraphId = typeof requestBody.contextGraphId === 'string'
      ? requestBody.contextGraphId
      : '';
    const delegation = requestBody.delegation;
    const requestGeneration = typeof requestBody.requestGeneration === 'string'
      ? requestBody.requestGeneration
      : '';
    if (!contextGraphId || !delegation?.agentAddress || !requestGeneration) {
      return;
    }
    if (deriveJoinRequestGeneration(delegation) !== requestGeneration) {
      return;
    }
    const { verdict, reason } = joinRequestRefusal(responseBody, requestGeneration);
    await this.finalizeRequesterJoinRejection({
      contextGraphId,
      agentAddress: delegation.agentAddress,
      requestGeneration,
      expectedCuratorPeerId: input.peerId,
      verdict,
      reason: reason || 'join request rejected',
      source: 'join-request-outbox-response',
    });
  }

  /**
   * Create a context graph. All CGs start as free, P2P collaborative spaces.
   * No blockchain transaction is required. On-chain registration is a separate
   * explicit step via {@link registerContextGraph}.
   *
   * The `private` flag still works for truly local-only CGs (no gossip, no sync).
   * For curated CGs, provide `allowedPeers` to restrict gossip writes to listed peers.
   */
  async signJoinRequest(this: DKGAgent,
    contextGraphId: string,
    agentAddress?: string,
    issuedAtMs = Date.now(),
  ): Promise<SignedAgentDelegation> {
    const addr = agentAddress ?? this.defaultAgentAddress;
    if (!addr) throw new Error('No agent address available');
    await assertContextGraphNameFree(this, contextGraphId);

    const agent = this.localAgents.get(addr);
    if (!agent?.privateKey) {
      throw new Error(`No private key for agent ${addr} — self-sovereign agents must sign externally`);
    }

    // Bind to BOTH delegatee shapes when available so the agent's
    // approval survives rotation of either key. The libp2p peer-id is
    // always available; the operational key is available when the chain
    // adapter advertises one (typical V10 nodes do).
    const delegateePeerId = this.peerId;
    let delegateeOpKey: string | undefined;
    try {
      delegateeOpKey = await inferAdapterPublisherAddress(this.chain);
    } catch { /* Best-effort — delegateePeerId alone is sufficient. */ }

    const expiresAtMs = issuedAtMs + JOIN_DELEGATION_VALIDITY_MS;

    const workspaceEncryptionKeys = activeWorkspaceEncryptionKeys(agent).map((key) => ({
      encryptionKeyAlgorithm: key.encryptionKeyAlgorithm,
      publicEncryptionKey: key.publicEncryptionKey,
      encryptionKeyProof: key.encryptionKeyProof,
    }));
    const signed = await signAgentDelegation({
      agentAddress: addr,
      scope: joinDelegationScope(this.chain.deploymentId, contextGraphId),
      issuedAtMs,
      expiresAtMs,
      delegateePeerId,
      delegateeOpKey,
      agentPrivateKey: agent.privateKey,
    });
    const delegation: SignedAgentDelegation = {
      ...signed,
      ...(workspaceEncryptionKeys.length > 0 ? { workspaceEncryptionKeys } : {}),
    };
    if (workspaceEncryptionKeys.length === 0) return delegation;
    const workspaceEncryptionKeysSignature = await new ethers.Wallet(agent.privateKey).signMessage(
      computeWorkspaceEncryptionKeysAttestationDigest(delegation),
    );
    return { ...delegation, workspaceEncryptionKeysSignature };
  }

  /**
   * Cache a cold joiner's self-authenticating public encryption keys locally.
   * Agent-registry gossip is opportunistic and may not have reached the
   * curator before the targeted join request. The delegation is verified and
   * ingress-charged before this method runs; every key proof is independently
   * wallet-bound to the same agent address.
   */
  async cacheVerifiedJoinEncryptionKeys(
    this: DKGAgent,
    delegation: SignedAgentDelegation,
    carrierPeerId: string,
  ): Promise<void> {
    const bundle = verifyJoinEncryptionKeyBundle(delegation, carrierPeerId);
    if (!bundle) return;

    const subject = `did:dkg:agent:${canonicalAgentDidSubject(delegation.agentAddress)}`;
    const quads: Quad[] = [{
      subject,
      predicate: DKG_ONTOLOGY.DKG_PEER_ID,
      object: JSON.stringify(carrierPeerId),
      graph: JOIN_ENCRYPTION_KEY_CACHE_GRAPH,
    }, {
      subject,
      predicate: JOIN_ENCRYPTION_KEY_CACHE_ISSUED_AT,
      object: JSON.stringify(String(bundle.issuedAtMs)),
      graph: JOIN_ENCRYPTION_KEY_CACHE_GRAPH,
    }, {
      subject,
      predicate: JOIN_ENCRYPTION_KEY_CACHE_KEY_SET_DIGEST,
      object: JSON.stringify(bundle.keySetDigest),
      graph: JOIN_ENCRYPTION_KEY_CACHE_GRAPH,
    }];
    for (const key of bundle.keys) {
      quads.push(
        {
          subject,
          predicate: DKG_ONTOLOGY.DKG_PUBLIC_ENCRYPTION_KEY,
          object: JSON.stringify(key.publicEncryptionKey),
          graph: JOIN_ENCRYPTION_KEY_CACHE_GRAPH,
        },
        {
          subject,
          predicate: DKG_ONTOLOGY.DKG_ENCRYPTION_KEY_ALGORITHM,
          object: JSON.stringify(key.encryptionKeyAlgorithm),
          graph: JOIN_ENCRYPTION_KEY_CACHE_GRAPH,
        },
        {
          subject,
          predicate: DKG_ONTOLOGY.DKG_ENCRYPTION_KEY_PROOF,
          object: JSON.stringify(key.encryptionKeyProof),
          graph: JOIN_ENCRYPTION_KEY_CACHE_GRAPH,
        },
      );
    }
    // The cache subject is shared by every CG for this agent. Serialize the
    // complete replacement by agent so two concurrent joins/refreshes cannot
    // race the read/compare/write high-water and roll keys backwards.
    await withJoinEncryptionKeyCacheLock(this.store, subject, async () => {
      const current = await this.store.query(
        `SELECT ?predicate ?object WHERE {
          GRAPH <${JOIN_ENCRYPTION_KEY_CACHE_GRAPH}> {
            <${subject}> ?predicate ?object .
          }
        }`,
        { source: 'agent.joinEncryptionKeyCache.readHighWater' },
      );
      if (current.type !== 'bindings') {
        throw new Error('Stored join encryption-key cache returned an invalid subject snapshot.');
      }
      const cacheSubjectExists = current.bindings.length > 0;
      const valuesFor = (predicate: string): string[] => current.bindings.flatMap((row) => (
        row['predicate'] === predicate && row['object'] !== undefined
          ? [stripLiteral(row['object'])]
          : []
      ));
      const currentKeys = [...new Set(valuesFor(DKG_ONTOLOGY.DKG_PUBLIC_ENCRYPTION_KEY))];
      const currentAlgorithms = [...new Set(valuesFor(
        DKG_ONTOLOGY.DKG_ENCRYPTION_KEY_ALGORITHM,
      ))];
      const currentProofs = [...new Set(valuesFor(DKG_ONTOLOGY.DKG_ENCRYPTION_KEY_PROOF))];
      const currentPeerIds = [...new Set(valuesFor(DKG_ONTOLOGY.DKG_PEER_ID))];
      const currentIssuedAtValues = [...new Set(valuesFor(JOIN_ENCRYPTION_KEY_CACHE_ISSUED_AT))];
      const currentDigestValues = [...new Set(valuesFor(
        JOIN_ENCRYPTION_KEY_CACHE_KEY_SET_DIGEST,
      ))];
      const isLegacyCacheSubject = cacheSubjectExists
        && currentIssuedAtValues.length === 0
        && currentDigestValues.length === 0;
      if (cacheSubjectExists) {
        // Both absent is the one-time upgrade shape from the pre-high-water
        // cache. A partial or malformed marker is ambiguous and fails closed.
        if (!isLegacyCacheSubject) {
          if (currentIssuedAtValues.length !== 1 || currentDigestValues.length !== 1) {
            throw new Error('Stored join encryption-key cache has incomplete freshness metadata.');
          }
          const currentIssuedAtMs = Number(currentIssuedAtValues[0]);
          const currentKeySetDigest = currentDigestValues[0].toLowerCase();
          if (
            !Number.isSafeInteger(currentIssuedAtMs)
            || currentIssuedAtMs < 0
            || !JOIN_ENCRYPTION_KEY_CACHE_DIGEST_RE.test(currentKeySetDigest)
          ) {
            throw new Error('Stored join encryption-key cache has invalid freshness metadata.');
          }
          if (bundle.issuedAtMs < currentIssuedAtMs) return;
          if (bundle.issuedAtMs === currentIssuedAtMs) {
            if (
              bundle.keySetDigest.toLowerCase() === currentKeySetDigest
              && currentPeerIds.length === 1
              && carrierPeerId === currentPeerIds[0]
            ) return;
            throw new Error(
              `Conflicting join encryption-key bundle at issuedAtMs ${bundle.issuedAtMs}.`,
            );
          }
        }
      }

      const replaced = await tryReplaceSubjectAtomically(
        this.store,
        JOIN_ENCRYPTION_KEY_CACHE_GRAPH,
        subject,
        quads,
        { source: 'agent.joinEncryptionKeyCache.replaceSubject' },
      );
      if (replaced) return;

      // Generic best-effort SPARQL endpoints cannot guarantee an atomic
      // subject replacement. They still support cold-join admission when the
      // wallet-verified incoming keys are already warm in the registry/profile:
      // with no local cache subject there is no stale cache to rotate or
      // preserve. Existing cache subjects are handled separately below only
      // for the exact pre-marker compatibility shape.
      if (!cacheSubjectExists) {
        let resolvedKeys: WorkspaceAgentRecipient[] = [];
        try {
          resolvedKeys = await resolveWorkspaceAgentRecipientKeys(
            this.store,
            delegation.agentAddress,
            {
              excludeGraphUris: [JOIN_ENCRYPTION_KEY_CACHE_GRAPH],
              requiredPeerId: carrierPeerId,
            },
          );
        } catch {
          // Missing, revoked, or unreadable registry/profile keys are not warm.
        }
        const incomingKeyIds = verifiedDelegationKeyIds(delegation.agentAddress, bundle.keys);
        const resolvedKeyIds = new Set(
          resolvedKeys.map((key) => key.recipientKeyId.toLowerCase()),
        );
        const registryProfileIsExact = sameStringSet(incomingKeyIds, resolvedKeyIds)
          && resolvedKeys.every((key) => key.peerId === carrierPeerId);
        if (!registryProfileIsExact) {
          throw new Error(
            'Workspace encryption-key cache requires atomic subject-replacement support.',
          );
        }
        return;
      }

      if (isLegacyCacheSubject) {
        // 10.0.15 cache subjects predate the signed freshness markers and are
        // the durable cold-key authority when registry/profile gossip has not
        // arrived yet. A best-effort backend may retain that subject only when
        // its complete wallet-verified key set and sole carrier are already the
        // exact incoming identity. This is a no-mutation compatibility path,
        // never a rotation.
        const incomingKeyIds = verifiedDelegationKeyIds(delegation.agentAddress, bundle.keys);
        const legacyVerifiedKeyIds = new Set<string>();
        if (currentAlgorithms.includes(WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519)) {
          for (const publicEncryptionKey of currentKeys) {
            const verified = currentProofs.some((proof) => {
              try {
                return verifyWorkspaceEncryptionKeyBinding(
                  delegation.agentAddress,
                  WORKSPACE_AGENT_ENCRYPTION_KEY_ALGORITHM_X25519,
                  publicEncryptionKey,
                  proof,
                );
              } catch {
                return false;
              }
            });
            if (!verified) continue;
            legacyVerifiedKeyIds.add(workspaceAgentEncryptionKeyId(
              delegation.agentAddress,
              decodeWorkspaceEncryptionKey(publicEncryptionKey),
            ).toLowerCase());
          }
        }
        if (
          currentPeerIds.length === 1
          && currentPeerIds[0] === carrierPeerId
          && sameStringSet(incomingKeyIds, legacyVerifiedKeyIds)
        ) return;
      }
      throw new Error(
        'Workspace encryption-key cache requires atomic subject-replacement support.',
      );
    });
  }

  /** Pure verification phase used before bounded queue/generation admission. */
  validateJoinEncryptionKeyBundle(
    this: DKGAgent,
    delegation: SignedAgentDelegation,
    carrierPeerId: string,
  ): void {
    verifyJoinEncryptionKeyBundle(delegation, carrierPeerId);
  }

  /**
   * Verify a signed join-request delegation. Re-uses the generic
   * `verifyAgentDelegation` primitive and pins the scope to this CG.
   * Throws on any failure.
   */
  verifyJoinRequest(this: DKGAgent, contextGraphId: string, delegation: SignedAgentDelegation): SignedAgentDelegation {
    verifyAgentDelegation(delegation, { expectedScope: joinDelegationScope(this.chain.deploymentId, contextGraphId) });
    return delegation;
  }

  /**
   * Store a pending join request — the agent's signed delegation — in
   * the CG's `_meta` graph. The curator can later approve or reject.
   *
   * Persists the FULL delegation (agentAddress, scope, issuedAtMs,
   * expiresAtMs, delegateePeerId, delegateeOpKey, signature) so that
   * approval can re-verify against the same digest, and so that the
   * approved delegatee identifiers can be promoted into the CG's
   * allowlist via `inviteAgentToContextGraph` without round-tripping
   * the joiner.
   */
  async storePendingJoinRequest(this: DKGAgent,
    contextGraphId: string,
    delegation: SignedAgentDelegation,
    agentName?: string,
    requestGenerationOrOptions: string | StorePendingJoinRequestOptions =
      deriveJoinRequestGeneration(delegation),
    options: StorePendingJoinRequestOptions = {},
  ): Promise<boolean> {
    const requestGeneration = typeof requestGenerationOrOptions === 'string'
      ? requestGenerationOrOptions
      : deriveJoinRequestGeneration(delegation);
    const effectiveOptions = typeof requestGenerationOrOptions === 'string'
      ? options
      : requestGenerationOrOptions;
    const key = requesterJoinStateKey(contextGraphId, delegation.agentAddress);
    return withCuratorJoinRequestStoreLock(this, key, () => this.storePendingJoinRequestOnce(
      contextGraphId,
      delegation,
      agentName,
      requestGeneration,
      effectiveOptions,
    ));
  }

  async storePendingJoinRequestOnce(this: DKGAgent,
    contextGraphId: string,
    delegation: SignedAgentDelegation,
    agentName: string | undefined,
    requestGeneration: string,
    options: StorePendingJoinRequestOptions,
  ): Promise<boolean> {
    const derivedGeneration = deriveJoinRequestGeneration(delegation);
    if (
      !isJoinRequestGeneration(requestGeneration) ||
      requestGeneration.toLowerCase() !== derivedGeneration
    ) {
      throw new Error('Join request generation does not match the signed delegation');
    }
    requestGeneration = derivedGeneration;
    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const requestUri = `did:dkg:join-request:${contextGraphId}:${delegation.agentAddress.toLowerCase()}`;
    const DKG = 'https://dkg.network/ontology#';
    const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
    const SCHEMA_NAME = 'https://schema.org/name';

    // An outbox retry for generation N may arrive after the requester has
    // already submitted N+1. Serialize this read/replace and order by the
    // signed issuance timestamp so the delayed request cannot roll curator
    // state back. Equal-time, different-digest requests are ambiguous and
    // therefore fail closed. Exact replays are a strict no-op: an outbox copy
    // arriving after approval/rejection must never reopen the terminal row.
    const current = await this.store.query(
      `SELECT ?ts ?generation ?sig ?status WHERE {
        GRAPH <${cgMetaGraph}> {
          <${requestUri}> <${DKG}requestTimestamp> ?ts ;
                          <${DKG}signature> ?sig ;
                          <${DKG}requestStatus> ?status .
          OPTIONAL { <${requestUri}> <${JOIN_REQUEST_GENERATION_PREDICATE}> ?generation }
        }
      } LIMIT 1`,
    );
    if (current.type === 'bindings' && current.bindings.length > 0) {
      const row = current.bindings[0];
      const currentIssuedAtMs = Number(stripLiteral(row['ts'] ?? ''));
      const currentGeneration = stripLiteral(row['generation'] ?? '');
      const currentSignature = stripLiteral(row['sig'] ?? '');
      const currentStatus = stripLiteral(row['status'] ?? '');
      const exactReplay = isJoinRequestGeneration(currentGeneration)
        ? currentGeneration.toLowerCase() === requestGeneration
        : currentSignature.toLowerCase() === delegation.signature.toLowerCase();
      if (exactReplay) {
        // A request first delivered by the wrong carrier is intentionally kept
        // pending without caching its optional key bundle. Let the exact signed
        // generation, replayed by its authenticated carrier, fill that cache;
        // terminal rows remain immutable and cannot rotate keys by replay.
        if (currentStatus === 'pending') await options.beforePersist?.();
        return false;
      }
      if (Number.isFinite(currentIssuedAtMs)) {
        if (delegation.issuedAtMs < currentIssuedAtMs) {
          throw new Error(
            `Stale join request generation: issuedAtMs ${delegation.issuedAtMs} ` +
            `is older than current ${currentIssuedAtMs}`,
          );
        }
        if (delegation.issuedAtMs === currentIssuedAtMs) {
          throw new Error(
            `Conflicting join request generation at issuedAtMs ${delegation.issuedAtMs}`,
          );
        }
      }
    }

    // This hook runs only after the signed generation/terminal preflight and
    // while the per-(CG, agent) request lane is held. Admission uses it to
    // commit the independently authenticated key bundle without letting an
    // exact terminal replay or stale request alter the global agent cache.
    await options.beforePersist?.();
    await deleteByPatternWithoutCount(this.store, { graph: cgMetaGraph, subject: requestUri });

    // Escape every user-controllable literal. `contextGraphId`, `delegation.scope`,
    // and `agentName` flow from joiner input and can contain `"` or `\`, which
    // would produce invalid N-Quads and fail the insert (or open a SPARQL
    // injection surface). Other fields are validated upstream:
    //   - `agentAddress` and `signature` are 0x-hex (verifyAgentDelegation
    //     recovers an EVM address, so non-hex throws before we get here)
    //   - `issuedAtMs` / `expiresAtMs` are numbers serialised by JS
    //   - `delegateePeerId` / `delegateeOpKey` are protocol-shaped identifiers.
    const quads: Quad[] = [
      { subject: requestUri, predicate: RDF_TYPE, object: `${DKG}JoinRequest`, graph: cgMetaGraph },
      { subject: requestUri, predicate: `${DKG}agentAddress`, object: `"${delegation.agentAddress}"`, graph: cgMetaGraph },
      { subject: requestUri, predicate: `${DKG}contextGraphId`, object: `"${escapeSparqlLiteral(contextGraphId)}"`, graph: cgMetaGraph },
      { subject: requestUri, predicate: `${DKG}signature`, object: `"${delegation.signature}"`, graph: cgMetaGraph },
      { subject: requestUri, predicate: `${DKG}requestTimestamp`, object: `"${delegation.issuedAtMs}"`, graph: cgMetaGraph },
      { subject: requestUri, predicate: `${DKG}requestStatus`, object: `"pending"`, graph: cgMetaGraph },
      { subject: requestUri, predicate: JOIN_REQUEST_GENERATION_PREDICATE, object: `"${requestGeneration}"`, graph: cgMetaGraph },
      { subject: requestUri, predicate: `${DKG}delegationScope`, object: `"${escapeSparqlLiteral(delegation.scope)}"`, graph: cgMetaGraph },
      { subject: requestUri, predicate: DKG_ONTOLOGY.DKG_DELEGATION_ISSUED_AT, object: `"${delegation.issuedAtMs}"`, graph: cgMetaGraph },
    ];
    if (delegation.expiresAtMs && delegation.expiresAtMs > 0) {
      quads.push({ subject: requestUri, predicate: DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT, object: `"${delegation.expiresAtMs}"`, graph: cgMetaGraph });
    }
    if (delegation.delegateePeerId) {
      quads.push({ subject: requestUri, predicate: DKG_ONTOLOGY.DKG_DELEGATION_DELEGATEE_PEER, object: `"${delegation.delegateePeerId}"`, graph: cgMetaGraph });
    }
    if (delegation.delegateeOpKey) {
      quads.push({ subject: requestUri, predicate: DKG_ONTOLOGY.DKG_DELEGATION_DELEGATEE_KEY, object: `"${delegation.delegateeOpKey.toLowerCase()}"`, graph: cgMetaGraph });
    }
    if (agentName) {
      quads.push({ subject: requestUri, predicate: SCHEMA_NAME, object: `"${escapeSparqlLiteral(agentName)}"`, graph: cgMetaGraph });
    }
    await this.store.insert(quads);
    this.upsertContextGraphMember({
      contextGraphId,
      principalType: 'agent',
      principalId: delegation.agentAddress,
      role: 'requester',
      status: 'pending',
      source: 'join-request',
      ...(agentName ? { displayName: agentName } : {}),
      metadata: { timestamp: delegation.issuedAtMs },
    });
    const ctx = createOperationContext('system');
    this.log.info(ctx, `Stored pending join request from ${delegation.agentAddress} for "${contextGraphId}"`);
    // Emit JOIN_REQUEST_RECEIVED here (single source of truth) so the daemon's
    // lifecycle.ts hook turns it into a SQLite notification + SSE broadcast
    // for the curator's UI bell. Previously this emit lived only on the P2P
    // handler in `setupNetworkHandlers`, so a join request that reached the
    // curator via the HTTP `request-join` route's `isCurator` branch (e.g.
    // when joiner and curator are the same node, or when a relay/bridge
    // re-posts the request locally) silently stored without surfacing in
    // notifications. Centralising the emit here means every successful
    // store — regardless of inbound path — produces a notification.
    if (options.emitNotification !== false) {
      this.eventBus.emit(DKGEvent.JOIN_REQUEST_RECEIVED, {
        contextGraphId,
        agentAddress: delegation.agentAddress,
        agentName,
      });
    }
    return true;
  }

  /**
   * Reload a stored join-request delegation in its full
   * `SignedAgentDelegation` shape so it can be re-verified at approval
   * time and its delegatee identifiers promoted into the CG allowlist.
   */
  async loadPendingJoinDelegation(this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
  ): Promise<SignedAgentDelegation | null> {
    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const requestUri = `did:dkg:join-request:${contextGraphId}:${agentAddress.toLowerCase()}`;
    const DKG = 'https://dkg.network/ontology#';
    // Pin to `requestStatus = "pending"` so a previously-rejected (or
    // already-approved) request is not re-loaded and re-approved by
    // mistake — the join-request URI persists across status transitions
    // (only `requestStatus` flips), so without this filter
    // `approveJoinRequest` could resurrect a rejection.
    const result = await this.store.query(
      `SELECT ?sig ?ts ?scope ?expires ?peer ?opkey WHERE {
        GRAPH <${cgMetaGraph}> {
          <${requestUri}> <${DKG}signature> ?sig ;
                          <${DKG}requestTimestamp> ?ts ;
                          <${DKG}requestStatus> "pending" .
          OPTIONAL { <${requestUri}> <${DKG}delegationScope> ?scope }
          OPTIONAL { <${requestUri}> <${DKG_ONTOLOGY.DKG_DELEGATION_EXPIRES_AT}> ?expires }
          OPTIONAL { <${requestUri}> <${DKG_ONTOLOGY.DKG_DELEGATION_DELEGATEE_PEER}> ?peer }
          OPTIONAL { <${requestUri}> <${DKG_ONTOLOGY.DKG_DELEGATION_DELEGATEE_KEY}> ?opkey }
        }
      } LIMIT 1`,
    );
    if (result.type !== 'bindings' || result.bindings.length === 0) return null;
    const strip = (v?: string) => v?.replace(/^"|"$/g, '').replace(/"?\^\^.*$/, '') ?? '';
    const row = result.bindings[0];
    const signature = strip(row['sig']);
    const issuedAtMs = parseInt(strip(row['ts']), 10) || 0;
    const expires = row['expires'] ? parseInt(strip(row['expires']), 10) || 0 : 0;
    const scope = row['scope'] ? strip(row['scope']) : joinDelegationScope(this.chain.deploymentId, contextGraphId);
    const delegateePeerId = row['peer'] ? strip(row['peer']) : undefined;
    const delegateeOpKey = row['opkey'] ? strip(row['opkey']) : undefined;
    if (!signature || !issuedAtMs) return null;
    if (!delegateePeerId && !delegateeOpKey) {
      // Legacy pending row from before the delegation rework — has
      // signature + timestamp but no delegatee identifiers, so the
      // new verifier would reject it with a generic "at least one
      // delegatee identifier is required". Throw a curator-readable
      // error with a migration hint instead.
      throw new Error(
        `Pending join request from ${agentAddress} predates the V10 delegation rework ` +
        `(missing delegatee identifiers). Reject this request and ask the joiner to re-submit; ` +
        `the upgrade is a clean break in the join-request wire format.`,
      );
    }
    return {
      agentAddress,
      scope,
      issuedAtMs,
      ...(expires ? { expiresAtMs: expires } : {}),
      ...(delegateePeerId ? { delegateePeerId } : {}),
      ...(delegateeOpKey ? { delegateeOpKey } : {}),
      signature,
    };
  }

  /** Read the curator-owned generation attached to a stored request row. */
  async getStoredJoinRequestGeneration(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    expectedStatus?: RequesterJoinRequestStatus,
  ): Promise<string | null> {
    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const requestUri = `did:dkg:join-request:${contextGraphId}:${agentAddress.toLowerCase()}`;
    const result = await this.store.query(
      `SELECT ?generation ?status WHERE {
        GRAPH <${cgMetaGraph}> {
          <${requestUri}> <${JOIN_REQUEST_GENERATION_PREDICATE}> ?generation ;
                          <https://dkg.network/ontology#requestStatus> ?status .
        }
      } LIMIT 1`,
    );
    if (result.type !== 'bindings' || result.bindings.length === 0) return null;
    const requestGeneration = stripLiteral(result.bindings[0]['generation'] ?? '');
    const status = stripLiteral(result.bindings[0]['status'] ?? '');
    if (!isJoinRequestGeneration(requestGeneration)) return null;
    if (expectedStatus && status !== expectedStatus) return null;
    return requestGeneration;
  }

  /**
   * List pending join requests for a context graph.
   */
  async listPendingJoinRequests(this: DKGAgent,
    contextGraphId: string,
    callerAgentAddress?: string,
  ): Promise<Array<{ agentAddress: string; name?: string; signature: string; timestamp: number; status: string }>> {
    // GH #757 — join-request moderation data is curator-only. Gate the read
    // server-side (the same owner check approve/reject already enforce), so a
    // valid non-curator token can't enumerate another CG's pending requests.
    await this.assertContextGraphOwner(contextGraphId, callerAgentAddress, 'view join requests');
    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const DKG = 'https://dkg.network/ontology#';
    const result = await this.store.query(
      `SELECT ?addr ?name ?sig ?ts ?status WHERE {
        GRAPH <${cgMetaGraph}> {
          ?req a <${DKG}JoinRequest> ;
               <${DKG}agentAddress> ?addr ;
               <${DKG}signature> ?sig ;
               <${DKG}requestTimestamp> ?ts ;
               <${DKG}requestStatus> ?status .
          OPTIONAL { ?req <https://schema.org/name> ?name }
        }
      }`,
    );
    if (result.type !== 'bindings') return [];
    const strip = (v?: string) => v?.replace(/^"|"$/g, '').replace(/"?\^\^.*$/, '') ?? '';
    return result.bindings.map((row) => ({
      agentAddress: strip(row['addr']),
      name: row['name'] ? strip(row['name']) : undefined,
      signature: strip(row['sig']),
      timestamp: parseInt(strip(row['ts']), 10) || 0,
      status: strip(row['status']),
    })).filter((r) => r.status === 'pending');
  }

  /** Internal bounded-queue accounting; does not expose moderation records. */
  async countPendingJoinRequests(this: DKGAgent, contextGraphId: string): Promise<number> {
    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const DKG = 'https://dkg.network/ontology#';
    const result = await this.store.query(
      `SELECT (COUNT(?req) AS ?count) WHERE {
        GRAPH <${cgMetaGraph}> {
          ?req a <${DKG}JoinRequest> ;
               <${DKG}requestStatus> "pending" .
        }
      }`,
    );
    if (result.type !== 'bindings' || result.bindings.length === 0) return 0;
    const raw = result.bindings[0]['count'];
    const match = typeof raw === 'string' ? raw.match(/\d+/) : null;
    return match ? Number(match[0]) : 0;
  }

  /**
   * Approve a pending join request: verify the signature, add the agent
   * to the allowlist, and mark the request as approved.
   */
  async approveJoinRequest(this: DKGAgent, contextGraphId: string, agentAddress: string, callerAgentAddress?: string): Promise<void> {
    const key = requesterJoinStateKey(contextGraphId, agentAddress);
    // A request can come without its agent's key: from an older node, or for an agent whose keys the sender does not hold.
    await this.lookUpRecipientKeyBeforeAdmission(contextGraphId, agentAddress, callerAgentAddress, { ofRequest: true });
    return this.withContextGraphJoinAdmissionLock(contextGraphId, (admissionLockToken) =>
      withCuratorJoinRequestStoreLock(this, key, () =>
        this.commitJoinRequestApproval(
          admissionLockToken,
          contextGraphId,
          agentAddress,
          callerAgentAddress,
        )));
  }

  /** Internal approval body; caller must hold the per-CG admission lock. */
  async commitJoinRequestApproval(
    this: DKGAgent,
    admissionLockToken: ContextGraphJoinAdmissionLockToken,
    contextGraphId: string,
    agentAddress: string,
    callerAgentAddress?: string,
    notifyRequester = true,
  ): Promise<void> {
    const prepared = await this.prepareJoinRequestApproval(
      admissionLockToken,
      contextGraphId,
      agentAddress,
      callerAgentAddress,
    );
    await this.commitPreparedJoinRequestApproval(
      admissionLockToken,
      contextGraphId,
      agentAddress,
      prepared,
      notifyRequester,
    );
  }

  /** Complete every approval preflight without changing membership state. */
  async prepareJoinRequestApproval(
    this: DKGAgent,
    admissionLockToken: ContextGraphJoinAdmissionLockToken,
    contextGraphId: string,
    agentAddress: string,
    callerAgentAddress?: string,
  ): Promise<PreparedContextGraphAgentInviteMutation> {
    this.contextGraphJoinAdmissionLockManager.assertHeld(contextGraphId, admissionLockToken);
    await this.assertContextGraphOwner(contextGraphId, callerAgentAddress, 'manage join requests');
    const delegation = await this.loadPendingJoinDelegation(contextGraphId, agentAddress);
    if (!delegation) {
      throw new Error(`No pending join request found from ${agentAddress}`);
    }
    const requestGeneration = await this.getStoredJoinRequestGeneration(
      contextGraphId,
      agentAddress,
      'pending',
    );
    if (
      !requestGeneration
      || requestGeneration.toLowerCase() !== deriveJoinRequestGeneration(delegation)
    ) {
      throw new Error('Pending join request generation does not match its signed delegation');
    }
    // Re-verify the signed delegation against the CURRENT clock —
    // approval is an authorisation event so the delegation's
    // expiry must still be in force. If the curator took longer than
    // the joiner's `expiresAtMs` to review, the joiner has to re-sign
    // (their UI will surface the now-expired pending request and
    // prompt them); silently promoting an expired delegation into the
    // sync allowlist would defeat the whole point of binding an expiry
    // into the signed payload. The standard `JOIN_DELEGATION_VALIDITY_MS`
    // is 1 year so this is a non-issue in practice.
    verifyAgentDelegation(delegation, {
      expectedScope: joinDelegationScope(this.chain.deploymentId, contextGraphId),
    });

    const meta = await this.getCgMeta(contextGraphId);
    if (meta.revokedAgents.some(
      (address) => address.toLowerCase() === agentAddress.toLowerCase(),
    )) {
      throw new Error(
        `Agent ${agentAddress} is revoked from "${contextGraphId}". Clear the revocation separately before approving a new join request.`,
      );
    }

    // Private membership is unusable without a wallet-verified recipient key:
    // the node could add the member but could never wrap a sender key to it.
    // Preserve public and legacy/unknown-policy moderation behavior.
    if (meta.accessPolicy === 'private') {
      try {
        await resolveWorkspaceAgentRecipientKeys(this.store, agentAddress);
      } catch (error) {
        throw new Error(
          `Cannot approve private join request from ${agentAddress}: `
          + `a verified active encryption key is required (${error instanceof Error ? error.message : String(error)}).`,
        );
      }
    }

    // Every production adapter implements SPARQL UPDATE. Refuse to cross the
    // membership boundary on a custom adapter that cannot atomically replace
    // the moderation status.
    if (typeof this.store.update !== 'function') {
      throw new Error(
        'Join approval requires atomic SPARQL UPDATE support from the configured triple store.',
      );
    }

    return this.prepareInviteAgentToContextGraph(
      admissionLockToken,
      contextGraphId,
      agentAddress,
      callerAgentAddress,
      delegation,
    );
  }

  /** Cross the prepared membership boundary, then durably finish moderation. */
  async commitPreparedJoinRequestApproval(
    this: DKGAgent,
    admissionLockToken: ContextGraphJoinAdmissionLockToken,
    contextGraphId: string,
    agentAddress: string,
    prepared: PreparedContextGraphAgentInviteMutation,
    notifyRequester = true,
  ): Promise<void> {
    this.contextGraphJoinAdmissionLockManager.assertHeld(contextGraphId, admissionLockToken);
    await this.commitPreparedInviteAgentToContextGraph(
      admissionLockToken,
      contextGraphId,
      prepared,
    );
    await this.markJoinRequestApproved(contextGraphId, agentAddress);
    // `insert()` only schedules TripleStore's debounced persistence. Flush the
    // allowlist, delegation, and moderation status as one success boundary so a
    // power loss immediately after the HTTP/P2P ACK cannot erase membership.
    await this.flushJoinApprovalDurably();

    const ctx = createOperationContext('system');
    this.log.info(ctx, `Approved join request from ${agentAddress} for "${contextGraphId}"`);

    // Notify the requester via P2P so they can auto-subscribe
    if (notifyRequester) {
      this.notifyJoinApproval(contextGraphId, agentAddress).catch((err) => {
        this.log.warn(ctx, `Failed to notify ${agentAddress} of approval: ${err instanceof Error ? err.message : err}`);
      });
    }
  }

  /** Complete the moderation side of an approval; safe to repeat after retry. */
  async markJoinRequestApproved(this: DKGAgent, contextGraphId: string, agentAddress: string): Promise<void> {
    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const requestUri = `did:dkg:join-request:${contextGraphId}:${agentAddress.toLowerCase()}`;
    const requestStatus = 'https://dkg.network/ontology#requestStatus';
    const decisionTimestamp = 'https://dkg.network/ontology#decisionTimestamp';
    const decidedAt = Date.now();
    if (typeof this.store.update !== 'function') {
      throw new Error(
        'Join approval requires atomic SPARQL UPDATE support from the configured triple store.',
      );
    }
    // Status and retention ordering must cross the terminal boundary together.
    await this.store.update(`
      DELETE { GRAPH <${cgMetaGraph}> {
        <${requestUri}> <${requestStatus}> ?oldStatus .
        <${requestUri}> <${decisionTimestamp}> ?oldDecisionTimestamp .
      } }
      INSERT { GRAPH <${cgMetaGraph}> {
        <${requestUri}> <${requestStatus}> "approved" .
        <${requestUri}> <${decisionTimestamp}> "${decidedAt}" .
      } }
      WHERE  {
        OPTIONAL { GRAPH <${cgMetaGraph}> { <${requestUri}> <${requestStatus}> ?oldStatus . } }
        OPTIONAL { GRAPH <${cgMetaGraph}> { <${requestUri}> <${decisionTimestamp}> ?oldDecisionTimestamp . } }
      }
    `, { touchedGraphs: [cgMetaGraph], writtenGraphs: [cgMetaGraph], source: 'join-approval-status' });
    await this.pruneTerminalJoinRequestHistory(contextGraphId);
  }

  /** Keep curator/requester moderation state bounded without risking the decision path. */
  async pruneTerminalJoinRequestHistory(this: DKGAgent, contextGraphId: string): Promise<void> {
    try {
      const pruned = await pruneTerminalJoinRequestRecords(this.store, contextGraphId);
      if (pruned > 0) {
        this.log.info(
          createOperationContext('system'),
          `Pruned ${pruned} terminal join-request record(s) for "${contextGraphId}"`,
        );
      }
    } catch (error) {
      // Retention is resource hygiene, not part of the authorization commit.
      // Keep the terminal decision durable and retry pruning on the next one.
      this.log.warn(
        createOperationContext('system'),
        `Could not prune terminal join-request records for "${contextGraphId}": ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * Send a P2P notification to the approved agent so their node
   * automatically retries the subscription.
   *
   * Delivers the message ONLY to the requester's peer, resolved via the
   * local agent registry. The earlier implementation broadcast to every
   * connected peer and relied on each recipient's handler to filter by
   * `agentAddress`. That leaked membership information for curated
   * context graphs: every peer on the P2P network learned that
   * `agentAddress` had just been invited to `contextGraphId`, which is
   * exactly the metadata a curated CG is supposed to hide.
   *
   * If the requester isn't in the local registry we fall back to a
   * best-effort dial through their relay address when available. We do
   * NOT broadcast in any case — the invitee will re-learn on their next
   * subscribe attempt if the direct notification fails.
   */
  public async notifyJoinApproval(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    requestGeneration?: string,
  ): Promise<void> {
    const resolvedGeneration = requestGeneration ?? await this.getStoredJoinRequestGeneration(
      contextGraphId,
      agentAddress,
      'approved',
    );
    if (!resolvedGeneration) {
      throw new Error(`Cannot notify join approval without a valid request generation`);
    }
    // The outbox replays these bytes verbatim, so a binding missing here is
    // missing for good; this read is admitted even while the circuit is open.
    const curatorBinding = await this.readRfc64CurrentCuratorAuthorityBindingV1(
      contextGraphId,
      { admitWhileOpen: true },
    ).catch(() => null);
    const payload = joinApprovalPayload(
      this, contextGraphId, agentAddress, resolvedGeneration, curatorBinding,
    );
    const result = await this.deliverPrivateJoinNotification(
      contextGraphId,
      agentAddress,
      resolvedGeneration,
      payload,
      'join-approval',
    );
    if (result.delivered) {
      // The requester can join over an already-open P2P connection. Its
      // connect-time catalog replay then predates the private roster update,
      // and the cold requester cannot pull a head until it knows the new
      // policy digest. Refresh after the durable approval and push only this
      // graph's current head to the exact peer that received the approval.
      // Bounded retries cover an overlapping authority composition that was
      // revision-fenced during admission; transport still checks the current
      // policy and roster before sending any private head.
      if (
        result.peerId
        && result.peerId !== this.peerId
        && this.resolveRfc64CatalogServingAuthorityV1(contextGraphId).track2Enabled
      ) {
        for (const delayMs of [0, 250, 1_000]) {
          if (delayMs > 0) {
            await new Promise<void>((resolve) => { setTimeout(resolve, delayMs); });
          }
          try {
            await this.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId);
            if (await this.reannounceRfc64CatalogAfterJoinApprovalV1(
              contextGraphId,
              agentAddress,
              result.peerId,
            )) return;
          } catch {
            // The approval remains durable. The next bounded attempt can
            // observe the current authority generation.
          }
        }
        this.log.warn(
          createOperationContext('system'),
          `RFC-64 catalog replay remains pending after join approval for "${contextGraphId}"`,
        );
        this.scheduleRfc64CatalogAfterJoinApprovalRetryV1(
          contextGraphId,
          agentAddress,
          result.peerId,
        );
      }
      return;
    }
    // rc.9 PR-10: the substrate outbox already holds the queued send
    // (deliverPrivateJoinNotification → messenger.sendReliable enqueues
    // on failure). All we do here is log the transport failure for
    // operator visibility. The substrate's periodic tick is the only automatic
    // retry trigger and will drive delivery once the persisted backoff is due.
    const ctx = createOperationContext('system');
    this.log.warn(
      ctx,
      `join-approval for "${contextGraphId}" → ${agentAddress} not delivered now ` +
        `(error=${result.error ?? 'unknown'}). Curator-local state is correct; ` +
        `substrate outbox holds the queued send and will retry on its backoff ladder.`,
    );
  }

  /**
   * Re-fire the `join-approved` P2P notification for a previously-approved
   * agent. Idempotent and safe to call multiple times; only the most recent
   * delivery state matters.
   *
   * Used by:
   *   * The substrate's periodic outbox tick, transparent to this call
   *     (rc.9 PR-10).
   *   * The operator-facing route `POST /api/context-graph/{id}/redeliver-approval`,
   *     which lets an operator (or peer agent via the chat MCP) re-poke
   *     the curator when the automated retry isn't fast enough.
   *
   * Returns delivery details so the caller can surface them in HTTP
   * responses / MCP tool output. Throws on caller errors (no approval row,
   * malformed agent address) so the route handler can return a 4xx.
   */
  async redeliverJoinApproval(this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    _callerAgentAddress?: string,
  ): Promise<{
    delivered: boolean;
    peerId: string | null;
    attempts: number;
    error: string | null;
  }> {
    const ethAddrRe = /^0x[0-9a-fA-F]{40}$/;
    if (!ethAddrRe.test(agentAddress)) {
      throw new Error(`Invalid Ethereum address: "${agentAddress}".`);
    }
    const status = await this.getJoinRequestStatus(contextGraphId, agentAddress);
    if (status !== 'approved') {
      // We deliberately don't accept `pending` here. A pending request
      // means the curator hasn't actually approved — re-firing a
      // join-approved notification in that state would be a protocol
      // violation. The caller should go through approveJoinRequest.
      throw new Error(
        `Cannot redeliver join-approval for "${contextGraphId}" → ${agentAddress}: ` +
          `request status is "${status ?? 'none'}", expected "approved". ` +
          `Approve the request first (or have the joiner re-submit if there is no record).`,
      );
    }
    const requestGeneration = await this.getStoredJoinRequestGeneration(
      contextGraphId,
      agentAddress,
      'approved',
    );
    if (!requestGeneration) {
      throw new Error(
        `Cannot redeliver join-approval for "${contextGraphId}" → ${agentAddress}: ` +
          `approved request has no valid generation; ask the joiner to re-submit.`,
      );
    }
    // The outbox replays these bytes verbatim, so a binding missing here is
    // missing for good; this read is admitted even while the circuit is open.
    const curatorBinding = await this.readRfc64CurrentCuratorAuthorityBindingV1(
      contextGraphId,
      { admitWhileOpen: true },
    ).catch(() => null);
    const payload = joinApprovalPayload(
      this, contextGraphId, agentAddress, requestGeneration, curatorBinding,
    );
    const result = await this.deliverPrivateJoinNotification(
      contextGraphId,
      agentAddress,
      requestGeneration,
      payload,
      'join-approval',
    );
    // rc.9 PR-10: attempts counter is no longer tracked at the agent
    // layer (substrate outbox owns retry bookkeeping per messageId).
    // Operators interested in retry depth can read it from the
    // substrate diagnostic surface that PR-12 adds. Until then we
    // surface a flat attempts=1 for delivered / 0 for queued so the
    // operator UI keeps rendering without code changes; the
    // delivered/error pair is the source of truth.
    if (result.delivered) {
      return {
        delivered: true,
        peerId: result.peerId,
        attempts: 1,
        error: null,
      };
    }
    return {
      delivered: false,
      peerId: result.peerId,
      attempts: 0,
      error: result.error,
    };
  }

  /**
   * Read the `requestStatus` of a join request. Returns `'pending' |
   * 'approved' | 'rejected'` or `null` if no row exists. Used by
   * `redeliverJoinApproval` to validate the operator-driven re-fire
   * path; not exported as a public method to avoid leaking the raw
   * status string into other code paths (the dedicated `loadPending…`
   * / `redeliver…` helpers are the supported API).
   */
  async getJoinRequestStatus(this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
  ): Promise<'pending' | 'approved' | 'rejected' | null> {
    const requesterState = await this.readRequesterJoinRequestState(contextGraphId, agentAddress);
    if (requesterState) return requesterState.status;

    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const requestUri = `did:dkg:join-request:${contextGraphId}:${agentAddress.toLowerCase()}`;
    const DKG = 'https://dkg.network/ontology#';
    const result = await this.store.query(
      `SELECT ?status WHERE {
        GRAPH <${cgMetaGraph}> {
          <${requestUri}> <${DKG}requestStatus> ?status .
        }
      } LIMIT 1`,
    );
    if (result.type !== 'bindings' || result.bindings.length === 0) return null;
    const raw = result.bindings[0]['status'];
    if (typeof raw !== 'string') return null;
    const stripped = raw.replace(/^"|"$/g, '').replace(/"?\^\^.*$/, '');
    if (stripped === 'pending' || stripped === 'approved' || stripped === 'rejected') {
      return stripped;
    }
    return null;
  }

  /**
   * Persist the requester-side result of an authenticated curator decision.
   *
   * Curator moderation rows are intentionally redacted from private-CG meta
   * sync, so the requester must not depend on those rows arriving over the
   * wire. Store only the final status under the same join-request subject;
   * sync responders redact that subject prefix, keeping this decision local.
   */
  async recordLocalJoinRequestDecision(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    status: 'approved' | 'rejected',
  ): Promise<void> {
    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const requestUri = `did:dkg:join-request:${contextGraphId}:${agentAddress.toLowerCase()}`;
    const requestStatus = 'https://dkg.network/ontology#requestStatus';
    const decisionTimestamp = 'https://dkg.network/ontology#decisionTimestamp';
    const decidedAt = Date.now();

    if (typeof this.store.update === 'function') {
      await this.store.update(`
        DELETE { GRAPH <${cgMetaGraph}> {
          <${requestUri}> <${requestStatus}> ?oldStatus .
          <${requestUri}> <${decisionTimestamp}> ?oldDecisionTimestamp .
        } }
        INSERT { GRAPH <${cgMetaGraph}> {
          <${requestUri}> <${requestStatus}> "${status}" .
          <${requestUri}> <${decisionTimestamp}> "${decidedAt}" .
        } }
        WHERE  {
          OPTIONAL { GRAPH <${cgMetaGraph}> { <${requestUri}> <${requestStatus}> ?oldStatus . } }
          OPTIONAL { GRAPH <${cgMetaGraph}> { <${requestUri}> <${decisionTimestamp}> ?oldDecisionTimestamp . } }
        }
      `, { touchedGraphs: [cgMetaGraph], writtenGraphs: [cgMetaGraph], source: `local-join-${status}-status` });
    } else {
      // Compatibility fallback for custom stores without SPARQL UPDATE.
      // The curator remains authoritative if a crash lands between these two
      // mutations, and an approval can be redelivered to repair local state.
      await deleteByPatternWithoutCount(this.store, {
        graph: cgMetaGraph,
        subject: requestUri,
        predicate: requestStatus,
      });
      await deleteByPatternWithoutCount(this.store, {
        graph: cgMetaGraph,
        subject: requestUri,
        predicate: decisionTimestamp,
      });
      await this.store.insert([
        {
          subject: requestUri,
          predicate: requestStatus,
          object: `"${status}"`,
          graph: cgMetaGraph,
        },
        {
          subject: requestUri,
          predicate: decisionTimestamp,
          object: `"${decidedAt}"`,
          graph: cgMetaGraph,
        },
      ]);
    }

    await this.pruneTerminalJoinRequestHistory(contextGraphId);
    // Embedded stores debounce disk persistence. Do not ACK the curator until
    // the local decision survives a requester restart.
    await this.store.flush?.();
  }

  /** True when the moderation entity exists even if its status write was interrupted. */
  async hasJoinRequestRecord(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
  ): Promise<boolean> {
    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const requestUri = `did:dkg:join-request:${contextGraphId}:${agentAddress.toLowerCase()}`;
    const DKG = 'https://dkg.network/ontology#';
    const RDF_TYPE = 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type';
    const result = await this.store.query(
      `SELECT ?type WHERE {
        GRAPH <${cgMetaGraph}> {
          <${requestUri}> <${RDF_TYPE}> ?type .
          FILTER(?type = <${DKG}JoinRequest>)
        }
      } LIMIT 1`,
    );
    return result.type === 'bindings' && result.bindings.length > 0;
  }

  /**
   * Join approvals that wait in the messenger's outbox, of the graphs whose
   * join requests the caller may list ({@link listPendingJoinRequests}).
   */
  async listPendingJoinApprovalRetries(
    this: DKGAgent,
    callerAgentAddress?: string,
  ): Promise<JoinApprovalRetryEntry[]> {
    const own = new Map<string, boolean>();
    const entries: JoinApprovalRetryEntry[] = [];
    for (const entry of this.messenger ? listQueuedJoinApprovals(this.messenger) : []) {
      let isOwn = own.get(entry.contextGraphId);
      if (isOwn === undefined) {
        const owner = await this.getContextGraphOwner(entry.contextGraphId);
        isOwn = owner !== null && this.isCallerOrNodeOwner(owner, callerAgentAddress);
        own.set(entry.contextGraphId, isOwn);
      }
      if (isOwn) entries.push(entry);
    }
    return entries;
  }

  /**
   * Periodic tick: walk the retry queue and fire `redeliverJoinApproval`
   * for every entry whose `nextAttemptAt` has passed. Also evicts
   * entries past their max age (24h since first failure by default).
   * Failures re-enqueue with longer backoffs; successes clear the entry.
   * Errors thrown by `redeliverJoinApproval` (e.g. the row went away
   * because the curator manually cleaned it up) are caught and the
   * entry is dropped to prevent the tick from spinning on a permanently
   * unrecoverable target.
   */
  // rc.9 PR-10: processJoinApprovalRetryQueueTick +
  // processJoinApprovalRetryQueueOnConnect deleted. The substrate's
  // Messenger.processOutboxTick covers /dkg/10.0.2/join-request
  // automatically (same as chat in
  // PR-3), so the two dedicated processors are obsolete. Operator
  // re-fire route POST /api/context-graph/{id}/redeliver-approval is
  // unchanged — it still calls redeliverJoinApproval which now
  // simply re-issues the substrate send.

  /**
   * Re-attempt delivery of a single chat outbox entry from the periodic
   * scheduler. Returns the entry's current state so the caller can
   * decide what to log.
   *
   * Goes through `messageHandler.sendChat` directly (bypassing
   * `DKGAgent.sendChat`) so a successful retry doesn't recursively
   * re-enqueue or re-mint a fresh `messageId` — the outbox owns the
   * messageId for the lifetime of the entry.
   */
  /**
   * "Reverse-path peerStore enrichment" — when an inbound circuit-relay
   * connection from peer P via relay R opens, echo the inbound circuit
   * back as an outbound multiaddr for P (`<R>/p2p-circuit/p2p/<P>`)
   * and merge it into the local peerStore.
   *
   * The Miles↔Lex May 2026 6h soak postmortem identified the "Window D"
   * class: an inbound circuit connection from P was open and live, but
   * every `libp2p.dialProtocol(P, ...)` retry on our side failed with
   * "The dial request has no valid addresses for peer" for several
   * minutes. Reverse-path enrichment ensures the next scheduled retry sees a
   * usable address without letting connection churn bypass persisted backoff.
   *
   * The clean fix would be inside libp2p (`dialProtocol` should reuse
   * an existing open connection of any direction — see PR 5 in the
   * postmortem follow-up plan), but until that lands, populating
   * peerStore from the inbound circuit's address gives the dialer
   * something to find on the next scheduled attempt.
   *
   * Public so a unit test can exercise it directly without standing up
   * a full libp2p network (the listener that calls it is registered
   * inside the giant `start()` method and is not easily mockable
   * end-to-end).
   *
   * Guarantees:
   * - Direct connections are a no-op (nothing to enrich — the dialer
   *   already has the address it used to open the connection).
   * - Outbound connections are a no-op (peerStore was already
   *   populated to make the dial; re-merging the same address is
   *   harmless but pointless).
   * - Throws are swallowed by the caller's `.catch()` — the
   *   `connection:open` listener must never propagate exceptions.
   * - Merging an address libp2p already knows about is a no-op
   *   (`peerStore.merge` dedupes internally).
   *
   * Trade-off (referenced from `docs/archive/UPSTREAM_ISSUE_DRAFT.md`):
   * `peerStore.merge` can wake the connection manager to dial direct,
   * which has been observed to disrupt streams mid-negotiation. We're
   * NOT in mid-negotiation here (the call runs from
   * `connection:open`, not from inside `newStream`), and the address
   * we're merging IS the same relay path that the inbound connection
   * already uses — so the worst case is the CM redundantly dialing
   * out through R, which is exactly what we want.
   */
  async enrichPeerStoreFromInboundCircuit(this: DKGAgent, connection: PeerSyncConnection): Promise<void> {
    if (connection.direction !== 'inbound') return;
    const remoteStr = connection.remoteAddr?.toString();
    if (!remoteStr) return;
    const circIdx = remoteStr.indexOf('/p2p-circuit');
    if (circIdx < 0) return;

    const remotePeer = connection.remotePeer.toString();
    if (remotePeer === this.node.libp2p.peerId.toString()) return;

    // Reverse-path multiaddr: take the relay prefix up to (but not
    // including) the `/p2p-circuit` segment, append the canonical
    // `/p2p-circuit/p2p/<P>` suffix. Works whether the inbound
    // remoteAddr ends at `/p2p-circuit` (the typical listener-side
    // shape) OR already includes a trailing `/p2p/<self>` (defensive
    // — older libp2p versions and some test transports surface the
    // explicit-destination shape). Slicing on the FIRST occurrence
    // of `/p2p-circuit` is correct either way.
    const relayPrefix = remoteStr.slice(0, circIdx);
    const reverseAddrStr = `${relayPrefix}/p2p-circuit/p2p/${remotePeer}`;

    const { peerIdFromString } = await import('@libp2p/peer-id');
    const { multiaddr } = await import('@multiformats/multiaddr');
    const pid = peerIdFromString(remotePeer);
    const reverseAddr = multiaddr(reverseAddrStr);
    await this.node.libp2p.peerStore.merge(pid, { multiaddrs: [reverseAddr] });
  }

  /**
   * Reject a pending join request.
   */
  async rejectJoinRequest(this: DKGAgent, contextGraphId: string, agentAddress: string, callerAgentAddress?: string): Promise<void> {
    const key = requesterJoinStateKey(contextGraphId, agentAddress);
    return this.withContextGraphJoinAdmissionLock(contextGraphId, (admissionLockToken) =>
      withCuratorJoinRequestStoreLock(this, key, () =>
        this.commitJoinRequestRejection(
          admissionLockToken,
          contextGraphId,
          agentAddress,
          callerAgentAddress,
        )));
  }

  /** Internal rejection body; caller must hold the per-CG admission lock. */
  async commitJoinRequestRejection(
    this: DKGAgent,
    admissionLockToken: ContextGraphJoinAdmissionLockToken,
    contextGraphId: string,
    agentAddress: string,
    callerAgentAddress?: string,
  ): Promise<void> {
    this.contextGraphJoinAdmissionLockManager.assertHeld(contextGraphId, admissionLockToken);
    // SECURITY (G1): reject is a curator-only ACL decision. Previously this
    // method had NO owner check while `approveJoinRequest` was gated (via
    // `inviteAgentToContextGraph` → `assertCallerIsOwner`), so any local-token
    // caller could reject a pending request — and the route only ran the
    // write preflight (CG-exists/locally-writable), not a curator check.
    // Mirror the approve path: assert the caller is the CG owner/curator
    // BEFORE mutating state or notifying the joiner. Throws "Only the context
    // graph curator can …" (403 at the route) for a non-curator.
    await this.assertContextGraphOwner(contextGraphId, callerAgentAddress, 'manage join requests');

    const cgMetaGraph = contextGraphMetaGraphUri(contextGraphId);
    const requestUri = `did:dkg:join-request:${contextGraphId}:${agentAddress.toLowerCase()}`;
    const DKG = 'https://dkg.network/ontology#';
    const delegation = await this.loadPendingJoinDelegation(contextGraphId, agentAddress);
    if (!delegation) {
      throw new Error(`No pending join request found from ${agentAddress}`);
    }
    const requestGeneration = await this.getStoredJoinRequestGeneration(
      contextGraphId,
      agentAddress,
      'pending',
    );
    if (
      !requestGeneration
      || requestGeneration.toLowerCase() !== deriveJoinRequestGeneration(delegation)
    ) {
      throw new Error('Pending join request generation does not match its signed delegation');
    }
    const requestStatus = `${DKG}requestStatus`;
    const decisionTimestamp = `${DKG}decisionTimestamp`;
    const decidedAt = Date.now();
    if (typeof this.store.update !== 'function') {
      throw new Error(
        'Join rejection requires atomic SPARQL UPDATE support from the configured triple store.',
      );
    }
    await this.store.update(`
      DELETE { GRAPH <${cgMetaGraph}> {
        <${requestUri}> <${requestStatus}> ?oldStatus .
        <${requestUri}> <${decisionTimestamp}> ?oldDecisionTimestamp .
      } }
      INSERT { GRAPH <${cgMetaGraph}> {
        <${requestUri}> <${requestStatus}> "rejected" .
        <${requestUri}> <${decisionTimestamp}> "${decidedAt}" .
      } }
      WHERE  {
        OPTIONAL { GRAPH <${cgMetaGraph}> { <${requestUri}> <${requestStatus}> ?oldStatus . } }
        OPTIONAL { GRAPH <${cgMetaGraph}> { <${requestUri}> <${decisionTimestamp}> ?oldDecisionTimestamp . } }
      }
    `, { touchedGraphs: [cgMetaGraph], writtenGraphs: [cgMetaGraph], source: 'join-rejected' });
    await this.pruneTerminalJoinRequestHistory(contextGraphId);
    this.upsertContextGraphMember({
      contextGraphId,
      principalType: 'agent',
      principalId: agentAddress,
      role: 'requester',
      status: 'removed',
      source: 'join-rejected',
    });

    const ctx = createOperationContext('system');
    this.log.info(ctx, `Rejected join request from ${agentAddress} for "${contextGraphId}"`);

    // Notify the requester via P2P so their UI can flip from the stale
    // "Join request sent, awaiting approval" state to a clear denied
    // state. Non-fatal: if the invitee is unreachable they'll just
    // re-learn on their next subscribe attempt.
    this.notifyJoinRejection(contextGraphId, agentAddress, requestGeneration).catch((err) => {
      this.log.warn(ctx, `Failed to notify ${agentAddress} of rejection: ${err instanceof Error ? err.message : err}`);
    });
  }

  /**
   * Send a P2P notification to the rejected agent. Same privacy model
   * as `notifyJoinApproval` — delivered only to the rejectee's peer,
   * never broadcast. See that method's doc comment for rationale.
   */
  async notifyJoinRejection(
    this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    requestGeneration?: string,
  ): Promise<void> {
    const resolvedGeneration = requestGeneration ?? await this.getStoredJoinRequestGeneration(
      contextGraphId,
      agentAddress,
      'rejected',
    );
    if (!resolvedGeneration) {
      throw new Error(`Cannot notify join rejection without a valid request generation`);
    }
    const payload = JSON.stringify({
      type: 'join-rejected',
      contextGraphId,
      agentAddress,
      requestGeneration: resolvedGeneration,
    });
    // Discard the result object — rejection deliveries don't enter the
    // retry queue. The semantics are intentionally weaker than approval:
    // if the rejection notification is lost the joiner observes silence,
    // which they'll already treat as "still pending" and either re-poll
    // or eventually time out. That's a much milder failure than a lost
    // approval (which leaves a sync-blocked invitee with no recovery path).
    await this.deliverPrivateJoinNotification(
      contextGraphId,
      agentAddress,
      resolvedGeneration,
      payload,
      'join-rejection',
    );
  }

  /**
   * Resolve the target agent's peer ID and send the payload only to that
   * peer. Never broadcasts — leaking a curated CG's membership to every
   * peer on the network is a real privacy violation, and dropping the
   * notification is a far milder failure (the invitee relearns on next
   * subscribe).
   *
   * Two resolution sources, in order:
   *
   *   1. `joinRequestOriginPeers` — the peer that actually delivered the
   *      original join request over P2P. Set by the handler at register
   *      time and persists for the curator's process lifetime. This
   *      avoids a regression from the old broadcast implementation: the
   *      requester may reach us via P2P before their agent profile is
   *      indexed locally, so relying on `findAgents()` alone would drop
   *      every approval/rejection until registry replication catches up.
   *   2. `discovery.findAgents()` fallback for the case where the
   *      curator restarted between receiving the request and acting on
   *      it (and thus lost the in-memory peer mapping).
   *
   * @returns void (logged success/failure; callers treat this as
   *          fire-and-forget)
   */
  async deliverPrivateJoinNotification(this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    requestGeneration: string,
    payload: string | ((targetPeerId: string) => string),
    label: 'join-approval' | 'join-rejection',
  ): Promise<{ delivered: boolean; peerId: string | null; error: string | null }> {
    const ctx = createOperationContext('system');
    const addrLower = agentAddress.toLowerCase();

    let targetPeerId: string | null = null;

    // Preferred source: the peer that actually delivered the join
    // request. This is always correct for the common flow and doesn't
    // depend on registry replication timing.
    const originKey = this.joinRequestTrackingKey(
      contextGraphId,
      addrLower,
      requestGeneration,
    );
    const rememberedPeerId = this.joinRequestOriginPeers.get(originKey);
    if (rememberedPeerId) {
      targetPeerId = rememberedPeerId;
    }

    // Always consult the registry when we either had no remembered peer
    // OR we have one but no live connection to it right now. This fixes
    // two related regressions:
    //
    //   * If the requester disconnected between submitting the request
    //     and the curator acting on it, with only the remembered-peer
    //     path we'd have no relay address to redial and the
    //     notification would be silently dropped even though the
    //     registry knows exactly how to reach them.
    //   * If the requester reconnected with a brand-new peer ID (e.g.
    //     ephemeral peer IDs, node restart on a volatile host), the
    //     remembered ID is now stale. Sending to a dead peer ID just
    //     times out; the registry's current peer ID is authoritative.
    //
    // So when the remembered peer isn't connected, we REPLACE it with
    // the registry's current peer ID (not just supplement it with a
    // relay hint), which is what Codex N25 asks for. Registry lookup is
    // cheap (local graph query).
    const rememberedIsConnected = rememberedPeerId
      ? this.node.libp2p
          .getConnections()
          .some((c) => c.remotePeer.toString() === rememberedPeerId)
      : false;
    if (!targetPeerId || !rememberedIsConnected) {
      try {
        const agents = await this.discovery.findAgents();
        const match = agents.find((a) => a.agentAddress?.toLowerCase() === addrLower);
        if (match) {
          // Take the registry's peer ID whenever we don't have a live
          // connection to the remembered one — it may be fresher.
          targetPeerId = match.peerId;
        }
      } catch {
        // Registry unavailable — we'll just skip delivery below if we
        // also have no live connection to the remembered peer.
      }
    }

    if (!targetPeerId) {
      const errMsg = `no origin peer remembered and agent not in local registry`;
      this.log.warn(
        ctx,
        `Cannot deliver ${label} for "${contextGraphId}" to ${agentAddress} — ${errMsg}. ` +
          `Dropping notification (invitee will re-learn on next subscribe).`,
      );
      return { delivered: false, peerId: null, error: errMsg };
    }

    if (targetPeerId === this.peerId) {
      this.log.info(ctx, `Skipping ${label} to ${agentAddress}: target is this node`);
      // Self-loopback "delivery" is treated as success — there is no peer to
      // retry against and the local state is authoritative anyway.
      return { delivered: true, peerId: targetPeerId, error: null };
    }

    try {
      // Resolve the exact recipient before encoding the approval. The outbox
      // then persists these final bytes unchanged across later retries.
      const payloadBytes = new TextEncoder().encode(
        typeof payload === 'function' ? payload(targetPeerId) : payload,
      );
      // rc.9 PR-10: send via the Universal Messenger substrate. If
      // the substrate can't deliver synchronously it enqueues into
      // the SQLite outbox and retries in the background — this
      // replaces the deleted in-memory JoinApprovalRetryQueue. Note
      // queued counts as "not delivered now" so the caller can log
      // the failure; the substrate keeps trying behind the scenes.
      const sentAt = Date.now();
      const sendResult = await this.messenger.sendReliable(
        targetPeerId,
        PROTOCOL_JOIN_REQUEST,
        payloadBytes,
        { timeoutMs: JOIN_REQUEST_SEND_TIMEOUT_MS },
      );
      if (!sendResult.delivered) {
        this.log.warn(
          ctx,
          `${label} for "${contextGraphId}" to ${agentAddress} (${targetPeerId}) ` +
          `queued in substrate outbox: ${sendResult.error}. ` +
          `Substrate will retry on its persisted backoff schedule.`,
        );
        return { delivered: false, peerId: targetPeerId, error: sendResult.error };
      }
      this.log.info(ctx, `Delivered ${label} for "${contextGraphId}" to ${agentAddress} (${targetPeerId})`);
      // The join request is finalised now — forget the origin peer so
      // the map doesn't grow unbounded over the curator's lifetime.
      this.joinRequestOriginPeers.delete(originKey);
      noteJoinMessageDelivered(this.messenger, payloadBytes, sentAt);
      return { delivered: true, peerId: targetPeerId, error: null };
    } catch (err) {
      const errMsg = err instanceof Error ? err.message : String(err);
      this.log.warn(
        ctx,
        `Could not deliver ${label} for "${contextGraphId}" to ${agentAddress} (${targetPeerId}): ${errMsg}`,
      );
      return { delivered: false, peerId: targetPeerId, error: errMsg };
    }
  }

  /**
   * Forward a signed join request to the curator via P2P.
   *
   * Delivery is only to the explicit `curatorPeerId` carried in the V10
   * invite. A signed join credential contains the private CG identifier and
   * agent metadata; broadcasting it to unrelated peers after a targeted
   * transport failure is both useless (non-curators do not relay it) and a
   * privacy leak. The reliable messenger owns retries to the exact curator.
   *
   * The explicit curator is persisted with the requester generation before
   * transport begins, closing both the immediate-decision race and the
   * requester-restart gap. `joinRequestAcceptedBy` remains a compatibility
   * cache for accepted or durably queued deliveries.
   *
   * Returns the number of peers that accepted the request. `refusal` is the reason
   * the peer asked gave for not accepting it; it is absent when that peer was not reached.
   */
  async forwardJoinRequest(this: DKGAgent,
    contextGraphId: string,
    delegation: SignedAgentDelegation,
    agentName: string | undefined,
    curatorPeerId: string,
    options: { reRequest?: boolean } = {},
  ): Promise<JoinRequestDelivery> {
    if (!curatorPeerId) {
      // Required: V10 invites carry the curator's libp2p peer-id
      // (`<cgId>\n<peerId>`). Without it we can't authenticate the
      // returning `join-approved` / `join-rejected` notification —
      // caching arbitrary broadcast acceptors as trusted decision
      // senders is a security hole (any peer that ack'd the broadcast
      // could later forge a decision message). Fail fast at the entry
      // point with a clear error so the UI can surface it to the user.
      throw new Error(
        `forwardJoinRequest requires curatorPeerId. ` +
        `The invite code must include the curator's peer id (V10 format: "<cgId>\\n<peerId>"). ` +
        `Ask the curator to share an updated invite code.`,
      );
    }
    const asking = this.userAsksForGraph(contextGraphId, delegation.agentAddress);
    const key = requesterJoinStateKey(contextGraphId, delegation.agentAddress);
    const delivery = await withRequesterJoinForwardLock(this, key, async () => {
      // The state it replaces, and goes back to when it is refused, is never an approval that may not be stored.
      const start = await withJoinApprovalLock(this, key, async () => (options.reRequest === true ? undefined
        : await answerJoinFromHeldApproval(this, contextGraphId, delegation.agentAddress, curatorPeerId))
        ?? this.startJoinRequest(contextGraphId, delegation, curatorPeerId, manualJoinRequest, asking));
      if (!('kind' in start)) return start;
      // Metadata that cannot be read counts as missing: nobody is told that the graph is ready before that is certain.
      return manualJoinRequestResult(await this.deliverJoinRequest(contextGraphId, agentName, curatorPeerId, start), () => (
        readApprovedMemberMetadataPending(this, contextGraphId, delegation.agentAddress).then((pending) => pending !== undefined, () => true)));
    }).finally(asking.isMade);
    // Unless it was taken back. Who is told that the request went out, and no more, can count on it, also after a crash.
    const wishNotStored = await asking.keep();
    return wishNotStored === undefined ? delivery : { ...delivery, wishNotStored };
  }

  /**
   * The same for a request the node signs and sends by itself, for a
   * subscription. It is not sent once the curator has decided on the one before
   * it, nor once `isNext` says no: the user may have asked for an agent since the
   * node chose this one, and that agent then stays the graph's. `isWanted` is
   * asked right before it goes out, because the curator's node may have to be
   * dialled first. For a request of the user's it doesn't tell on its own: they
   * may have left the graph since, and the node subscribed it by itself.
   */
  async forwardAutomaticJoinRequest(this: DKGAgent,
    contextGraphId: string,
    agentAddress: string,
    curatorPeerId: string,
    automatic: AutomaticJoinRequest,
  ): Promise<AutomaticJoinRequestResult> {
    const key = requesterJoinStateKey(contextGraphId, agentAddress);
    return withRequesterJoinForwardLock(this, key, async () => {
      const start = await withJoinApprovalLock(this, key, async () => {
        const held = await answerJoinFromHeldApproval(this, contextGraphId, agentAddress, curatorPeerId);
        if (held !== undefined) return automaticJoinRequestResult(held);
        const delegation = await this.signOpenJoinRequest(contextGraphId, agentAddress);
        return this.startJoinRequest(contextGraphId, delegation, curatorPeerId, automaticJoinRequest(automatic.isNext));
      });
      if (start.kind !== 'started') return start;
      const ofUser = start.previous !== null && start.previous.origin !== 'automatic';
      let hasLeft = false;
      const delivery = await this.deliverJoinRequest(
        contextGraphId, this.localAgents.get(agentAddress)?.name, curatorPeerId, start, () => {
          hasLeft = ofUser && this.knownGraphLeft(contextGraphId) === true;
          return !hasLeft && automatic.isWanted();
        },
      );
      return hasLeft ? { kind: 'left' } : automaticJoinRequestResult(delivery);
    });
  }

  /**
   * An agent's open request, signed again as it was. It keeps its generation, so
   * the curator's decision on it counts whichever copy arrives first, and one
   * that is decided is not opened again. Otherwise a new request, which goes on
   * record only where none is open (`automaticJoinRequest`). The caller
   * holds the forward lock, so no other request comes between.
   */
  private async signOpenJoinRequest(this: DKGAgent,
    contextGraphId: string, agentAddress: string,
  ): Promise<SignedAgentDelegation> {
    const issuedAtMs = (await this.readRequesterJoinRequestState(contextGraphId, agentAddress))?.issuedAtMs;
    const expired = issuedAtMs === undefined || Date.now() >= issuedAtMs + JOIN_DELEGATION_VALIDITY_MS;
    return this.signJoinRequest(contextGraphId, agentAddress, expired ? undefined : issuedAtMs);
  }

  /**
   * Put a request on record and remember its agent for the graph. The graph's
   * lock is held around both, so that a request of another agent comes before
   * or after the two. The caller holds the lock of the agent's approval, and
   * neither of them while the request goes out.
   */
  private startJoinRequest<Dropped extends AutomaticJoinRequestDropped>(this: DKGAgent,
    contextGraphId: string, delegation: SignedAgentDelegation, curatorPeerId: string, rule: JoinRequestRule<Dropped>, asking?: UserGraphRequest,
  ): Promise<StartedJoinRequest | Dropped> {
    const { agentAddress, issuedAtMs } = delegation;
    return withRequesterJoinGraphLock(this, this.joinLockKeyOfGraph(contextGraphId), async () => {
      const recorded = await this.setRequesterJoinRequestPending(
        contextGraphId, agentAddress, deriveJoinRequestGeneration(delegation), curatorPeerId, issuedAtMs, rule, asking,
      );
      if (recorded.kind !== 'started') return recorded;
      return { ...recorded, delegation, asking, forgetIntent: await this.rememberJoinIntent(contextGraphId, agentAddress, recorded.previous) };
    });
  }

  /**
   * The answer to a request says that the curator rejected it, before it was sent
   * again. Resolves what is on record for the request now: another node of the
   * curator may have decided it first. An approval that is being applied counts
   * once it is stored as a whole. When the rejection cannot be stored, the
   * request stays open, and is told the same when it is sent again.
   */
  private async takeRejectionFromReply(this: DKGAgent,
    contextGraphId: string, agentAddress: string, requestGeneration: string, curatorPeerId: string,
  ): Promise<JoinRequestReplyOutcome | undefined> {
    try {
      if (await this.finalizeRequesterJoinRejection({
        contextGraphId, agentAddress, requestGeneration, expectedCuratorPeerId: curatorPeerId, verdict: 'rejected', source: 'join-rejected',
      })) return { kind: 'decided', status: 'rejected' };
    } catch (error: unknown) {
      this.log.warn(createOperationContext('system'), `Could not store that the join request for "${contextGraphId}" was rejected: ${
        error instanceof Error ? error.message : String(error)}`);
      return { kind: 'rejection-not-stored' };
    }
    // When it cannot be read, this is a refusal like any other: the next attempt reads it again.
    const current = await withJoinApprovalLock(this, requesterJoinStateKey(contextGraphId, agentAddress), () => (
      this.readRequesterJoinRequestState(contextGraphId, agentAddress))).catch(() => null);
    return current?.requestGeneration !== requestGeneration || current.status === 'pending'
      ? undefined : { kind: 'decided', status: current.status };
  }

  /**
   * Send a request that is on record. One that is not accepted leaves the state
   * from before it was (`requestAfterFailedSend`), unless the curator's answer is
   * that it has rejected it. `isWanted` is asked right before it goes out.
   */
  private async deliverJoinRequest(this: DKGAgent,
    contextGraphId: string,
    agentName: string | undefined,
    curatorPeerId: string,
    { delegation, requestGeneration, previous: previousRequesterState, forgetIntent, asking }: StartedJoinRequest,
    isWanted: () => boolean = () => true,
  ): Promise<JoinRequestDelivery> {
    if (
      previousRequesterState &&
      previousRequesterState.requestGeneration !== requestGeneration
    ) {
      this.joinRequestAcceptedBy.delete(this.joinRequestTrackingKey(
        contextGraphId,
        delegation.agentAddress,
        previousRequesterState.requestGeneration,
      ));
    }
    let staysOnRecord = false; // As it is by then. Otherwise what was there before the request is put back.
    let before = previousRequesterState;
    try {
    const payload = JSON.stringify({ contextGraphId, delegation, agentName, requestGeneration });
    const payloadBytes = new TextEncoder().encode(payload);
    const ctx = createOperationContext('system');
    const errors: string[] = [];
    const agentAddress = delegation.agentAddress;
    const acceptedKey = this.joinRequestTrackingKey(contextGraphId, agentAddress, requestGeneration);

    const recordAcceptedBy = (remotePeerId: string): void => {
      let set = this.joinRequestAcceptedBy.get(acceptedKey);
      if (!set) {
        set = new Set<string>();
        this.joinRequestAcceptedBy.set(acceptedKey, set);
      }
      set.add(remotePeerId);
    };

    const forgetAcceptedBy = (remotePeerId: string): void => {
      const set = this.joinRequestAcceptedBy.get(acceptedKey);
      if (!set) return;
      set.delete(remotePeerId);
      if (set.size === 0) this.joinRequestAcceptedBy.delete(acceptedKey);
    };

    // Open enrollment may approve and notify before the request-response
    // round-trip has returned. Trust the explicit invite-supplied curator
    // before sending so that immediate `join-approved` cannot lose a race
    // against the old post-response cache write. This is not a trust
    // expansion: the requester already selected this exact peer from the
    // curator's invite and sends the signed delegation only to it first.
    if (curatorPeerId !== this.peerId) {
      recordAcceptedBy(curatorPeerId);
      try {
        await recoverCuratorConnectionBeforeQueueing(
          { node: this.node, peerResolver: this.peerResolver, log: this.log },
          curatorPeerId, AbortSignal.timeout(JOIN_REQUEST_SEND_TIMEOUT_MS), ctx,
        );
        if (!isWanted()) {
          forgetAcceptedBy(curatorPeerId);
          return { delivered: 0, errors: ['the graph no longer waits for it'] };
        }
        const sendResult = await this.messenger.sendReliable(
          curatorPeerId,
          PROTOCOL_JOIN_REQUEST,
          payloadBytes,
          { timeoutMs: JOIN_REQUEST_SEND_TIMEOUT_MS },
        );
        if (!sendResult.delivered) {
          // `delivered:false` means Messenger durably queued this exact
          // request; it is still accepted for eventual delivery. Preserve the
          // generation and trusted curator. A durable queue acceptance is
          // pending success rather than a synchronous delivery failure.
          staysOnRecord = true;
          recordAcceptedBy(curatorPeerId);
          this.log.info(
            ctx,
            `Queued join request for "${contextGraphId}" from ${agentAddress} to curator ${curatorPeerId.slice(-8)}`,
          );
          return { delivered: 0, queued: true, errors };
        }
        const responseBytes = sendResult.response;
        const response: JoinRequestReply = JSON.parse(new TextDecoder().decode(responseBytes));
        if (response.ok) {
          // Only the explicit invite-supplied curator is a trusted decision
          // sender — it was pre-recorded above to cover immediate approval.
          const alreadyMember = !!response.alreadyMember;
          const autoApproved = !!response.autoApproved;
          this.log.info(
            ctx,
            `Forwarded join request for "${contextGraphId}" from ${agentAddress}: 1 curator(s) received ` +
              `(direct${alreadyMember ? ', already-member' : ''}${autoApproved ? ', auto-approved' : ''})`,
          );
          staysOnRecord = true;
          return {
            delivered: 1,
            errors,
            ...(alreadyMember ? { alreadyMember: true } : {}),
            ...(autoApproved ? { autoApproved: true } : {}),
          };
        }
        // The peer was reachable but rejected the request. Log + record
        // the reason so the joiner can see WHY (e.g. "unknown CG"
        // implies the cgId or the peer id in the invite text is wrong).
        forgetAcceptedBy(curatorPeerId);
        const { verdict, reason } = joinRequestRefusal(response, requestGeneration);
        const refusal = reason || 'no reason given';
        this.log.warn(
          ctx,
          `Targeted join-request to curator ${curatorPeerId.slice(-8)} returned non-ok: ${refusal}`,
        );
        errors.push(`${curatorPeerId.slice(-8)}: ${refusal}`);
        // The curator gave us an authoritative answer — no point
        // broadcasting the signed delegation to non-curator peers
        // (PROTOCOL_JOIN_REQUEST handler at dkg-agent.ts:1788 returns
        // `not curator` and does not relay; broadcasting just leaks the
        // delegation payload to unrelated peers without any chance of
        // delivery). Return the rejection now.
        const outcome = verdict === 'rejected'
          ? await this.takeRejectionFromReply(contextGraphId, agentAddress, requestGeneration, curatorPeerId) : undefined;
        if (outcome?.kind === 'rejection-not-stored') {
          asking?.takeBack(); // It brings back nothing that they had left, as when it is stored.
          staysOnRecord = before?.requestGeneration !== requestGeneration; // If not, what is put back is open too.
          if (!staysOnRecord && before) before = requestRejectedBy(before, curatorPeerId);
        }
        return { delivered: 0, errors, refusal, ...(outcome && { outcome }) };
      } catch (dialErr) {
        forgetAcceptedBy(curatorPeerId);
        const msg = dialErr instanceof Error ? dialErr.message : String(dialErr);
        this.log.warn(
          ctx,
          `Targeted join-request dial to curator ${curatorPeerId.slice(-8)} failed: ${msg}`,
        );
        errors.push(`${curatorPeerId.slice(-8)}: dial failed (${msg})`);
        return { delivered: 0, errors };
      }
    }
    return {
      delivered: 0,
      errors: ['Curator peer id resolves to this node; submit the join request locally.'],
    };
    } finally {
      const onRecord = () => this.readRequesterJoinRequestState(contextGraphId, delegation.agentAddress).catch(() => null);
      if (staysOnRecord) {
        // A notice of its rejection can have come before the answer that the curator has it. Then it brings nothing back either.
        const state = asking && await onRecord();
        if (state?.status === 'rejected' && state.requestGeneration === requestGeneration) asking?.takeBack();
      } else {
        // An approval that is being stored may still go, and the request is open again then: it is looked at after that.
        await withJoinApprovalLock(this, requesterJoinStateKey(contextGraphId, delegation.agentAddress), () => (
          this.restoreRequesterJoinStateAfterFailedForward(
            contextGraphId, delegation.agentAddress, requestGeneration, before,
          ).then(async (restored) => {
            // The curator can have decided on it meanwhile. After a rejection the user has nothing more with it either.
            if (asking && (restored || (await onRecord())?.status !== 'approved')) asking.takeBack();
            return restored ? forgetIntent() : undefined;
          }).catch(async (error: unknown) => {
            await forgetIntent(true);
            throw error;
          })));
      }
    }
  }

}
