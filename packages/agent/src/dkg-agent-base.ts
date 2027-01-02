import type { StoreContentFence } from './internal/store-content-fence.js';
import { ContextGraphSubscriptionActivations } from './context-graph-subscription-activation-state.js';
import { mergeRpcUsageWindows } from '@origintrail-official/dkg-chain';
import { reconcileAfterMaterialization, reconcileAfterHeldAsset } from './sync/requester/post-materialization.js';
import { hasRfc64LegacySwmBoundaryMarkerV1 } from './rfc64/legacy-swm-boundary-v1.js';
import type { DurableRecoveryHost, RecoveryAdmissionRequest } from './durable-recovery-host.js';
import { createRecoveryAuthority } from './durable-recovery-authority.js';
import { RecoveryMaterializationOwner } from './durable-recovery-materialization.js';
import { DurableRecoveryProgress } from './sync/durable-recovery-progress.js';
import { DurableRecoveryRunner } from './sync/durable-recovery-runner.js';
import { AgentConfigOwner } from './agent-config-owner.js';
import { createDurableHeldStore } from './durable-recovery-held-store.js';
import { AgentWorkLifetime } from './agent-work-lifetime.js';
import { applyStorageAckLedgerTimestamp, type StorageAckLedgerTimestampWriter } from './internal/storage-ack-ledger-timestamp-writer.js';
import { VersionedSubscriptionRegistry } from './internal/versioned-subscription-registry.js';
import { applyPublishedNamedKaVmLifecycle, type PublishedNamedKaVmLifecycleWriter } from './named-ka-vm-lifecycle.js';

export { createListContextGraphsCacheInvalidatingStore } from './internal/context-graph-cache-invalidating-store.js';
import type { VmRecoveryCoreTransportPreferencePolicy } from './vm-recovery-core-transport-preference.js';
import { VmRecoveryRotationPolicy } from './vm-recovery-rotation-policy.js';
import { VmRecoveryTransportBudgetPolicy } from './vm-recovery-transport-budget-policy.js';
import { VmRecoveryStreamSetbackPolicy } from './vm-recovery-stream-setback-policy.js';
import type { RandomSamplingRuntime } from './random-sampling-runtime.js';
import type { RecentSharedMemoryPullRuntime } from './recent-shared-memory-pull-runtime.js';
// SPDX-License-Identifier: Apache-2.0

/**
 * Field + constructor base for the DKGAgent god-class, extracted as the
 * foundation of the mixin split. DKGAgent (and the per-subsystem method
 * holder classes) extend this so they share a single set of instance fields
 * and the constructor via `this`. Formerly-`private` instance fields are
 * `protected` here so holder subclasses can reach them; behaviour is
 * unchanged. The constructor is `protected` (was `private`) so subclasses can
 * be declared; external construction still goes through `DKGAgent.create`.
 */
import { performance } from 'node:perf_hooks';
import { PeerSyncSession } from './sync/peer-sync-session.js';
import { controlPlaneRefusalSummary } from './sync/control-plane-refusals.js';
import { PeerCapabilityRegistry } from './p2p/peer-capability.js';
import { ACKCandidateDiscoveryCoordinator } from './p2p/ack-candidate-discovery.js';
import type { StorageACKEndpoint } from './p2p/storage-ack-endpoint.js';
import { StorageACKRegistrationRuntime } from './p2p/storage-ack-registration-runtime.js';
import {
  openRfc64PersistenceV1,
  type Rfc64PersistenceV1,
} from './rfc64/persistence-v1.js';
import { openSqliteFinalizationRecoveryStore } from './finalization-recovery-sqlite-store.js';
import { keepsContextGraphId } from './context-graph-names.js';
import type { FinalizationRecoveryHealth } from './finalization-recovery-store.js';
import { FinalizationRuntime } from './finalization-runtime.js';
import type { Rfc64PublicCatalogServiceV1 } from './rfc64/public-catalog-service-v1.js';
import { Rfc64BackgroundWorkDispatcherV1 } from
  './rfc64/background-work-dispatcher-v1.js';
import type { Rfc64PublicCatalogWorkloadOwnerV1 } from
  './rfc64/public-catalog-workload-owner-v1.js';
import type { Rfc64CatalogSynchronizationEvidenceV1 } from
  './rfc64/catalog-synchronization-evidence-v1.js';
import { Rfc64PublicCatalogReconciliationFailureRegistryV1 } from './rfc64/public-catalog-reconciliation-failure-v1.js';
import { Rfc64CatalogMutationCoordinatorV1 } from './rfc64/catalog-mutation-runtime-v1.js';
import type { Rfc64CatalogRuntimeV1 } from './rfc64/catalog-runtime-v1.js';
import type { Rfc64CatalogShadowObservabilityRuntimeV1 } from
  './rfc64/catalog-shadow-observability-v1.js';
import { resolveVmReconcileStartupMaxDelayMs } from './startup-jitter.js';
import { ContextGraphMembershipPersistScheduler } from './context-graph-membership-persist-scheduler.js';
import { ContextGraphSubscriptionPersistScheduler } from './context-graph-subscription-persist-scheduler.js';
import { GossipSession } from './gossip-session.js';
import { HostingNamespaceResolver } from './hosting-namespace-resolver.js';
import { ContextGraphBindingState } from './context-graph-binding-state.js';
import { SlotFactsIndex } from './context-graph-claim-proof.js';
import type { ContextGraphDormancyReason } from './context-graph-subscription-dormancy.js';
import { RollingSubscriptionChecks } from './context-graph-subscription-rolling-checks.js';
import type { CoalescingRecurringTask } from './coalescing-recurring-task.js';
import { SelectedSwmBootstrapAdmission } from './sync/selected-swm-bootstrap-admission.js';
import {
  SwmTargetExecutorSessionFactoryV1,
  type SwmTargetExecutorPortsV1,
  type SwmTargetExecutorV1,
} from './sync/requester/swm-target-executor.js';
import type {
  Rfc64SwmRecoveryCoordinatorV1,
} from
  './rfc64/swm-recovery-coordinator-v1.js';
import type { Rfc64SwmRecoveryRuntimeV1 } from
  './dkg-agent-rfc64-swm-recovery-runtime.js';
import  {
  DKGNode,
  ProtocolRouter,
  GossipSubManager,
  TypedEventBus,
  DKGEvent,
  LibP2PNetwork,
  PeerResolver,
  StubNetworkStateRegistry,
  PROTOCOL_ACCESS,
  PROTOCOL_PUBLISH,
  PROTOCOL_SYNC,
  PROTOCOL_QUERY_REMOTE,
  PROTOCOL_STORAGE_ACK,
  PROTOCOL_GET_CIPHERTEXT_CHUNK,
  PROTOCOL_VERIFY_PROPOSAL,
  PROTOCOL_JOIN_REQUEST,
  PROTOCOL_SWM_SENDER_KEY,
  PROTOCOL_SWM_UPDATE,
  PROTOCOL_SWM_SHARE_ACK,
  PROTOCOL_SWM_HOST_CATCHUP,
  PROTOCOL_MESSAGE,
  contextGraphPublishTopic,
  contextGraphWorkspaceTopic,
  contextGraphAppTopic,
  contextGraphUpdateTopic,
  contextGraphFinalizationTopic,
  contextGraphDataGraphUri,
  contextGraphMetaGraphUri,
  contextGraphWorkspaceGraphUri,
  contextGraphWorkspaceMetaGraphUri,
  contextGraphSharedMemoryUri,
  contextGraphVerifiableMemoryUri,
  contextGraphVerifiableMemoryMetaUri,
  contextGraphDataUri,
  contextGraphMetaUri,
  assertionLifecycleUri,
  contextGraphAssertionUri,
  deriveCuratorDidFromCgId,
  MemoryLayer,
  computeACKDigest,
  encodePublishRequest,
  encodeKAUpdateRequest,
  encodeGossipEnvelope,
  computeGossipSigningPayload,
  GOSSIP_ENVELOPE_VERSION,
  GOSSIP_TYPE_WORKSPACE_PUBLISH,
  encodeFinalizationMessage,
  type FinalizationMessageMsg,
  decodeGossipEnvelope,
  type GossipEnvelopeMsg,
  decodeEncryptedWorkspacePayload,
  ENCRYPTED_WORKSPACE_ENVELOPE_TYPE,
  decodeSwmSenderKeyMessage,
  SWM_SENDER_KEY_MESSAGE_TYPE,
  getGenesisQuads,
  computeNetworkId,
  SYSTEM_CONTEXT_GRAPHS,
  DKG_ONTOLOGY,
  Logger,
  createOperationContext,
  sparqlString,
  escapeSparqlLiteral,
  isSafeIri,
  assertSafeIri,
  TrustLevel,
  TRUST_LEVEL_PREDICATE,
  buildTrustLevelQuads,
  isTrustLevelQuad,
  buildAuthorAttestationTypedData,
  AUTHOR_SCHEME_VERSION_V1,
  type AuthorAttestationTypedData,
  buildAssertionSealQuads,
  buildAssertionPublishReceiptQuads,
  parseAssertionSealQuads,
  type AssertionSeal,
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
  type DKGNodeConfig,
  type OperationContext,
  type GetView,
  type AssertionDescriptor,
  type AssertionEvent,
  type AssertionState,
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
  SUBSCRIPTION_SOURCES,
  pickNetworkTunables,
} from '@origintrail-official/dkg-core';
import { GraphManager, PrivateContentStore, createTripleStore, isExternalBackend, type TripleStore, type TripleStoreConfig, type Quad, type LargeLiteralStorageConfig, type QueryOptions } from '@origintrail-official/dkg-storage';
import { bindContextGraphAuthorityReader, emptyRpcUsageWindow, EVMChainAdapter, NoChainAdapter, enrichEvmError, buildKnowledgeAssetUal, type EVMAdapterConfig, type ChainAdapter, type ContextGraphAuthorityReaderCapability, type CreateContextGraphParams, type CreateOnChainContextGraphParams, type CreateOnChainContextGraphResult, type KnowledgeAssetVersionSnapshot, type TxResult, type V10PublishingConvictionAccountInfo, type RpcUsageWindow } from '@origintrail-official/dkg-chain';
import { clearDischargedStorageAckCopies, type StorageAckCopyCleanupWriter,
  DKGPublisher, PublishHandler, SharedMemoryHandler, UpdateHandler, ChainEventPoller, AccessHandler, AccessClient,
  PublishJournal, StaleWriteError,
  ACKCollector, StorageACKHandler,
  VerifyCollector, VerifyProposalHandler, buildVerificationMetadata,
  resolveWorkspaceAgentRecipients,
  computeTripleHashV10 as computeTripleHash, computeFlatKCRootV10 as computeFlatKCRoot, skolemizeByEntity, isReservedSubject, computePrivateRootV10 as computePrivateRoot,
  canonicalPublishPayload, admitRootScopedMetadata,
  resolveLiftWorkspaceSlice,
  validateLiftPublishPayload,
  subtractFinalizedExactQuads,
  TripleStoreAsyncLiftPublisher,
  TripleStoreAsyncPromoteQueue,
  FileWorkspacePublicSnapshotStore,
  parseWorkspacePublicSnapshotNQuads,
  type AsyncPromoteQueue, type AsyncPromoteQueueConfig,
  type PromoteRetentionOwner, type PromoteJobRetirer, type PromoteTerminalJobClearer, type PromoteShareReconciler,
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
import { MessageHandler, type SkillHandler, type SkillRequest, type SkillResponse, type ChatHandler, type ChatAclCheck, type SkillAclCheck } from './messaging.js';
import { ed25519ToX25519Private, ed25519ToX25519Public } from './encryption.js';
import { AGENT_REGISTRY_CONTEXT_GRAPH, canonicalAgentDidSubject, collectPublishableMultiaddrs, type AgentProfileConfig } from './profile.js';
import {
  signAgentDelegation,
  verifyAgentDelegation,
  type SignedAgentDelegation,
} from './auth/agent-delegation.js';
import { SyncVerifyWorker } from './sync-verify-worker.js';
import { createAgentSelectedSwmMetaTransfers, type SelectedSwmMetaTransferCoordinator } from './sync/selected-swm-meta-transfer-coordinator.js';
import { connectToMultiaddr, ensurePeerConnected as ensurePeerConnectedAtom, primeCatchupConnections as primeCatchupConnectionsAtom } from './p2p/peer-connect.js';
import { Messenger, type SloProtocolStats } from './p2p/messenger.js';
import { NetworkAdmissionService } from './p2p/network-admission.js';
import { NetworkAdmissionCoordinator } from './p2p/network-admission-coordinator.js';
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
import {
  type SwmFanoutPeerSelector,
} from './swm/swm-fanout-peer-selection.js';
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
import { NamedKaRecoveryPendingLog } from './named-ka-recovery-pending-log.js';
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
import { deleteSyncPageCheckpoint, fetchSyncPages, type SyncPageResult } from './sync/requester/page-fetch.js';
import { insertWithOversizeGuard } from './sync/oversize-filter.js';
import { storeAgentProfileQuads } from './agent-profile-updates.js';
import { admitPeerPage, askCuratorsForMembers, settlePeerMetadata, type PeerMetadataHost } from './private-graph-member-proof.js';
import { withoutOwnAssetRecords } from './sync/own-asset-records.js';
import { compactSyncedPrivateRosterGenerations } from './private-roster-version.js';
import { OversizeTombstoneLog } from './sync/oversize-tombstones.js';
import { getSyncCheckpointKey, MemorySyncCheckpointStore, MemoryChangelogCursorStore } from './sync/checkpoint/state.js';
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
import {
  reconcileContextGraph,
  RecentReconcileEvidenceMap,
  RecentUalSet,
  type VmReconcileSchedulingRuntime,
  type ChainReconcilerDeps,
  type OrdinalOutcome,
} from './chain-reconciler.js';
import type { ContextGraphReconcileResult } from './vm-reconcile-service.js';
import { createCursorState, type CursorState } from './reconcile-cursor.js';
import { VM_REFRESH_TIMES, VmRefreshQueue } from './vm-refresh.js'; import { vmLearnedRootsOf } from './vm-learned-roots.js';
// rc.9 PR-10: JoinApprovalRetryQueue removed — substrate outbox
// (durable, SQLite-backed) replaces it. pending-join-approvals.ts reads
// the approvals that still wait there, for listPendingJoinApprovalRetries(),
// and exports the type of its entries. This local copy of that type is
// not used.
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
  type CclPublishedResultEntry, type CclPublishedEvaluationRecord,
  type PublishOpts, type PublishAsyncOpts, type PublishAsyncQuadEnvelope, type PublishAsyncContent,
  type PeerHealth,
  type PeerConnectionSnapshot, type PeerDiagnostics,
  type ChatSendResult,
  type ContextGraphSubscriptionRecord,
  type ContextGraphSubscriptionRehydrationInternalStatus,
  type ContextGraphSubscriptionStore,
  type SelectedVmReconcileCursorRecord,
  type ContextGraphMemberPrincipalType, type ContextGraphMemberStatus,
  type ContextGraphMembershipRecord, type ContextGraphMembershipStore,
  type DurableSyncDiagnostics, type SharedMemorySyncDiagnostics, type CatchupSyncDiagnostics,
  type DurableSyncResult, type SharedMemorySyncResult,
  type ResolvedDKGAgentConfig, type ReplicationEvent,
} from './dkg-agent-types.js';
import type { SyncCheckpointStore, ChangelogCursorStore } from './sync/checkpoint/state.js';
import { readNonNegativeNumberEnv, readPositiveSafeIntegerEnv, readNonNegativeIntegerEnv,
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
import { ContextGraphMetaProjection } from './context-graph-meta-projection.js';
import { ContextGraphJoinAdmissionLockManager } from './context-graph-join-admission-lock.js';
import { ContextGraphMembershipMutationStore } from './context-graph-membership-mutation.js';
import { LocalContextGraphProvenance } from './local-context-graph-provenance.js';
import { createVmPromotionAuditStatus, type VmPromotionAuditStatus } from './vm-promotion-audit.js';
import type {
  ContextGraphStorageDiscovery,
  OnChainContextGraphFacts,
} from './context-graph-storage-discovery.js';
import {
  resolveChainAuthorityReadBudgets,
  type ChainAuthorityReadBudgets,
} from './chain-authority-read-budgets.js';
import type { DKGAgent } from './dkg-agent.js';
import { readGraphWorkloadOf } from './read-graph-runtime.js';

/**
 * Same-instance restart contract.
 *
 * `stop()` followed by `start()` on the SAME `DKGAgent` instance is a supported
 * lifecycle: `start()` re-opens the runtimes `stop()` closed, and reuses
 * `this.node` (whose `DKGNode.start()` creates a brand-new libp2p node every
 * time). Every instance field is exactly one of three kinds:
 *
 * 1. Session-scoped, bound to the libp2p node and its `GossipSubManager`.
 *    `start()` builds a new manager with zero subscriptions and zero handlers,
 *    so anything that records "topic X is subscribed and handler Y is
 *    installed on the manager" describes a dead object once the session ends.
 *    The subscribe helpers short-circuit on these records, so a stale copy
 *    makes a restarted node silently deaf: `gossipRegistered`,
 *    `sharedMemoryGossipRegistered`, `swmHostModeSubscribed`,
 *    `swmHostModeCurated` and `swmHostModeHandlers`. They live with that
 *    manager in one {@link GossipSession}, retired as a unit by `stop()`.
 * 2. Session-scoped, owned by a lifecycle runtime that `stop()` closes and
 *    `start()` re-opens or rebuilds: the router, messenger, peer resolver and
 *    network admission, the peer-sync session, the chain and VM-reconcile
 *    schedulers and their lifecycle generation, the RFC-64 dispatcher and
 *    catalog runtimes, the membership-persistence scheduler, the StorageACK
 *    registration runtime, random sampling, the host-mode store, and every
 *    timer.
 * 3. Durable across `stop()`/`start()` (everything else): subscription INTENT
 *    (`subscribedContextGraphs`, `config.syncContextGraphs`), disconnect
 *    history (`lastSyncDisconnectedAt`), local agents, the beacon registry,
 *    and the process-lifetime caches and counters. They are keyed by durable
 *    identifiers (context graph id, peer id, agent address) and are
 *    reconciled lazily.
 *
 * `start()` re-derives kind 1 from kind 3, so that a restart ends in the state
 * a fresh process would reach from the same durable stores, plus the
 * process-local (on-demand, or store-less) subscriptions that were live:
 * `start()` snapshots live intents, then the durable startup read removes its
 * rows from that plan and replays them behind the authority gate. The same
 * subscription wiring applies the remaining process-local intents.
 */
export class DKGAgentBase {
  /** Assemble operation capabilities at the protected-field owner. */
  protected static createDurableRecoveryCapabilities(agent: DKGAgent): DurableRecoveryHost {
    const cleanup: Parameters<typeof reconcileAfterMaterialization>[0] = {
      store: agent.store, writeLocks: agent.writeLocks, log: agent.log,
      invalidateListContextGraphsCache: () => agent.invalidateListContextGraphsCache(),
      retireFinalizedSwmTwinCandidate: (candidate, ctx) => agent.retireFinalizedSwmTwinCandidate(candidate, ctx),
      retireLegacySwmAfterVerifiedVmTwin: params => agent.retireLegacySwmAfterVerifiedVmTwin(params),
      hasLegacySwmMarker: (contextGraphId, kaUal) => hasRfc64LegacySwmBoundaryMarkerV1(agent, contextGraphId, kaUal),
      onVersionConfirmed: version => agent.onVersionConfirmed(version),
    };
    const reconcile: DurableRecoveryHost['reconcile'] = (asset, ctx) => reconcileAfterMaterialization(cleanup, asset, ctx);
    const heldStore = createDurableHeldStore(agent.store, agent.heldStoreContentFence, (commitment, ctx) => reconcileAfterHeldAsset(cleanup, commitment, ctx), () => agent.chain.chainId === 'none' ? 'integrity-only' : 'confirmed');
    const materialization = new RecoveryMaterializationOwner({
      chain: () => agent.chain, store: () => agent.store, keepsContextGraphId: id => keepsContextGraphId(agent, id),
      isClosed: () => agent.graphScopedStoreClosed,
      subscription: id => agent.subscribedContextGraphs.get(id),
      bindingGeneration: id => agent.contextGraphBindingState.capture(id),
      isBindingGenerationCurrent: (id, generation) => agent.contextGraphBindingState.isGenerationCurrent(id, generation),
      track: run => { agent.workLifetime.track(run); },
      verifyBinding: (id, onChainId, ctx, signal) => agent.requireLocalCgMatchesOnChainSlot(id, onChainId, ctx, { signal }),
      persistSubscription: (id, subscription, reason, isCurrent) => agent.persistContextGraphSyncStateStrict(id, subscription, reason, isCurrent),
      bindSubscription: (id, subscription, onChainId) => agent.bindSubscriptionOnChainId(id, subscription, onChainId),
      logTiming: (ctx, message) => agent.log.debug(ctx, message),
      recordDrops: (drops, seam) => agent.oversizeTombstoneLog.record(drops, seam),
      reconcile, assetStored: id => agent.durableRecoveryProgress.assetStored(id),
    });
    return {
      owner: agent,
      reconcile,
      policy: () => ({
        syncAgentsMeta: agent.config.syncAgentsMeta,
        syncContextGraphPriorities: agent.config.syncContextGraphPriorities,
      }),
      admission: {
        run: <T>({ ctx, contextGraphId, lane, label, work, ...admission }: RecoveryAdmissionRequest<T>): Promise<T> =>
          agent.runContextGraphSyncWithBackpressure(ctx, contextGraphId, lane, label, work, admission),
      },
      transport: {
        fetchPages: (request, options) => {
          const { ctx, remotePeerId, contextGraphId, phase, graphUri, fetchContext } = request;
          return agent.fetchSyncPages(ctx, remotePeerId, contextGraphId, false, phase, graphUri, fetchContext.deadline, {
            snapshotRef: request.snapshotRef, sinceBatchId: request.sinceBatchId,
            signal: fetchContext.signal, lifetime: options.lifetime,
            manifestDigest: request.manifestDigest,
            manifestPrefixDigestAtOffset: request.manifestPrefixDigestAtOffset,
            durableResumeBoundary: request.durableResumeBoundary,
            shouldStopAfterPage: request.shouldStopAfterPage,
            returnAcceptedPrefixOnRetryableTransportFailure: request.returnAcceptedPrefixOnRetryableTransportFailure,
            requesterScope: request.requesterScope,
            ephemeralRequesterState: request.ephemeralRequesterState,
            forceFreshSession: request.forceFreshSession || options.forceFreshSession,
            assetUals: options.assetUals,
            checkpointStore: options.checkpointStore, ...options.acceptAtMost,
          });
        },
        stream: (ctx, remotePeerId, contextGraphId) => ({
          router: agent.router, capabilityOwner: agent,
          captureConnectionKey: () => agent.getSyncReconcilerConnectionKey(remotePeerId),
          captureRefusalScope: () => agent.captureExperimentalExactBatchRefusalScope(contextGraphId),
          isChainEnabled: () => agent.chain.chainId !== 'none',
          getPeerProtocols: () => agent.getPeerProtocols(remotePeerId),
          requestIdentity: () => ({
            requesterPeerId: agent.peerId,
            computeSyncDigest: (...args) => agent.computeSyncDigest(...args),
            getIdentityId: () => agent.chain.getIdentityId(),
            signMessage: typeof agent.chain.signMessage === 'function' ? agent.chain.signMessage.bind(agent.chain) : undefined,
          }),
          reconnect: async signal => {
            try { await agent.ensurePeerConnected(remotePeerId, { signal }); }
            catch { return false; }
            return agent.node.libp2p.getConnections().some(connection => connection.remotePeer.toString() === remotePeerId);
          },
          logInfo: message => agent.log.info(ctx, message),
        }),
      },
      verification: {
        processBatch: (...args) => agent.processDurableBatchInWorker(...args),
        parseAndFilter: (...args) => agent.getOrCreateSyncVerifyWorker().parseAndFilter(...args),
      },
      storeInsert: ({ quads, signal, fromPeerId }) => agent.insertSyncedQuadsAndInvalidateListCache(quads,
        { priority: 'background', source: 'agent.durableSync.storeInsert', signal, fromPeerId }),
      heldStore, keepsContextGraphId: id => keepsContextGraphId(agent, id),
      materialization: scope => materialization.forOperation(scope),
      checkpoints: {
        deleteCheckpoint: key => deleteSyncPageCheckpoint(agent.syncCheckpoints, key),
        setCheckpoint: (key, checkpoint) => {
          if (checkpoint.binding) {
            agent.syncCheckpoints.setManifestBoundOffset(key, checkpoint.offset, checkpoint.binding.manifestDigest,
              Date.now(), checkpoint.binding.manifestPrefixDigest, checkpoint.binding.terminal, checkpoint.responderSessionOffset);
          } else {
            agent.syncCheckpoints.set(key, checkpoint.offset, Date.now(), checkpoint.responderSessionOffset);
          }
        },
      },
      log: {
        info: (ctx, message) => agent.log.info(ctx, message),
        warn: (ctx, message) => agent.log.warn(ctx, message),
        debug: (ctx, message) => agent.log.debug(ctx, message),
      },
      resolveOrdinaryAuthority: (ctx, input) => createRecoveryAuthority({
        chain: agent.chain,
        verifyContextGraphBinding: (id, onChainId, signal) => agent.requireLocalCgMatchesOnChainSlot(id, onChainId, ctx, { signal }),
        resolveAuthority: (id, signal) => agent.resolveRegisteredContextGraphAuthority(id, { authorityReadMode: 'finalized-index-or-live', signal }),
        warn: message => agent.log.warn(ctx, message),
        noteLatestRoot: (id, ual, latestRoot) => vmLearnedRootsOf(agent).note(id, ual, latestRoot),
      }, input),
    };
  }

  readonly wallet: AgentWallet;
  readonly node: DKGNode;
  readonly store: TripleStore;
  protected readonly storageAckLedgerTimestampWriter: StorageAckLedgerTimestampWriter;
  protected readonly publishedNamedKaVmLifecycleWriter: PublishedNamedKaVmLifecycleWriter;
  readonly publisher: DKGPublisher;
  readonly queryEngine: DKGQueryEngine;
  readonly discovery: DiscoveryClient;
  readonly profileManager: ProfileManager;
  /**
   * Lazily-constructed WM→SWM async-promote queue (see
   * `docs/specs/SPEC_ASYNC_PROMOTE_QUEUE.md`). Routes call into it via
   * `agent.assertion.promoteAsync(...)`. PR #3 will wire an in-process
   * worker loop that periodically calls `claimNext` + `succeed`/`fail`;
   * for now, only the public enqueue/inspect surface is reachable. We
   * stash the impl as `private` and expose it via the `promoteQueue`
   * getter so the worker (a daemon-side concern) and tests can drive
   * the queue directly without going through the assertion subsurface.
   */
  // Typed with the terminal-clear capability at the ownership boundary (not cast at the
  // getter): the only assigned value is `TripleStoreAsyncPromoteQueue`, which implements it,
  // and any test/subclass substituting a queue must now satisfy the clearer at compile time.
  protected _promoteQueue?: AsyncPromoteQueue & PromoteTerminalJobClearer & PromoteShareReconciler & PromoteJobRetirer & PromoteRetentionOwner;
  /**
   * Override for tests / future operator config. When set before
   * `promoteQueue` is first accessed, the queue is constructed with
   * these overrides folded into the defaults.
   */
  protected _promoteQueueConfig?: Partial<AsyncPromoteQueueConfig>;
  protected gossipSession = new GossipSession();
  get gossip(): GossipSubManager { return this.gossipSession.requireManager(); }
  set gossip(manager: GossipSubManager) {
    this.gossipSession.retire();
    this.gossipSession = new GossipSession(manager);
  }
  router!: ProtocolRouter;
  messenger!: Messenger;
  networkAdmission: NetworkAdmissionService = new NetworkAdmissionService();
  networkAdmissionCoordinator!: NetworkAdmissionCoordinator;
  /** Single in-process peer-address resolver (RFC 07 §3). Used by Messenger
   * today; ProtocolRouter / /api/connect migrate in PR-3 / PR-4. */
  peerResolver!: PeerResolver;
  readonly eventBus: TypedEventBus;
  protected readonly chain: ChainAdapter;
  /** Finalized-authority support classified once at the adapter boundary. */
  protected readonly contextGraphAuthorityReaderCapability: ContextGraphAuthorityReaderCapability;
  /** Shared memory-owned root entities per context graph: entity → creatorPeerId. Used by publisher and shared memory handler. */
  protected readonly workspaceOwnedEntities: Map<string, Map<string, string>>;
  protected readonly contextGraphMetaProjection: ContextGraphMetaProjection;
  /**
   * OT-RFC-38 / LU-6 Phase B (Codex PR #610 round-2 #2) — highest
   * `nextSeqno` already consumed per (contextGraphId, hostPeerId)
   * pair from a successful `catchupSwmFromHost` round. Drives
   * `catchupSwmFromConnectedHosts` resume so steady-state members
   * don't re-download the entire host log every time the daemon's
   * standard catchup returns 0 and falls back to host-catchup.
   *
   * In-memory only: a daemon restart resets the cursor and the
   * first post-restart fallback rebuilds from `0`. That's correct —
   * after restart we don't trust our prior position estimate, and
   * the host's `seenShareOps`/sender-key replay-prevention layer
   * dedupes the re-applied envelopes so the only cost is one
   * round-trip of bandwidth, not duplicate state.
   */
  protected readonly lastHostCatchupSeqno: Map<string, Map<string, number>> = new Map();
  /** Shared write locks so gossip writes serialize against local CAS writes. */
  protected readonly writeLocks: Map<string, Promise<void>>;
  readonly publicSnapshotStore?: WorkspacePublicSnapshotStore;
  protected syncResponderPreparedCacheOwner?: { closeAndDrain(): Promise<void> };
  private swmTargetExecutorSessionFactoryV1?: SwmTargetExecutorSessionFactoryV1;
  protected sharedMemoryHandler?: InstanceType<typeof SharedMemoryHandler>;
  protected gossipPublishHandler?: GossipPublishHandler;
  protected finalizationHandler?: FinalizationHandler;
  /**
   * OT-RFC-38 LU-6 — opaque ciphertext store used only when this
   * node is a core hosting curated CG substrate on behalf of members.
   * Lazily constructed on first use; absent on edge nodes by default.
   */
  protected swmHostModeStore?: SwmHostModeStore;
  /**
   * CGs we've subscribed to in host mode (cores only), with the
   * discovery-path source that caused each subscription. PR5
   * ACK-provenance telemetry reads this map to populate the
   * `subscriptionSource` field on every signed StorageACK.
   *
   * Sources track the four LU-6 Phase B discovery paths defined in
   * `SUBSCRIPTION_SOURCES`: `chain-event`, `beacon`, `reconciler`,
   * `manual`. Member-mode CGs are NOT in this map — the StorageACK
   * handler routes them via `sharedMemoryGossipRegistered` (source =
   * `member`) instead.
   *
   * Keys are ALWAYS the canonical wire-form id (the curator-committed
   * `nameHash`, normalized through {@link canonicalSwmHostModeKey} /
   * {@link gossipWireIdFor}). Phase B's four discovery paths receive
   * the CG id in different shapes — chain-event/beacon already carry
   * the hash, while reconciler/manual typically receive the cleartext
   * local id or whatever string the operator POSTed — so each
   * insert/lookup/delete site canonicalizes first. Codex PR #672
   * review comment `id=3302086589` flagged the pre-canonicalization
   * regression: a chain-event subscribe (hash key) followed by a
   * manual subscribe (cleartext key) would miss `has()` and wire a
   * second handler on the same topic, causing duplicate host-mode
   * ingest/persistence and ambiguous provenance.
   *
   * On daemon restart, CGs reconstructed from `swmHostModeStore` boot
   * back through the `reconcileSwmHostModeSubscription` periodic
   * sweep, which defaults their source to `reconciler` (the original
   * cause is not persisted on disk and the periodic sweep IS what
   * restored them). Operators who need to differentiate "originally
   * subscribed via beacon" from "restored on restart" should consult
   * the daemon log at subscribe time, not the live `subscriptionSource`
   * field.
   *
   * Session-scoped, together with {@link swmHostModeCurated} and
   * {@link swmHostModeHandlers}: they describe handlers installed on the
   * current `GossipSubManager` and are owned by its {@link GossipSession}
   * (restart contract on {@link DKGAgentBase}). The persisted host-mode
   * markers in `swmHostModeStore` are the durable side.
   */
  protected get swmHostModeSubscribed() { return this.gossipSession.swmHostModeSubscribed; }
  /**
   * Cached curation classification for each host-mode handler. The handler
   * reads this map before dispatch so the strip can cover both legacy and
   * chunked envelopes without a store-backed policy lookup per message.
   */
  protected get swmHostModeCurated() { return this.gossipSession.swmHostModeCurated; }
  /**
   * Per-CG reference to the host-mode gossip handler closure. Kept
   * so we can call `gossip.offMessage(topic, handler)` to remove
   * JUST the host-mode handler when the same core later becomes
   * member-authorized for the CG, without disturbing other handlers
   * for the same topic. Codex PR #610 R3 caught the duplicate-apply
   * defect where both host- and member-mode handlers ran in
   * parallel after authorization flipped, causing every gossip
   * message to be both decrypted-and-applied AND opaquely appended.
   *
   * Keyed by the canonical wire-form id (same invariant as
   * `swmHostModeSubscribed`); see {@link canonicalSwmHostModeKey}.
   */
  protected get swmHostModeHandlers() { return this.gossipSession.swmHostModeHandlers; }
  /** Async lock for the host-mode reconciler so simultaneous calls don't double-subscribe. */
  protected hostModeReconcileInflight?: Promise<void>;
  /** Rotating cursor for bounded host-mode reconcile sweeps over known context graphs. */
  protected hostModeReconcileCursor = 0;
  /**
   * OT-RFC-43 A2 — the KA-number allocator, retained on the agent (also
   * forwarded to the publisher as `kaAllocator`). Held here so
   * `assertionFinalize` can ALLOCATE-AT-FINALIZE (single source of truth):
   * it reconciles + allocates once at seal time, stamps the packed kaId on the
   * lifecycle URN, and the publish path REUSES the stamped id instead of
   * allocating a second time (eliminates double-allocation). `undefined` for
   * mock/no-chain/pre-Option-1 flows.
   */
  readonly kaNumberAllocator?: import('./allocator.js').KaNumberAllocator;
  /**
   * Authors whose KA-number floor has already been reconciled against the
   * chain this process (mirrors the publisher's `reconciledKaAuthors`). Lazy,
   * once-per-author. Keyed by lowercased address.
   */
  protected readonly reconciledKaAuthors = new Set<string>();
  protected readonly log = new Logger('DKGAgent');
  /** Control-plane fetches refused for want of a sync slot: one warning per interval. */
  readonly controlPlaneRefusals = controlPlaneRefusalSummary(this.log);
  /** Rate limit for the "Named KA recovery ... remains pending" warning. */
  protected readonly namedKaRecoveryPendingLog = new NamedKaRecoveryPendingLog();

  /**
   * Per-cgId count of SWM gossip publish failures. Populated by
   * publishWorkspaceGossip's catch block (rc.9 PR-A / SWM reliable
   * fan-out plan, Step 0). Exposed via /api/slo `gossip.publishFailures`.
   * Process-lifetime in-memory only — no persistence; on daemon
   * restart counters reset. Sufficient for soak measurement; if
   * operators ever need cross-restart aggregation, escalate to a
   * SQLite table.
   *
   * Codex PR #570 R5 caught that the map would grow unbounded for any
   * caller that fails publishes against arbitrary cgIds. To prevent
   * runaway memory + a permanently bloated /api/slo payload, we cap
   * the per-cgId set at SWM_GOSSIP_FAILURE_MAX_TRACKED_CGS. Overflow
   * counters are summed into `swmGossipPublishFailuresOverflow` so the
   * total stays accurate; a sticky `swmGossipPublishFailuresTruncated`
   * flag tells operators that the per-cgId breakdown is partial.
   */
  protected readonly swmGossipPublishFailures = new Map<string, number>();
  protected swmGossipPublishFailuresOverflow = 0;
  protected swmGossipPublishFailuresTruncated = false;
  static readonly SWM_GOSSIP_FAILURE_MAX_TRACKED_CGS = 1024;

  /**
   * Per-cgId, per-outcome counters for substrate-fan-out SWM
   * shares (rc.9 PR-C / SWM reliable fan-out plan, Step 3).
   * Populated by the {@link FanOutBookkeeper} the agent passes to
   * `executeSubstrateFanOut` inside `publishWorkspaceGossip`.
   * Same overflow-cap shape as `swmGossipPublishFailures` (Codex
   * PR #570 R5/R8): the per-cgId map is hard-capped at
   * {@link SWM_SUBSTRATE_FANOUT_MAX_TRACKED_CGS}; once exceeded,
   * the cgId with the GLOBAL smallest total (delivered + queued +
   * inFlight + failed) gets evicted into
   * {@link swmSubstrateFanoutOverflow} so the grand total stays
   * accurate. A sticky {@link swmSubstrateFanoutTruncated} flag
   * tells `/api/slo` consumers that the per-cgId breakdown is
   * partial.
   *
   * `delivered` is the only "good" outcome — `rejected` means
   * the receiver explicitly dropped the share for a permanent
   * reason (peer not in allowlist, bad signature, validation
   * failed; PR-C codex R6 split this out from `delivered` so
   * the metric doesn't overstate end-to-end success), `queued`
   * means the substrate accepted the entry into the durable
   * outbox (will retry; not a delivery confirmation), `inFlight`
   * means another sender already owns the attempt, `failed` is
   * the unrecoverable case. PR-D will add an ACK / watchdog that
   * upgrades `queued → delivered` after the receiver confirms.
   */
  protected readonly swmSubstrateFanoutDelivered = new Map<string, number>();
  protected readonly swmSubstrateFanoutRejected = new Map<string, number>();
  /**
   * rc.9 PR-D (codex follow-up from PR-G #G1): per-cgId count
   * of substrate sends that returned the FANOUT_RESPONSE_RETRYABLE
   * sentinel. NOT counted as delivered; SwmAckQuorum's watchdog
   * fires substrate top-up.
   */
  protected readonly swmSubstrateFanoutRetryable = new Map<string, number>();
  protected readonly swmSubstrateFanoutQueued = new Map<string, number>();
  protected readonly swmSubstrateFanoutInFlight = new Map<string, number>();
  protected readonly swmSubstrateFanoutFailed = new Map<string, number>();
  protected swmSubstrateFanoutOverflow = {
    delivered: 0,
    rejected: 0,
    retryable: 0,
    queued: 0,
    inFlight: 0,
    failed: 0,
  };
  protected swmSubstrateFanoutTruncated = false;
  static readonly SWM_SUBSTRATE_FANOUT_MAX_TRACKED_CGS = 1024;

  /**
   * rc.9 PR-G codex follow-up #G2: in-flight substrate fan-out
   * promises detached from the foreground `share()` call. Pre-PR-G
   * `publishWorkspaceGossip` awaited both the substrate and
   * gossip legs together, which meant one slow / offline
   * allowlisted peer could hold `share()` open for up to
   * `SWM_SUBSTRATE_FANOUT_TIMEOUT_MS` (15s) — a regression from
   * the pre-rc.9 gossip-only path that returned in tens of ms.
   *
   * Now we fire substrate fan-out without awaiting it, await
   * only the (fast) gossip publish, and return. The substrate
   * promise still runs to completion in the background — its
   * bookkeeper still updates the per-cgId counter maps as each
   * peer's send completes, and its `.then()` still emits the
   * fan-out INFO summary log. Failures (which executeSubstrateFanOut
   * already swallows internally via Promise.allSettled) get a
   * defensive `.catch()` to log any escaped error without
   * crashing the unhandled-rejection handler.
   *
   * The Set holds the wrapped promises (after the bookkeeper +
   * INFO-log chain is attached) so tests can drain them via
   * `awaitInFlightSubstrateFanOuts()`. .finally() removes each
   * promise on completion so the Set stays bounded by
   * concurrency, not by cumulative shares.
   */
  protected readonly inFlightSubstrateFanOuts = new Set<Promise<void>>();
  /**
   * Member-count cap above which public CGs fall back to gossip-
   * only delivery (substrate fan-out is N-round-trips, so cost
   * grows linearly in members; gossip cost is independent of N).
   * Configurable via `DKG_SWM_SUBSTRATE_MAX_MEMBERS` env so soak
   * runs can sweep the parameter without rebuilding. Curated CGs
   * (`source: 'allowlist'`) are NOT truncated by this cap — see
   * `chooseFanOutTier` jsdoc for the rationale.
   */
  protected readonly swmSubstrateMaxMembers = readNonNegativeIntegerEnv('DKG_SWM_SUBSTRATE_MAX_MEMBERS', 100);
  /**
   * Per-send substrate timeout for SWM update fan-out. Matches the
   * 15s reliability SLO the messenger targets for chat. Kept as a
   * named constant so the soak script can correlate /api/slo
   * `protocols['/dkg/10.0.1/swm-update']` p99 latency against the
   * timeout budget.
   */
  static readonly SWM_SUBSTRATE_FANOUT_TIMEOUT_MS = 15_000;

  /**
   * Per-curator-peer timeout for the STRICT curator-ack gate on a private-CG
   * write (OT-RFC-49 curator-leader). Shorter than the 15s fan-out budget
   * because it sits synchronously on the HTTP write path: too long makes a
   * write hang when the curator is slow/unreachable; too short produces false
   * `unconfirmed` errors for a curator that would have applied it. 5s is the
   * default; callers may override via `share({ curatorAckTimeoutMs })`.
   */
  static readonly SWM_CURATOR_ACK_TIMEOUT_MS = 5_000;

  /**
   * Lazy CGMemberEnumerator — single instance per agent. Holds the
   * 60s membership cache shared across every share to the same
   * cgId within a window. See {@link getOrCreateCGMemberEnumerator}.
   */
  protected cgMemberEnumerator?: CGMemberEnumerator;

  /**
   * Lazy SwmAckQuorum — single instance per agent. Tracks
   * outstanding SWM shares to compute per-share delivery quorum
   * across the gossip + substrate hybrid (rc.9 PR-D, RFC-003
   * §4.2 + §5). Substrate-acked peers from PR-C's
   * `executeSubstrateFanOut` pre-populate the `acked` set so the
   * gossip-side `PROTOCOL_SWM_SHARE_ACK` arrivals fill in the
   * remaining gap. See {@link getOrCreateSwmAckQuorum}.
   */
  protected swmAckQuorum?: SwmAckQuorum;
  protected swmAckQuorumTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Active SWM sender-side peer outcome cache. Public CG fan-out uses this
   * to keep stale/flapping subscriber peers out of the short-term
   * substrate/ACK set without changing private allowlist semantics.
   */
  protected swmFanoutPeerSelector?: SwmFanoutPeerSelector;
  /**
   * Period at which `SwmAckQuorum.tick()` runs. Picked to match
   * RFC-003 §5.2 ("watchdog tick: 5s") — a finer cadence buys
   * nothing useful (watchdogMs is 30s by default, deadlineHardMs
   * is 5min, so 5s is already 6x and 60x resolution respectively).
   */
  static readonly SWM_ACK_QUORUM_TICK_MS = 5_000;

  /** Maximum expired SWM operations selected in one cleanup batch. */
  static readonly SWM_CLEANUP_BATCH_SIZE = 250;
  /**
   * Hard ceiling on how long the SWM TTL cleanup keeps a StorageACK copy
   * whose Knowledge Asset never reached this core's VM (default 90 days,
   * three mainnet epochs) when its ledger record names no target on chain, or this
   * node does not ask the chain about its copies. Any other copy stays until the KA is
   * confirmed here, overtaken, or found absent on chain twice. ACK signatures carry no chain deadline.
   */
  static readonly STORAGE_ACK_RETENTION_MAX_MS = readPositiveSafeIntegerEnv(
    'DKG_STORAGE_ACK_RETENTION_MAX_MS',
    90 * 24 * 60 * 60_000,
  );
  /** Period of the ACK promotion audit (core-hosted backfill + watchdog). */
  static readonly VM_PROMOTION_AUDIT_INTERVAL_MS = readPositiveSafeIntegerEnv(
    'DKG_VM_PROMOTION_AUDIT_INTERVAL_MS',
    15 * 60_000,
  );
  /**
   * A signed ACK copy this young may still land (quorum round plus inclusion),
   * so a same-version request with different content cannot replace it yet.
   */
  static readonly STORAGE_ACK_PENDING_TX_WINDOW_MS = readPositiveSafeIntegerEnv(
    'DKG_STORAGE_ACK_PENDING_TX_WINDOW_MS',
    5 * 60_000,
  );
  /** An ACKed KA not in VM this long after its ACK is reported as stalled. */
  static readonly VM_PROMOTION_STALL_THRESHOLD_MS = readPositiveSafeIntegerEnv(
    'DKG_VM_PROMOTION_STALL_THRESHOLD_MS',
    30 * 60_000,
  );
  /** Graphs one audit pass may record as core-hosted (bounded RPC). */
  static readonly VM_PROMOTION_AUDIT_MAX_RECORDS = 32;
  /**
   * Per-KA chain registration reads one audit pass may spend. The pass stops
   * at the first copy it has no budget for and the next pass resumes there,
   * so the keyset rotation reaches every copy.
   */
  static readonly VM_PROMOTION_AUDIT_MAX_CHAIN_CHECKS = 32;
  /** Ledgered copies one audit pass examines (local reads only), keyset paged. */
  static readonly VM_PROMOTION_AUDIT_PAGE_SIZE = 1_000;
  /** Max ledger rows checked for VM promotion in one graph-scoped store query. */
  static readonly VM_PROMOTION_AUDIT_PROMOTED_BATCH_SIZE = 64;
  /** Ledger namespaces one backfill pass pages through. */
  static readonly VM_PROMOTION_BACKFILL_PAGE_SIZE = 256;
  /** Per-asset VM reconciles one audit pass may run for landed copies. */
  static readonly VM_PROMOTION_AUDIT_MAX_RECONCILES = 16;
  /** Ledgered update copies one pending-update run pages through (keyset). */
  static readonly VM_PROMOTION_UPDATE_PAGE_SIZE = 64;
  /** Pending-update lane: chain reads and per-asset reconciles per run. */
  static readonly VM_PROMOTION_UPDATE_MAX_CHECKS = 8;

  /**
   * Phase B — chain-driven VM reconciliation sweep cadence. The periodic sweep
   * is the safety net behind the live `KnowledgeAssetRegisteredToContextGraph`
   * nudge: it guarantees eventual reconciliation even if an event was missed or
   * a fetch transiently failed. Env-overridable for ops tuning.
   */
  static readonly VM_RECONCILE_SWEEP_INTERVAL_MS =
    Number(process.env['DKG_VM_RECONCILE_INTERVAL_MS']) || 60_000;
  // The periodic sweep is a missed-event safety net, not startup readiness.
  // Spread its first run across the configured cadence so a rolling fleet
  // restart does not immediately launch a full reconciliation scan on every
  // node. Live chain nudges remain available from startup.
  static readonly VM_RECONCILE_STARTUP_MAX_DELAY_MS =
    resolveVmReconcileStartupMaxDelayMs(
      process.env['DKG_VM_RECONCILE_STARTUP_MAX_DELAY_MS'],
      DKGAgentBase.VM_RECONCILE_SWEEP_INTERVAL_MS,
    );
  static readonly VM_RECONCILE_NEGATIVE_BACKOFF_BASE_MS =
    Math.max(5_000, DKGAgentBase.VM_RECONCILE_SWEEP_INTERVAL_MS);
  static readonly VM_RECONCILE_NEGATIVE_BACKOFF_MAX_MS = (() => {
    const configured = Number(process.env['DKG_VM_RECONCILE_BACKOFF_MAX_MS']);
    return Number.isFinite(configured) && configured > 0
      ? configured
      : 10 * 60_000;
  })();
  /** Maximum unbound subscription read-authority/binding attempts per periodic sweep. */
  static readonly VM_RECONCILE_UNBOUND_BATCH_SIZE = 8;
  static readonly VM_RECONCILE_CACHE_MAX_ENTRIES = readPositiveSafeIntegerEnv(
    'DKG_VM_RECONCILE_CACHE_MAX_ENTRIES',
    1_000,
  );
  static readonly VM_RECONCILE_CG_STATE_MAX_ENTRIES = readPositiveSafeIntegerEnv(
    'DKG_VM_RECONCILE_CG_STATE_MAX_ENTRIES',
    1_000,
  );
  /** Maximum peers connected/probed/transported by one exact-recovery pass. */
  static readonly VM_RECONCILE_EXACT_PEER_MAX = 3;
  /** How long a clean legacy exact-filter miss suppresses one peer. */
  static readonly VM_RECONCILE_EXACT_CAPABILITY_TTL_MS = 10 * 60_000;
  /** Transport affinity is short-lived and never establishes asset coverage. */
  static readonly VM_RECONCILE_PUBLIC_CORE_TRANSPORT_TTL_MS = 2 * 60_000;
  /** Bounded proof universe retained across passes; transport still uses the cap above. */
  static readonly VM_RECONCILE_EXACT_ROSTER_MAX = MAX_CONTEXT_GRAPH_PARTICIPANT_AGENTS;
  static readonly VM_RECONCILE_QUEUE_MAX_PENDING =
    Math.max(1, Number(process.env['DKG_VM_RECONCILE_QUEUE_MAX_PENDING']) || 256);
  /**
   * Maximum chain ordinals one CG may process before yielding the single VM
   * worker. Ten keeps exact missing-KA pulls useful while bounding cross-CG
   * latency and the per-request UAL filter.
   */
  static readonly VM_RECONCILE_BATCH_SIZE =
    Math.max(1, Number(process.env['DKG_VM_RECONCILE_BATCH_SIZE']) || 10);
  /** Maximum bound graphs one timer sweep admits before yielding to live work. */
  static readonly VM_RECONCILE_PERIODIC_BOUND_BATCH_SIZE = readPositiveSafeIntegerEnv(
    'DKG_VM_RECONCILE_PERIODIC_BOUND_BATCH_SIZE',
    8,
  );
  /** Hard ceiling: RS heal is best-effort maintenance and must stay bounded. */
  static readonly RS_HEAL_BATCH_MAX = 64;
  /**
   * Maximum stranded KCs one RS-heal pass may inspect before yielding. RS heal
   * is periodic repair work, so bounding each pass keeps foreground publish,
   * SWM and gossip operations from competing with an entire historical backlog.
  */
  static readonly RS_HEAL_BATCH_SIZE = Math.min(
    DKGAgentBase.RS_HEAL_BATCH_MAX,
    readPositiveSafeIntegerEnv('DKG_RS_HEAL_BATCH_SIZE', 8),
  );
  /** Bounded per-CG keyset cursor retention for the independent RS-heal pager. */
  static readonly RS_HEAL_CG_STATE_MAX_ENTRIES = Math.min(
    10_000,
    readPositiveSafeIntegerEnv('DKG_RS_HEAL_CG_STATE_MAX_ENTRIES', 1_000),
  );
  /**
   * Parallel ordinal work per CG. Combined with the default two-CG dispatcher
   * concurrency this caps chain/store pressure at ten in-flight ordinals.
   */
  static readonly VM_RECONCILE_ORDINAL_CONCURRENCY =
    Math.max(1, Number(process.env['DKG_VM_RECONCILE_ORDINAL_CONCURRENCY']) || 5);
  /** Keep a slow peer recovery for one CG from blocking every other CG. */
  static readonly VM_RECONCILE_CONCURRENCY =
    Math.max(1, Number(process.env['DKG_VM_RECONCILE_CONCURRENCY']) || 2);
  static readonly VM_RECONCILE_MAX_FOREGROUND_BURST =
    Math.max(1, Number(process.env['DKG_VM_RECONCILE_MAX_FOREGROUND_BURST']) || 8);
  static readonly VM_RECONCILE_SHUTDOWN_TIMEOUT_MS =
    Math.max(1, Number(process.env['DKG_VM_RECONCILE_SHUTDOWN_TIMEOUT_MS']) || 5_000);
  static readonly RANDOM_SAMPLING_SHUTDOWN_TIMEOUT_MS =
    Math.max(1, Number(process.env['DKG_RANDOM_SAMPLING_SHUTDOWN_TIMEOUT_MS']) || 5_000);
  static readonly CORE_HOST_RECORDING_DRAIN_TIMEOUT_MS =
    Math.max(1, Number(process.env['DKG_CORE_HOST_RECORDING_DRAIN_TIMEOUT_MS']) || 5_000);
  /**
   * Blocks a completed ordinal must be buried by before its watermark advance
   * commits (reorg gate). The data is promoted to VM eagerly; only the cursor
   * advance waits. Observation-block based (see `reconcileChainOrdinal`), so
   * this is effectively "wait N blocks of chain progress after we observed the
   * registration before trusting the watermark".
   */
  static readonly VM_RECONCILE_CONFIRMATION_DEPTH =
    Number(process.env['DKG_VM_RECONCILE_CONFIRMATION_DEPTH']) || 5;
  /**
   * #2858 — confirmed VM copies waiting for a refresh after a KA update, held
   * process-wide. Each entry is one (graph, KA) pair, a few hundred bytes. A
   * full set refuses a new target, which holds the update event lane at that
   * event until targets settle or are given up.
   */
  static readonly VM_REFRESH_MAX_ENTRIES = 4096;
  /**
   * #2858 — age, from its first offer, at which a refresh target that never
   * settled is given up (an unreachable holder, a graph whose pass no longer
   * runs). It then no longer holds the event lane's persisted cursor or a
   * slot, and its copy waits for the KA's next update or an asset fetch.
   */
  static readonly VM_REFRESH_MAX_AGE_MS = 24 * 60 * 60_000;
  /**
   * Refresh attempts one refresh worker runs for its graph. Each is a few
   * chain reads plus one exact fetch that asks at most
   * `VM_RECONCILE_EXACT_PEER_MAX` peers; more due targets continue in the
   * graph's next pass.
   */
  static readonly VM_REFRESH_MAX_PER_PASS = 2;
  /**
   * Refresh workers running at once across graphs. A worker runs beside its
   * graph's reconcile pass, never inside it, so this keeps the lane within the
   * dispatcher's own concurrency.
   */
  static readonly VM_REFRESH_MAX_WORKERS = 2;
  /**
   * Wall clock for each network step of a refresh attempt that runs before
   * any data moves: resolving the graph's curators, and connecting, probing
   * and admitting one candidate peer. Without it these steps follow only the
   * VM lifecycle signal, which never fires in normal operation, and a libp2p
   * dial given a caller signal has no deadline of its own, so one peer that
   * cannot be reached held the whole attempt. A peer past it is skipped for
   * the next candidate; curator resolution past it falls back to connected
   * peers.
   */
  static readonly VM_REFRESH_PEER_STEP_TIMEOUT_MS = 20_000;
  /** Bound each chain read independently of the longer transfer budget. */
  static readonly VM_REFRESH_CHAIN_READ_TIMEOUT_MS = 20_000;
  /**
   * Backstop for one whole refresh attempt, above the per-step bounds and the
   * durable sync's own transfer budget for up to `VM_RECONCILE_EXACT_PEER_MAX`
   * peers. An attempt past it is retried after backoff.
   */
  static readonly VM_REFRESH_ATTEMPT_TIMEOUT_MS = 10 * 60_000;
  /**
   * Delay before refreshing a copy whose workspace already stages a newer
   * version: mostly another lane promotes it within seconds, and nothing is left
   * to do. It protects nothing: this node's own update is left alone while it is
   * open (`openOwnUpdate`), and a core's StorageACK pending-update lane writes
   * the same chain-verified version under the same lock, whichever comes first.
   */
  static readonly VM_REFRESH_STAGED_GRACE_MS = 10_000;

  static readonly LIST_CONTEXT_GRAPHS_CACHE_TTL_MS =
    // A full catalogue scan enriches every globally known graph and is
    // intentionally expensive. Keep repeat UI/CLI reads off the store for one
    // minute by default; operators can still shorten the window or set it to
    // zero through the existing environment override.
    readNonNegativeNumberEnv('DKG_LIST_CONTEXT_GRAPHS_CACHE_TTL_MS', 60_000);
  static readonly LIST_CONTEXT_GRAPHS_CACHE_MAX =
    Math.max(1, Number(process.env['DKG_LIST_CONTEXT_GRAPHS_CACHE_MAX']) || 32);
  static readonly LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS =
    Math.max(1, Number(process.env['DKG_LIST_CONTEXT_GRAPHS_ROW_BUDGET_MS']) || 200);
  static readonly LIST_CONTEXT_GRAPHS_SCAN_BUDGET_MS =
    Math.max(1, Number(process.env['DKG_LIST_CONTEXT_GRAPHS_SCAN_BUDGET_MS']) || 5_000);
  static readonly LIST_CONTEXT_GRAPHS_AUTH_BUDGET_MS =
    Math.max(1, Number(process.env['DKG_LIST_CONTEXT_GRAPHS_AUTH_BUDGET_MS']) || 5_000);
  /**
   * Per-row list enrichment can issue several store queries. Keep the aggregate
   * fan-out comfortably below the store scheduler's normal-queue limit even on
   * nodes that have discovered hundreds of context graphs.
   */
  static readonly LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY =
    Math.min(8, Math.max(
      1,
      Math.floor(Number(process.env['DKG_LIST_CONTEXT_GRAPHS_ROW_CONCURRENCY']) || 4),
    ));

  protected messageHandler: MessageHandler | null = null;
  protected chainPoller: ChainEventPoller | null = null;
  protected legacyPublishHandler?: PublishHandler;
  /** Owns peer-event admission for the current node lifetime. */
  protected peerSyncSession = PeerSyncSession.stopped();
  protected swmCleanupTimer: ReturnType<typeof setInterval> | null = null;
  /** Single-flight guard for SWM expiry cleanup. */
  protected swmCleanupInFlight: Promise<number> | null = null;
  /** Phase B — periodic chain-driven VM reconciliation sweep timer. */
  protected vmReconcileTimer: ReturnType<typeof setInterval> | null = null;
  /** One host-owned runtime for foreground dispatch and retained sweep admission. */
  protected vmReconcileScheduling?: VmReconcileSchedulingRuntime<ContextGraphReconcileResult>;
  /** Node-owned cancellation, generation fencing and physical retirement. */
  protected readonly workLifetime = new AgentWorkLifetime();
  /** Admitted authenticated graph-scoped stores must physically drain before backing-store teardown. */
  protected graphScopedStoreClosed = false;
  /** True only after startup has installed every dependency the VM worker uses. */
  protected vmReconcileRuntimeReady = false;
  /** Deterministically staggered cold-start prime, separate from the interval. */
  protected vmReconcileStartupTimer: ReturnType<typeof setTimeout> | null = null;
  /** Phase B — in-memory reconcile cursor per local CG id (watermark + `ahead`). */
  protected readonly reconcileCursors = new Map<string, CursorState>();
  /**
   * RFC-64 selected-only VM progress is separate from membership subscriptions.
   * Each entry is fenced by the exact chain deployment, numeric chain binding,
   * and a monotonically increasing process-local generation; its watermark is
   * persisted in a dedicated non-subscription record when the configured store
   * supports it.
   */
  protected readonly selectedVmReconcileCursors = new Map<string, {
    record: SelectedVmReconcileCursorRecord;
    cursor: CursorState;
    bindingGeneration: number;
  }>();
  protected selectedVmReconcileBindingGeneration = 0;
  /** Bounded root bookkeeping for sibling cleanup only; never currentness authority. */
  protected readonly recentReconciledUals = new RecentUalSet();
  /** Bounded same-finalized-block leases; never durable across a stagnant head. */
  protected readonly vmReconcileFinalizedSlotEvidence =
    new RecentReconcileEvidenceMap<{
      kaId: bigint;
      snapshot: KnowledgeAssetVersionSnapshot;
    }>();
  /**
   * In-flight core-hosted recordings awaited by the StorageACK finality gate
   * and the ACK promotion audit. Tracked so graceful stop() can flush the
   * host-only `coreHosted` flag before teardown.
   */
  protected readonly coreHostRecordings = new Set<Promise<void>>();
  /** Stop-time gate: once true, ACK hooks must not start new core-host writes. */
  protected coreHostRecordingsClosed = false;
  /** Monotonic guard: continuations from abandoned drain generations must not persist after restart. */
  protected coreHostRecordingGeneration = 0;
  /**
   * `<localCgId>\0<onChainId>` keys whose core-hosted row this process has
   * written through the strict subscription-store path. The StorageACK
   * finality gate pays that write once per graph, not once per ACK.
   */
  protected readonly coreHostedDurableRecords = new Set<string>();
  /** One in-flight finality-gate recording shared by ACKs with equivalent namespace evidence. */
  protected readonly storageAckVmPromotionFlights = new Map<string, Promise<import('./core-hosted-public-cg-record-decision.js').CoreHostedPublicCgRecordOutcome>>();
  /** Per-asset promotions requested by declined update ACKs, one per asset. */
  protected readonly storageAckPriorVersionFlights = new Map<string, Promise<unknown>>();
  /** Such promotions waiting for a slot. */
  protected readonly storageAckPriorVersionQueue = new Map<string,
    { candidate: import('./vm-promotion-audit.js').StorageAckLedgerCandidate; onChainId: string; requestingPeerId?: string }>();
  /** Fetches of such versions from the peers that ask, one per peer and asset. */
  protected readonly storageAckPriorVersionFetches = new Map<string, Promise<unknown>>();
  protected readonly hostingNamespace = new HostingNamespaceResolver();
  /** When the gate first declined a namespace for a dormant subscription row. */
  protected readonly storageAckDormantSince = new Map<string, number>();
  /** Core ACK promotion audit (core-hosted backfill + promotion watchdog). */
  protected vmPromotionAuditStartupTimer: ReturnType<typeof setTimeout> | null = null;
  protected vmPromotionAuditTimer: ReturnType<typeof setInterval> | null = null;
  protected vmPromotionAuditInFlight: Promise<void> | null = null;
  protected readonly vmPromotionAuditStatus: VmPromotionAuditStatus = createVmPromotionAuditStatus();
  /** Discovered namespaces whose backfill concluded (recorded or ineligible) in this process. */
  protected readonly vmPromotionBackfillSettled = new Set<string>();
  /** Namespaces whose backfill failed, backing off so they cannot hold every pass's slots. */
  protected readonly vmPromotionBackfillBackoff = new Map<string, { failures: number; nextAttemptAt: number }>();
  /** Keyset cursors: the backfill pages ledger namespaces, the audit ledger copies. */
  protected vmPromotionBackfillCursor = '';
  protected vmPromotionAuditCursor = '';
  protected vmPromotionUpdateCursor = '';
  /** Pending-update promotion (fast lane, VM sweep cadence). */
  protected vmPromotionUpdateTimer: ReturnType<typeof setInterval> | null = null;
  protected vmPromotionUpdateInFlight: Promise<void> | null = null;
  /** Per ACK-copy backoff for the pending-update lane. */
  protected readonly vmPromotionUpdateBackoff = new Map<string, { failures: number; nextAttemptAt: number }>();
  /** The signed-ACK ledger is initialized and pre-ledger copies grandfathered. */
  protected storageAckLedgerReady = false;
  protected storageAckLedgerReadyFlight: Promise<boolean> | null = null;
  protected readonly storageACKRegistrationRuntime = new StorageACKRegistrationRuntime();
  protected get storageAckEndpoint(): StorageACKEndpoint | null {
    return this.storageACKRegistrationRuntime.endpoint;
  }
  protected get storageAckHandlerRegistered(): boolean {
    return this.storageACKRegistrationRuntime.registered;
  }
  /** StorageACK declines per minute bucket and code, for the last hour. */
  protected readonly storageAckDeclineBuckets = new Map<number, Map<string, number>>();
  vmReconcileRotationNow(): number { return performance.now(); }
  protected readonly vmReconcileRotationPolicy = new VmRecoveryRotationPolicy({
    closed: () => this.vmReconcileRotationClosed, now: () => this.vmReconcileRotationNow(), peerId: () => this.node.peerId.toString(),
    missingInTurns: { agentsOnPeer: (peerId, signal) => this.discovery.findAgentAddressesByPeerId(peerId, { signal }) },
    maxEntries: DKGAgentBase.VM_RECONCILE_CACHE_MAX_ENTRIES, maxAdmissionCursors: DKGAgentBase.VM_RECONCILE_CG_STATE_MAX_ENTRIES,
    maxBackoffMs: DKGAgentBase.VM_RECONCILE_NEGATIVE_BACKOFF_MAX_MS, baseBackoffMs: DKGAgentBase.VM_RECONCILE_NEGATIVE_BACKOFF_BASE_MS,
  });
  protected readonly vmReconcileTransportBudgetPolicy = new VmRecoveryTransportBudgetPolicy();
  /** What a busy or broken exact-batch stream costs its peer in a graph's recovery. */
  protected readonly vmReconcileStreamSetbackPolicy = new VmRecoveryStreamSetbackPolicy();
  /** Confirmed copies behind chain updates; graph workers retry with bounded backoff (#2858). */
  protected readonly vmRefreshQueue = new VmRefreshQueue({
    maxEntries: DKGAgentBase.VM_REFRESH_MAX_ENTRIES,
    baseBackoffMs: DKGAgentBase.VM_RECONCILE_NEGATIVE_BACKOFF_BASE_MS,
    maxBackoffMs: DKGAgentBase.VM_RECONCILE_NEGATIVE_BACKOFF_MAX_MS,
    maxAgeMs: DKGAgentBase.VM_REFRESH_MAX_AGE_MS, ...VM_REFRESH_TIMES,
    onDue: () => (this as unknown as DKGAgent).triggerDueVmRefreshPasses(),
  });
  /** #2858 — the running refresh worker of each graph, at most one per graph. */
  protected readonly vmRefreshWorkers = new Map<string, Promise<void>>();
  /** Last resolved curator peers, used to keep the capped exact-recovery roster authoritative. */
  protected readonly vmReconcileCuratorPeersByCg = new Map<string, string[]>();
  /**
   * Process-local capability evidence for exact VM recovery. Entries are
   * connection-scoped so a reconnect can reevaluate a peer after a rolling
   * upgrade, and the map is bounded with the other VM recovery caches.
   */
  protected readonly vmReconcileExactPeerCapabilities = new Map<string, {
    connectionKey: string;
    expiresAt: number;
  }>();
  /** Owns process-local Core ordering and reusable-holder transitions. */
  protected vmReconcilePublicCoreTransportPreferencePolicy!: VmRecoveryCoreTransportPreferencePolicy;
  /** Exclusive peer-id cursor used to walk oversized curator registries. */
  protected readonly vmReconcileCuratorPageCursorByCg = new Map<string, string>();
  /** Bounded per-principal persistence lanes keep compensation ordered without heap backlog. */
  protected readonly contextGraphMembershipPersistence = new ContextGraphMembershipPersistScheduler();
  static readonly CONTEXT_GRAPH_MEMBERSHIP_PERSIST_SHUTDOWN_TIMEOUT_MS = 5_000;
  /**
   * Per-context-graph subscription store writes. Membership and subscription
   * lanes stay separate instances of one scheduler type: a join approval
   * enqueues a subscription write from inside a membership write, which needs
   * the two to make progress independently.
   */
  protected readonly contextGraphSubscriptionPersistence = new ContextGraphSubscriptionPersistScheduler();
  static readonly CONTEXT_GRAPH_SUBSCRIPTION_PERSIST_SHUTDOWN_TIMEOUT_MS = 5_000;
  /** Late exact responses must not mutate rotation state after shutdown begins. */
  protected vmReconcileRotationClosed = false;
  /** A single owner fences stale cleanup of both the graph gate and completed batch pauses. */
  protected readonly vmReconcileFetchCooldowns = new Map<string, {
    /** Present for a completed failed batch. In-flight and overflow gates cover the whole graph. */
    pausedOrdinals?: ReadonlyMap<number, number>;
    startedAt: number;
    owner: symbol;
  }>();
  /** Last stranded UAL visited by the bounded RS-heal sweep for each CG. */
  protected readonly rsHealCursorByCg = new Map<string, string>();
  /** Phase D/A4 — round-robin cursor over the already ordered catch-up peer list. */
  protected readonly vmReconcileCatchupPeerCursor = new Map<string, number>();
  protected readonly vmReconcileCatchupPeerOrder = new Map<string, {
    orderedPeers: string[];
    nextPeerId?: string;
    priorityRanks?: Record<string, number>;
  }>();
  protected hostModeReconcilerTimer: ReturnType<typeof setInterval> | null = null;
  protected hostModePruneTimer: ReturnType<typeof setInterval> | null = null;
  // rc.9 PR-10: joinApprovalRetryQueue + joinApprovalRetryTimer
  // deleted. The substrate's SQLite-backed ProtocolOutbox + its
  // scheduled tick (`Messenger.processOutboxTick`) replace the in-memory
  // queue: persistence across restart, generic per-protocol coverage,
  // identical backoff-ladder semantics. `listPendingJoinApprovalRetries`
  // reads the approvals that still wait there.
  /**
   * Periodic tick driving `Messenger.processOutboxTick` for the
   * Universal Messenger substrate outbox (rc.9 PR-3+). The
   * rc.8-era chat-specific `MessageOutbox` was deleted in PR-3 in
   * favour of the substrate's SQLite-backed generic outbox; the
   * substrate now carries every short-message protocol that opts
   * onto `/dkg/10.0.x` with x ≥ 1.
   */
  protected messengerOutboxTimer: ReturnType<typeof setInterval> | null = null;
  protected randomSamplingRuntime: RandomSamplingRuntime | null = null;
  // #894 / Codex PR #901 round-3 :1685: `ensureProfile()` is a mutating
  // multi-tx flow (createProfile + stake) that can legitimately outlast the
  // boot read-timeout. Guards against the boot path AND the StorageACK retry
  // re-submitting `ensureProfile()` while a prior one may still be settling on
  // chain — which would risk a duplicate profile / double-stake.
  protected profileProvisioningInFlight = false;
  /** The only way to change what the node syncs. */
  protected readonly configOwner: AgentConfigOwner;
  /** The view of its owner, to read. */
  protected readonly config: ResolvedDKGAgentConfig;
  /** The runner reports its attempts here and the store step what it stored; `sync_progress` reads it. */
  protected readonly durableRecoveryProgress: DurableRecoveryProgress;
  protected readonly durableRecovery: DurableRecoveryRunner;
  protected started = false;
  /**
   * Lazily resolved so partial test hosts built on the prototype (and any
   * configuration that predates the resolved field) still receive the
   * validated package defaults instead of `undefined` deadlines.
   */
  protected chainAuthorityReadBudgetsV1?: ChainAuthorityReadBudgets;
  /** Every request-scoped chain authority read on this agent shares these deadlines. */
  get chainAuthorityReadBudgets(): ChainAuthorityReadBudgets {
    this.chainAuthorityReadBudgetsV1 ??= this.config?.chainAuthorityReadBudgets
      ?? resolveChainAuthorityReadBudgets(this.config?.chainConfig);
    return this.chainAuthorityReadBudgetsV1;
  }
  /**
   * One OT-RFC-64 persistence owner for the inventory lease and every resource
   * protected by it. Agents without dataDir remain deliberately dormant.
   */
  protected rfc64PersistenceV1?: Rfc64PersistenceV1;
  /** Explicit owner for finalization persistence and network identity lifetimes. */
  protected readonly finalizationRuntime = new FinalizationRuntime();
  /** Single owner for RFC-64 public transport, authority refresh, and persistence. */
  protected rfc64PublicCatalogOwnerV1!: Rfc64PublicCatalogWorkloadOwnerV1;
  /** Authority-read scheduling is owned by the public-catalog workload owner. */
  protected get rfc64AuthorityReadCoordinatorV1() {
    return this.rfc64PublicCatalogOwnerV1.authorityReads;
  }
  /** Compatibility view for catalog methods that operate on the active service. */
  protected get rfc64PublicCatalogServiceV1(): Rfc64PublicCatalogServiceV1 | undefined {
    return this.rfc64PublicCatalogOwnerV1?.service;
  }
  /** One explicit serializer and physical drain boundary for every catalog mutation. */
  protected readonly rfc64CatalogMutationCoordinatorV1 =
    new Rfc64CatalogMutationCoordinatorV1();
  /** One explicit owner for observer, receiver, supervisor, and mutation lifetimes. */
  protected rfc64CatalogRuntimeV1!: Rfc64CatalogRuntimeV1;
  /** One agent-owned scope and terminal-evidence boundary for shadow rollout. */
  protected rfc64CatalogShadowObservabilityV1!:
    Rfc64CatalogShadowObservabilityRuntimeV1;
  /** Caller-priority-preserving owner for RFC-64 responsibility reconciliation. */
  protected readonly rfc64BackgroundWorkDispatcherV1 =
    new Rfc64BackgroundWorkDispatcherV1((key, error) => {
      this.log.warn(
        createOperationContext('system'),
        `RFC-64 background responsibility work failed for ${JSON.stringify(key)}: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    });
  /** Exact process-local post-verification evidence, keyed by applied head. */
  protected readonly rfc64PublicCatalogSynchronizationEvidenceV1 =
    new Map<string, Rfc64CatalogSynchronizationEvidenceV1>();
  /** Bounded process-local terminal receiver failures, keyed by announced head. */
  protected readonly rfc64PublicCatalogReconciliationFailuresV1 =
    new Rfc64PublicCatalogReconciliationFailureRegistryV1();
  /**
   * Subscription INTENT per context graph. Durable across `stop()`/`start()`
   * (restart contract on {@link DKGAgentBase}): only the gossip wiring derived
   * from it is session-scoped and re-established by `start()`.
   */
  protected readonly subscribedContextGraphs = new VersionedSubscriptionRegistry();
  /**
   * Process-local fence for a registration operation whose durable marker has moved (or is about to move)
   * to `pending`. Authority and policy readers use this to fail closed without launching reverse-name or
   * finalized-index RPC discovery while the owning request is already resolving the chain state.
   */
  protected readonly contextGraphRegistrationsInFlight = new Set<string>();
  /** Pending graphs that are on chain with other members or another policy than here. */
  protected readonly contextGraphRegistrationsUnused: import('./context-graph-open-registration.js').UnusedRegistrations = new Map();
  /** Canonical owner of the process-local projection of durable create facts. */
  protected readonly localContextGraphProvenance = new LocalContextGraphProvenance();
  /** Process-local reverse candidates plus the monotonic binding fence. */
  protected readonly contextGraphBindingState = new ContextGraphBindingState();
  protected contextGraphSubscriptionRehydrationStatus: ContextGraphSubscriptionRehydrationInternalStatus | null = null;
  /** Canonical dormant classification; public status arrays are projections. */
  protected readonly contextGraphSubscriptionDormancyById = new Map<string, ContextGraphDormancyReason>();
  /** Detached owner for post-readiness persisted-subscription authority recovery. */
  protected contextGraphSubscriptionAuthorityRecoveryRuntime?:
    CoalescingRecurringTask;
  /** Rows the startup pass left dormant without their chain name binding, asked again once started. */
  protected readonly contextGraphSubscriptionNameBindingRetryIds = new Set<string>();
  /** Detached owner that drains activation-cap subscriptions as slots become safe. */
  protected contextGraphSubscriptionRehydrationPromotionRuntime?:
    CoalescingRecurringTask;
  /** Non-hosted rows currently consuming a rolling rehydration slot. */
  protected readonly contextGraphSubscriptionRehydrationSlotIds = new Set<string>();
  /** Non-hosted rows waiting behind the rolling rehydration cap. */
  protected readonly contextGraphSubscriptionRehydrationPendingIds = new Set<string>();
  /** Which waiting row rolling activation checks next, and how soon; made anew when a start retires the runtime before. */
  protected contextGraphSubscriptionRollingChecks = new RollingSubscriptionChecks();
  protected readonly contextGraphSubscriptionRehydrationAccountedIds = new Set<string>();
  protected readonly contextGraphSubscriptionActivations = new ContextGraphSubscriptionActivations({
    subscribedContextGraphs: this.subscribedContextGraphs,
    contextGraphSubscriptionDormancyById: this.contextGraphSubscriptionDormancyById,
    contextGraphSubscriptionRehydrationPendingIds: this.contextGraphSubscriptionRehydrationPendingIds,
    contextGraphSubscriptionRehydrationSlotIds: this.contextGraphSubscriptionRehydrationSlotIds,
    contextGraphSubscriptionRehydrationAccountedIds: this.contextGraphSubscriptionRehydrationAccountedIds,
    getStatus: () => this.contextGraphSubscriptionRehydrationStatus,
    setStatus: status => { this.contextGraphSubscriptionRehydrationStatus = status; },
    slotReleased: () => this.contextGraphSubscriptionRehydrationPromotionRuntime?.request(),
    clearPersistRevision: id => (this as unknown as DKGAgent).clearContextGraphSubscriptionPersistRevisionStateIfIdle(id),
    publish: id => this.eventBus.emit(DKGEvent.CONTEXT_GRAPH_SUBSCRIPTION_ACTIVATED, { contextGraphId: id }),
  });
  protected readonly contextGraphSubscriptionPersistRevisions = new Map<string, number>();
  protected readonly contextGraphSubscriptionPersistAppliedRevisions = new Map<string, number>();
  protected readonly contextGraphSubscriptionPersistCanceledRevisions = new Map<string, number>();
  protected readonly contextGraphSubscriptionPersistPendingRevisions = new Map<string, Set<number>>();
  protected readonly listContextGraphsCache = new Map<string, {
    expiresAt: number;
    rows: Array<Record<string, unknown>>;
  }>();
  protected readonly listContextGraphsInFlight = new Map<string, Promise<Array<Record<string, unknown>>>>();
  protected listContextGraphsCacheGeneration = 0;

  /**
   * Ask rolling activation for one row the activation cap left dormant. The
   * row is checked before the rest of the backlog, whose checks are paced.
   */
  protected requestContextGraphSubscriptionPromotion(contextGraphId: string): void {
    this.contextGraphSubscriptionRollingChecks.prefer(contextGraphId);
    this.contextGraphSubscriptionRehydrationPromotionRuntime?.request();
  }

  /**
   * Close the runtime of rolling activation that a run before this start left.
   * The order, the pace and the report totals of its checks end with it: an
   * agent that is started again inherits none of them, while a row asked for
   * during this start is remembered for the runtime that follows.
   */
  protected async retireContextGraphSubscriptionPromotionRuntime(): Promise<void> {
    this.contextGraphSubscriptionRollingChecks = new RollingSubscriptionChecks();
    await this.contextGraphSubscriptionRehydrationPromotionRuntime?.close();
  }

  protected listContextGraphsCacheNow(): number {
    return performance.now();
  }

  protected listContextGraphsCacheAllowed(): boolean {
    if (this.config.store) {
      return false;
    }
    const storeConfig = this.config.storeConfig;
    if (!storeConfig) return true;
    if (isExternalBackend(storeConfig.backend)) return storeConfig.options?.managedByDkg === true;
    return isLocalOxigraphConfig(storeConfig);
  }

  protected invalidateListContextGraphsCache(): void {
    this.listContextGraphsCacheGeneration += 1;
    this.listContextGraphsCache.clear();
    this.listContextGraphsInFlight.clear();
  }

  /**
   * Oversize tombstone log — lazily constructed so every sync-ingest seam
   * shares one bounded ring + JSONL file (OT-RFC-56 §4.2). See
   * sync/oversize-filter.ts for the guard this records for.
   */
  private oversizeTombstoneLogInstance?: OversizeTombstoneLog;
  protected get oversizeTombstoneLog(): OversizeTombstoneLog {
    if (!this.oversizeTombstoneLogInstance) {
      this.oversizeTombstoneLogInstance = new OversizeTombstoneLog({
        dataDir: this.config.dataDir,
        logWarn: (message) => this.log.warn(createOperationContext('sync'), message),
      });
    }
    return this.oversizeTombstoneLogInstance;
  }

  /** Sync-ingest store insert (durable sync + registry meta pulls). Guarded by the oversize filter (OT-RFC-56): quads with
   * a literal over the protocol size limit are dropped + tombstoned BEFORE the insert, so the sync cursor can pass them. */
  protected async insertSyncedQuadsAndInvalidateListCache(quads: Quad[], { fromPeerId, ...options }: QueryOptions & { fromPeerId?: string } = {}): Promise<void> {
    const admitted = await admitPeerPage(this as unknown as PeerMetadataHost, quads, fromPeerId);
    const { quads: kept, publishedElsewhere } = await withoutOwnAssetRecords(this.store, await admitRootScopedMetadata(this.store, admitted.quads, options), () => this.ownAuthors(), options);
    const inserted = await storeAgentProfileQuads(this.store, kept, (writes) => insertWithOversizeGuard(
      (kept) => this.store.insert(kept, options),
      writes, { recordDrops: (drops, seam) => this.oversizeTombstoneLog.record(drops, seam) }, 'durable-sync',
    ), { ...options, syncPage: true });
    if (inserted.length > 0) {
      try { await compactSyncedPrivateRosterGenerations(this.store, inserted, options); await settlePeerMetadata(this.store, admitted, (id) => this.contextGraphMetaProjection.markDirty(id)); }
      finally { this.invalidateListContextGraphsCache(); }
    }
    if (publishedElsewhere.length > 0) (this as unknown as DKGAgent).recordPublishesElsewhere(publishedElsewhere);
    askCuratorsForMembers(this as unknown as PeerMetadataHost, admitted.askCurator);
  }
  protected ownAuthors(): (string | undefined)[] { return [...this.localAgents.keys(), this.defaultAgentAddress, this.node.peerId]; }
  protected get gossipRegistered() { return this.gossipSession.gossipRegistered; }
  protected get sharedMemoryGossipRegistered() { return this.gossipSession.sharedMemoryGossipRegistered; }

  /** Retire the owner without touching durable subscription or host-mode intent. */
  protected retireGossipSession(): void {
    this.gossipSession.retire();
    this.gossipSession = new GossipSession();
  }
  protected readonly seenOnChainIds = new Set<string>();
  /**
   * Chain-public facts per on-chain Context Graph id (decimal), merged from the
   * live `ContextGraphCreated` tail and ContextGraphStorage enumeration. Feeds
   * the `onChain` field of `listContextGraphs` rows and the proof of off-chain
   * on-chain id claims (indexed by committed name hash for that); never an
   * authority input on its own.
   */
  protected readonly onChainContextGraphFacts = new SlotFactsIndex<OnChainContextGraphFacts>();
  /** Lazily built ContextGraphStorage id enumeration (historical discovery). */
  protected contextGraphStorageDiscovery?: ContextGraphStorageDiscovery | null;
  /** One-shot guard for the "ContextGraphNameRegistry is not in the Hub" notice. */
  protected contextGraphNameRegistryAbsenceLogged = false;
  /**
   * OT-RFC-38 / LU-6 Phase B — reverse index from `onChainHash` (the
   * curator-committed wire id) to the local cleartext id. Lets the
   * receive path translate a wire-form envelope back to the local CG
   * record in O(1) without scanning `subscribedContextGraphs`. The
   * canonical write site is wherever `subscribedContextGraphs.onChainHash`
   * is set (chain-event handler, register-on-chain success path, join-
   * approved payload handler) — direct writes elsewhere can drift, so
   * keep the two maps in lockstep via {@link recordCgWireId}. Keyed
   * by lowercase 0x-prefixed hex.
   */
  protected readonly wireIdToLocalCgId = new Map<string, string>();
  /**
   * OT-RFC-38 / LU-6 Phase B — curator-side beacon registry.
   *
   * Each CG the local node CREATED that wants pre-registration
   * auto-host registers an entry here. The periodic re-announce
   * timer (see {@link beaconReannounceTimer}) iterates this map
   * every {@link BEACON_REANNOUNCE_INTERVAL_MS} and broadcasts a
   * fresh-`ts`-signed beacon for each entry on the global
   * `dkg/cg-discovery` topic so cores joining the network late can
   * still discover and auto-host the CG before the curator pays
   * gas to register it on chain.
   *
   * Keyed by LOCAL CG id (cleartext or hash, whatever the create
   * flow recorded). Values include the wire id (always the hash)
   * the curator commits to so re-announces don't have to re-derive.
   *
   * Lifecycle:
   *   - `registerCgForBeaconAnnouncement` (called from
   *     `createContextGraph` for curated CGs) inserts.
   *   - `unregisterCgFromBeaconAnnouncement` (called from CG
   *     deletion / unsubscribe paths) removes.
   *   - Stays populated AFTER on-chain registration so cores that
   *     came online after the `ContextGraphCreated` event was
   *     emitted (and rolled off the chain poller's lookback window)
   *     still get the beacon — chain events are the primary path
   *     but beacons are the safety net.
   */
  protected readonly beaconRegistry = new Map<string, {
    wireId: string;
    curatorEoa: string;
    signerPrivateKey?: string;
    accessPolicy: number;
  }>();
  /**
   * OT-RFC-38 / LU-6 Phase B — core-side reverse map: which curator
   * EOA last beaconed each wire id. Populated by the beacon
   * listener; consulted by {@link ingestSwmHostModeEnvelope} when
   * the CG is NOT yet on-chain-registered, so the per-curator
   * sliding-window budget (see {@link DiscoveryRateLimit}) can be
   * applied against the wallet that authored the beacon — not
   * against the libp2p peer id (which rotates and can't be tied
   * to identity / abuse history).
   */
  protected readonly beaconCuratorByWireId = new Map<string, string>();
  /**
   * OT-RFC-38 / LU-6 — replay-defence cache for signed
   * `swm-host-catchup` requests. Tracks recent (requesterEoa, nonce)
   * pairs so a request lifted off the wire can't be replayed against
   * the same responder while the freshness window is still open.
   * See {@link CatchupReplayGuard}.
   */
  protected readonly catchupReplayGuard = new CatchupReplayGuard();
  /**
   * OT-RFC-38 LU-11 / OT-RFC-39 — separate replay LRU for the chunk
   * sync verb. Kept distinct from the host-catchup guard so a single
   * EOA's two concurrent streams (one for the LU-6 envelope catchup,
   * one for per-chunk backfill) never collide on nonce uniqueness.
   */
  protected readonly ciphertextChunkCatchupReplayGuard = createCiphertextChunkCatchupReplayGuard();
  /**
   * OT-RFC-38 / LU-6 Phase B — periodic beacon re-announce timer
   * (curators only). See {@link beaconRegistry} jsdoc.
   */
  protected beaconReannounceTimer?: ReturnType<typeof setInterval>;
  /**
   * PR feat/chain-agents-cg-phonebook — periodic agent-profile
   * heartbeat. Re-publishes the profile to the `agents` Context
   * Graph on `AGENT_PROFILE_HEARTBEAT_MS` cadence (operator
   * override via `config.network.agentProfileHeartbeatMs`; `0`
   * disables). Undefined until {@link start} runs and `null` after
   * {@link stop} clears it.
   */
  protected agentProfileHeartbeatTimer?: ReturnType<typeof setInterval>;
  /**
   * Heartbeat-tick coalescing flag. When a heartbeat is already
   * in flight, the next tick logs + skips instead of queueing — this
   * keeps the queue depth at 1 even if publish latency exceeds the
   * heartbeat cadence (slow chain RPC, congested gossip mesh).
   *
   * NOT a correctness gate against concurrent `publishProfile()`
   * callers — startup, key-rotation, and revocation also call
   * `publishProfile()` directly, and they bypass this flag. The
   * correctness gate is the `publishProfileTail` mutex below.
   */
  protected agentProfileHeartbeatInFlight = false;
  /**
   * Serialization mutex for `publishProfile()`. Tail-promise chain:
   * each new caller `await`s the prior call (success or failure) and
   * only then runs its own publish. Codex review of PR #700 round 2
   * flagged that the heartbeat-only inFlight guard left a race
   * window between the heartbeat tick and the existing `startup` /
   * key-rotation / revocation callers, both of which mutate
   * `ProfileManager.currentKcId` and rewrite the registry triples
   * on every call. Serializing inside `publishProfile()` covers
   * every entry point at the lowest level instead of duplicating
   * the guard at every caller.
   */
  protected publishProfileTail: Promise<unknown> = Promise.resolve();
  /**
   * Coalesces startup and first-join profile readiness checks. The regular
   * publish tail serializes writes, but without this promise two concurrent
   * readiness callers could still queue duplicate profile KAs while neither
   * has observed the first result yet.
   */
  protected ensureProfilePublishedInFlight?: Promise<void>;
  /**
   * Coalesces the explicit profile reannouncement performed before a private
   * join approval is exposed. This is intentionally separate from
   * `ensureProfilePublishedInFlight`: readiness remains idempotent once the
   * profile exists, while approval must refresh the public authority record.
   */
  protected approvalAuthorityProfileReannouncementInFlight?: Promise<void>;
  /**
   * OT-RFC-38 / LU-6 Phase B — sliding-window rate-limiter applied
   * to pre-registration (beacon-discovered) ciphertext writes.
   * Bounds the freemium-tier abuse vector: any wallet can broadcast
   * beacons and trigger cores to host ciphertext, so cores cap how
   * many bytes per wallet they admit per minute / per hour and how
   * much total pre-registration ciphertext they hold across all
   * wallets. Lazily constructed on the core role; undefined on
   * edges (which never auto-host).
   */
  protected discoveryRateLimit?: DiscoveryRateLimit;
  /**
   * OT-RFC-38 / LU-5: per-core cache of on-chain CG access policies,
   * keyed by the on-chain numeric id (uint256). Populated by:
   *   1. `onContextGraphCreated` chain-event handler (eager) — fills in
   *      the access policy as soon as the core sees the `ContextGraphCreated`
   *      / `NameClaimed` event from chain, BEFORE the publisher's
   *      first publish intent arrives.
   *   2. {@link resolveCgCurationForAck} (lazy) — when local store has no
   *      access-policy triple AND the cache is cold, the resolver falls
   *      back to a single `chain.getContextGraphAccessPolicy` RPC and
   *      memoizes the answer here.
   *
   * `1` = curated/private, `0` = public, `undefined` = not yet
   * resolved. Callers MUST NOT interpret missing-from-cache as a
   * positive curation signal — fall through to the chain.
   */
  protected readonly onChainAccessPolicyCache = new Map<string, number>();
  /**
   * #884 review — one-shot guard so the "chain adapter exposes
   * getContextGraphAccessPolicy but NOT the isContextGraphActiveOnChain
   * liveness probe" diagnostic (emitted by {@link readLiveOnChainAccessPolicy})
   * is logged once per process instead of on every share/publish, while still
   * giving operators a NON-silent signal that public-on-chain CGs are being
   * kept on the encrypted path for this adapter.
   */
  protected warnedMissingCgLivenessProbe = false;
  /** Epoch ms of the last single-read authority fallback warning; see its claim. */
  protected lastLiveAuthorityFallbackWarnAt = Number.NEGATIVE_INFINITY;
  /**
   * Issue #872 — companion cache for the per-CG `publishPolicy` enum
   * (`0` = curators-only, `1` = open). Populated lazily by the
   * `ContextGraphCreated` chain-event handler (the event already
   * carries both enums; the only thing missing was the cache slot).
   * Consumed by {@link getContextGraphOnChainPolicy} so daemon routes
   * can decide whether to apply owner-scoped guards or relax them for
   * public + open CGs without a per-request RPC. `undefined` means
   * the chain answer hasn't reached this node yet — callers MUST
   * treat that as unknown (fail-closed) rather than a positive
   * "publish-policy is open" signal.
   *
   * Codex review on #872 — `publishPolicy` is mutable on-chain via
   * `ContextGraphStorage.updatePublishPolicy` (which emits
   * `PublishPolicyUpdated`), but this cache is only seeded from the
   * `ContextGraphCreated` event. Without listening to the update event
   * AND without a freshness check, a stale `1` survives until daemon
   * restart and keeps `isPublicOpenContextGraph()` relaxing the
   * import-artifact owner guard after a curator flips the CG from
   * open → curated. The TTL companion map below stamps every cache
   * write with `Date.now()`; reads in `getContextGraphOnChainPolicy`
   * treat entries older than {@link ON_CHAIN_PUBLISH_POLICY_CACHE_TTL_MS}
   * as miss and fall through to the chain-RPC fallback (which already
   * exists for the round-3 non-creator-peer path). Stale data drifts
   * authoritative within at most one TTL window. The bound is set
   * conservatively because the cache gates an authorization decision —
   * one extra eth_call per minute per active CG is cheap.
   */
  protected readonly onChainPublishPolicyCache = new Map<string, number>();
  /**
   * Codex review on #872 — companion timestamp map for {@link onChainPublishPolicyCache}.
   * `now - fetchedAt > ON_CHAIN_PUBLISH_POLICY_CACHE_TTL_MS` is treated
   * as a cache miss. Kept as a sibling map (rather than refactoring the
   * cache value to `{ value, fetchedAt }`) so existing test fixtures
   * that read `cache.get(id)` and expect a bare number still pass.
   */
  protected readonly onChainPublishPolicyCacheUpdatedAt = new Map<string, number>();
  /**
   * OT-RFC-38 / LU-6 Phase B — chain-backed participant-agent
   * allowlist cache. Keyed by `contextGraphId.toString()` (stringified
   * on-chain numeric id; the resolver normalises any cleartext form
   * to numeric before consulting). Values are EIP-55 checksum
   * addresses sourced from `chain.getContextGraphParticipantAgents`.
   *
   * Consulted by `resolveOnChainParticipantAgents` (wired into
   * `SharedMemoryHandler.chainAgentGateOracle`) to authenticate
   * host-mode gossip envelopes on cores that have no local meta
   * for the CG. Stale entries are tolerable: on chain the allowlist
   * is mutable but changes slowly, and admitting a previously-
   * removed agent only affects ciphertext acceptance into the host-
   * mode store — the CG members' decrypt path remains gated by the
   * sender-key issuance, so a stale allowlist hit can't escalate
   * privilege. Invalidation is therefore best-effort (on receipt of
   * `ContextGraphAgentsUpdated`-class events; not yet wired) and
   * the cache TTL is intentionally long (process lifetime).
   *
   * Empty arrays cache the answer too (negative caching for ids
   * with no agents) — without it, the resolver would keep paying
   * the RPC every envelope for an unknown id, opening a DoS lever.
   */
  protected readonly onChainParticipantAgentsCache = new Map<string, string[]>();
  protected readonly peerHealth = new Map<string, PeerHealth>();
  protected readonly peerCapabilityRegistry = new PeerCapabilityRegistry();
  protected readonly ackCandidateDiscovery = new ACKCandidateDiscoveryCoordinator(this.peerCapabilityRegistry);
  /**
   * Last chain-reported ACK quorum (ParametersStorage
   * minimumRequiredSignatures), refreshed by the V10 ACK provider before
   * each collect. `getACKCandidatePeers` uses it so the confirmed-core
   * shortcut tracks the REAL runtime quorum instead of the hard-coded
   * default (Codex review on PR #1107).
   */
  protected lastKnownRequiredACKs?: number;
  protected readonly seenPrivateSyncRequestIds = new Map<string, number>();
  protected readonly metaRefreshTimestamps = new Map<string, number>();
  protected readonly preferredSyncPeers = new Map<string, string>();
  /** Stable key for state that must be scoped to one signed join generation. */
  protected joinRequestTrackingKey(
    contextGraphId: string,
    agentAddress: string,
    requestGeneration: string,
  ): string {
    return `${contextGraphId}::${agentAddress.toLowerCase()}::${requestGeneration.toLowerCase()}`;
  }
  /**
   * Remembers the libp2p peer ID that delivered each pending join request
   * to this curator. Keyed by context graph, agent, and signed request
   * generation so a delayed request cannot redirect a newer decision.
   *
   * This is the authoritative source when we later need to notify that
   * requester about approval/rejection — the agent registry can be stale
   * (a requester may P2P-reach us before their agent profile has indexed
   * locally), so without this map we'd drop notifications and leave the
   * invitee stuck on "Join request sent, awaiting approval". See
   * `notifyJoinApproval` / `notifyJoinRejection`.
   *
   * In-memory only: survives for the curator's process lifetime, which
   * matches the approval window in practice. On restart we fall back to
   * the agent registry.
   */
  protected readonly joinRequestOriginPeers = new Map<string, string>();
  /**
   * Requester-side hint: which local agent did WE ask to join a given
   * context graph as?
   *
   * Used by `findLocalAgentForContextGraph` to bind sync envelopes to
   * the actually-approved agent in the brief window between
   * `join-approved` arriving and the curator's `_meta` graph being
   * synced into our local store. Without this hint, a multi-agent node
   * would fall back to `defaultAgentAddress` for the first
   * post-approval catch-up, the responder's per-agent delegation lookup
   * would miss the real claim, and sync would silently fail until the
   * next `_meta` round-trip propagated the allowlist.
   *
   * Populated in two places:
   *  1. `forwardJoinRequest` — when the request goes to the curator, and
   *     taken back if it is refused or can't be sent. A no-op on a
   *     single-agent node (the default IS the agent), but free to keep.
   *  2. The `join-approved` handler — definitive: the curator just
   *     told us this exact agent was promoted. Survives sign-then-restart
   *     because the curator's notification re-establishes the hint.
   *
   * Lower-cased agent address. In-memory only — restart loses it, but
   * after restart the `_meta` allowlist will have been synced (it's the
   * very first thing post-approval), so the hint is no longer needed.
   * Keyed by raw `contextGraphId` (no normalisation needed — every
   * caller already has the canonical id).
   */
  protected readonly localApprovedAgentByCG = new Map<string, string>();
  /**
   * Symmetric companion to `joinRequestOriginPeers`, populated on the
   * REQUESTER side. Only the explicit invite-supplied curator is remembered
   * when it accepts (or durably queues) a request. We remember that peer so a
   * subsequent `join-approved` / `join-rejected` notification can be
   * authenticated against the exact signed request generation — without
   * requiring the requester
   * to have synced the CG's `_meta` graph (which is impossible by
   * definition: a curated CG denies meta sync until approval, and the
   * rejection notification is the one case where the request will
   * never be approved).
   *
   * Keyed identically (context graph, lower-cased agent, request generation).
   * Stored as a Set because the broadcast may legitimately reach
   * multiple curator nodes for the same CG (multi-curator deployments
   * are not yet a feature, but the data shape doesn't preclude them).
   *
   * Why this is the right authority surface: a peer that previously
   * accepted `{ok: true}` to a join request has already been trusted
   * with the request's authenticity; trusting them with the matching
   * decision is no expansion of attack surface. A peer that lied
   * about `ok: true` could already grief the requester by silently
   * dropping the request — letting them also forge a fake "rejected"
   * notification just collapses the same denial-of-service window
   * faster, never widens it.
   *
   * This remains a compatibility/diagnostic cache. The durable requester
   * join-state row is the primary authority and survives restarts; `_meta`
   * curator resolution is the final fallback for older rows.
   */
  protected readonly joinRequestAcceptedBy = new Map<string, Set<string>>();
  /**
   * Shared serialization lane for manual approvals, automatic admissions,
   * and policy changes. Keeping all three on the same per-CG queue makes a
   * switch back to `manual` linearizable with in-flight join requests.
   */
  protected readonly contextGraphJoinAdmissionLockManager = new ContextGraphJoinAdmissionLockManager();
  protected readonly contextGraphMembershipMutations = new ContextGraphMembershipMutationStore();
  /** In-memory ingress buckets; values are accepted request timestamps. */
  protected readonly contextGraphJoinIngressBuckets = new Map<string, number[]>();
  /** Active + queued incoming requests per CG (policy/admin operations excluded). */
  protected readonly contextGraphJoinIngressDepth = new Map<string, number>();
  protected contextGraphJoinIngressLastCleanupAt = 0;
  /**
   * Exact signed requests that crossed the membership mutation boundary but
   * still need status/audit repair. A short-lived marker lets Messenger retry
   * bypass its own just-consumed ingress token without weakening limits for a
   * different payload. The ordinary 60s buckets have expired when this does.
   */
  protected readonly contextGraphJoinAdmissionRepairDigests = new Map<string, {
    expiresAt: number;
    policyEpoch?: number;
  }>();
  /** Manual-policy requests waiting on the CG queue; checked by admissions. */
  protected readonly contextGraphJoinPolicyDisableIntentCounts = new Map<string, number>();
  /**
   * Per-peer timestamp of the last reconnect-on-gossip dial we attempted.
   * Prevents a noisy topic from generating a dial storm against a peer we
   * already tried recently. See DOC: p2p-resilience.md.
   */
  protected readonly gossipDialAttemptedAt = new Map<string, number>();
  /** Typed RFC-64 admission and current-configuration validation boundary. */
  protected rfc64SwmRecoveryCoordinatorV1!: Rfc64SwmRecoveryCoordinatorV1;
  /** Cohesive owner of RFC-64 recovery authority, leases and selection invalidation. */
  protected rfc64SwmRecoveryRuntimeV1!: Rfc64SwmRecoveryRuntimeV1;
  /**
   * Per-peer timestamp of the last time all live connections to that peer
   * were gone. Used to avoid suppressing reconnect catch-up with a
   * `lastSuccessfulSyncAt` value from before an offline gap. Durable across
   * `stop()`/`start()` on purpose: `stop()` records every still-connected peer
   * here, and the restarted session reads it on reconnect.
   */
  protected readonly lastSyncDisconnectedAt = new Map<string, number>();
  /** Peer + selected-CG scoped seed/retry/terminal state for RFC-64 SWM. */
  protected readonly selectedSwmBootstrapAdmission = new SelectedSwmBootstrapAdmission();
  protected syncReconcilerTimer: ReturnType<typeof setInterval> | null = null;
  /** Safety-net pull of public graphs in use here (#3251); Edge only. */
  protected recentSharedMemoryPulls: RecentSharedMemoryPullRuntime | null = null;
  /** A.4-lite+: periodic warm/pinned Core-connection reconcile (opt-in). */
  protected warmCoreTimer: ReturnType<typeof setInterval> | null = null;
  protected authorityIndexSnapshotRuntime?: { close(): Promise<void> };
  /** Cores keep-alive-pinned on the last warm-core pass, so the next pass can
   *  unpin Cores that fell out of the selection (stale-pin / cap-drift guard). */
  protected warmedCores: Set<string> = new Set();
  /** Stale warm-core keep-alive removals that failed and should be retried. */
  protected warmCoreFailedUnpins: Set<string> = new Set();
  /**
   * v10-rc sync-refactor: per-(peer+CG) checkpoint offsets so the paged
   * sync requester in `sync/requester/page-fetch.ts` can resume where it
   * left off, and the worker-hosted verify path (`sync-verify-worker.ts`)
   * can run CPU-bound hash checks off the main thread. Both introduced
   * by PR #237 (sync-refactor-rebased).
   */
  protected syncCheckpoints: SyncCheckpointStore = new MemorySyncCheckpointStore();
  protected changelogCursors: ChangelogCursorStore = new MemoryChangelogCursorStore();
  protected syncVerifyWorker?: SyncVerifyWorker;
  /** Agent-owned retained selected-SWM transfers, created lazily and drained before store close. */
  protected selectedSwmMetaTransfers?: SelectedSwmMetaTransferCoordinator;

  protected getSelectedSwmMetaTransfers(): SelectedSwmMetaTransferCoordinator {
    this.selectedSwmMetaTransfers ??= createAgentSelectedSwmMetaTransfers(this);
    return this.selectedSwmMetaTransfers;
  }

  protected async closeSelectedSwmMetaTransfers(): Promise<void> {
    const transfers = this.selectedSwmMetaTransfers;
    if (!transfers) return;
    await transfers.close();
    if (this.selectedSwmMetaTransfers === transfers) {
      this.selectedSwmMetaTransfers = undefined;
    }
  }

  /** Registered agents on this node: agentAddress → AgentKeyRecord */
  protected readonly localAgents = new Map<string, AgentKeyRecord>();
  /** Agent token → agentAddress lookup for Bearer-based agent resolution */
  protected readonly agentTokenIndex = new Map<string, string>();
  /** The default "owner" agent address (first operational wallet, auto-registered on boot) */
  protected defaultAgentAddress: string | undefined;
  protected readonly swmSenderKeySendStates = new Map<string, LocalSwmSenderKeySendState>();
  protected readonly swmSenderKeyReceiveStates = new Map<string, LocalSwmSenderKeyReceiveState>();
  protected swmSenderKeyStateLoaded = false;
  /**
   * PR-2 (SWM-fanout plan): pending sender-key package fanouts that
   * landed in the "no advertised peerId" branch of
   * `createAndDistributeSwmSenderKeyEpoch`. Keyed by lowercased
   * `recipientAgentAddress` so the connection:open listener can drain
   * by agent identity (the only handle we have when we minted the row
   * without a peerId). Per-key triple `(senderAgentAddress,
   * recipientKeyId, epochId)` deduplicates within an agent.
   *
   * Persisted with the SWM sender-key state file when `dataDir` is
   * configured. Older epochs are evicted whenever a newer epoch is
   * enqueued for the same `(sender, recipient)` pair — the supersession
   * matches what the membership-hash flow already implies sender-side,
   * and avoids the "queued package for epoch N replays after we've
   * rolled to N+1" footgun.
  */
  protected readonly pendingSenderKeyByAgent = new Map<string, PendingSenderKeyEntry[]>();
  protected readonly pendingSenderKeyDrainByAgent = new Map<string, Promise<number>>();
  /** Agent-wide serialization for the single SWM sender-key state file. */
  protected swmSenderKeyStateSaveQueue: Promise<void> = Promise.resolve();
  /** Per-CG serialized host-mode persistence queue (moved here from the host-mode cluster during the mixin split). */
  protected readonly hostModePersistenceQueues = new Map<string, Promise<void>>();
  /** System graph holding agent-registry triples (moved here so holder classes can reference it). */
  static readonly AGENT_SYSTEM_GRAPH = 'did:dkg:system/agents';
  /** Pending chat handler/ACL captured before the messenger is wired (moved here during the mixin split). */
  protected _pendingChatHandler: ChatHandler | null = null;
  protected _pendingChatAcl: ChatAclCheck | null = null;
  /** GH #462 — pending skill ACL captured before the messenger is wired. */
  protected _pendingSkillAcl: SkillAclCheck | null = null;

  protected constructor(
    config: ResolvedDKGAgentConfig,
    wallet: DKGAgentWallet,
    node: DKGNode,
    store: TripleStore,
    publisher: DKGPublisher,
    queryEngine: DKGQueryEngine,
    eventBus: TypedEventBus,
    chain: ChainAdapter,
    workspaceOwnedEntities: Map<string, Map<string, string>>,
    writeLocks: Map<string, Promise<void>>,
    publicSnapshotStore?: WorkspacePublicSnapshotStore,
    publishedLifecycleWriter?: PublishedNamedKaVmLifecycleWriter,
    ledgerTimestampWriter?: StorageAckLedgerTimestampWriter,
    readonly storageAckCopyCleanup: StorageAckCopyCleanupWriter = input => clearDischargedStorageAckCopies(store, input),
    private readonly heldStoreContentFence?: StoreContentFence,
  ) {
    this.configOwner = new AgentConfigOwner(config);
    this.config = this.configOwner.view;
    this.durableRecoveryProgress = new DurableRecoveryProgress(this.configOwner.syncScope);
    this.durableRecovery = new DurableRecoveryRunner({ observer: this.durableRecoveryProgress });
    this.wallet = wallet;
    this.node = node;
    this.store = store;
    this.storageAckLedgerTimestampWriter = ledgerTimestampWriter ?? applyStorageAckLedgerTimestamp(store);
    this.publishedNamedKaVmLifecycleWriter = publishedLifecycleWriter
      ?? (input => applyPublishedNamedKaVmLifecycle(store, input));
    this.contextGraphMetaProjection = new ContextGraphMetaProjection(store);
    this.publisher = publisher;
    this.queryEngine = queryEngine;
    this.workspaceOwnedEntities = workspaceOwnedEntities;
    this.writeLocks = writeLocks;
    this.publicSnapshotStore = publicSnapshotStore;
    this.eventBus = eventBus;
    this.chain = chain;
    this.contextGraphAuthorityReaderCapability = bindContextGraphAuthorityReader(chain);
    // OT-RFC-43 A2 — retain the allocator so finalize can allocate-at-finalize
    // (the publisher gets the same instance as `kaAllocator`).
    this.kaNumberAllocator = config.kaNumberAllocator;
    this.discovery = new DiscoveryClient(queryEngine);
    this.profileManager = new ProfileManager(publisher, store);
    this.networkAdmissionCoordinator = new NetworkAdmissionCoordinator({
      admission: this.networkAdmission,
      selfPeerId: '',
      sign: (payload) => wallet.sign(payload),
      sendIdentityProbe: async () => {
        throw new Error('network admission coordinator is not started');
      },
      getConnections: () => [],
      deletePeerFromPeerStore: async () => {},
    });
    this.publisher.setWorkspaceAgentRecipientResolver((input) => (this as unknown as DKGAgent).resolveWorkspaceRecipientsGated(input));
    this.publisher.setWorkspaceSenderKeyEncryptor((input) => (this as unknown as DKGAgent).encryptWorkspacePayloadWithSenderKey(input));
    this.syncCheckpoints = config.syncCheckpointStore ?? this.syncCheckpoints;
    this.changelogCursors = config.changelogCursorStore ?? this.changelogCursors;
  }

  /** Bind stable requester ports once at concrete-agent construction. */
  protected configureSwmTargetExecutorSessionsV1(
    ports: SwmTargetExecutorPortsV1,
  ): void {
    if (this.swmTargetExecutorSessionFactoryV1 !== undefined) {
      throw new Error('SWM target executor sessions are already configured');
    }
    this.swmTargetExecutorSessionFactoryV1 = new SwmTargetExecutorSessionFactoryV1({ requestReadGraphBuild: () => readGraphWorkloadOf(this)?.request(), ...ports });
  }

  /** Create one synchronization-scoped executor with isolated mutable state. */
  protected createSwmTargetExecutorSessionV1(): SwmTargetExecutorV1 {
    if (this.swmTargetExecutorSessionFactoryV1 === undefined) {
      throw new Error('SWM target executor sessions are not configured');
    }
    return this.swmTargetExecutorSessionFactoryV1.createSession();
  }

  /**
   * Acquire the RFC-64 inventory, finish bounded stale-candidate cleanup, and
   * open the inherited-owner control-object tree before network consumers.
   */
  protected async prepareRfc64PersistenceV1(): Promise<void> {
    if (!this.config.dataDir || this.rfc64PersistenceV1 !== undefined) return;
    this.rfc64PersistenceV1 = await openRfc64PersistenceV1(this.config.dataDir, {
      yieldAfterPurgeBatch: () => this.yieldRfc64InventoryV1StartupBatch(),
    });
  }

  /** Open after RFC-64 ownership and before networking starts. */
  protected async prepareFinalizationRecoveryStore(): Promise<void> {
    if (!this.config.dataDir || this.finalizationRuntime.getRecoveryStore()) return;
    const store = this.config.finalizationRecoveryStoreFactory
      ? await this.config.finalizationRecoveryStoreFactory(this.config.dataDir)
      : await openSqliteFinalizationRecoveryStore(this.config.dataDir, {
          onDisplaced: (displaced) => this.log.warn(
            createOperationContext('system'),
            `Finalization recovery parked ${displaced.ual} after `
              + `${displaced.failureStreak} consecutive ${displaced.failureSignature} `
              + `failures to admit ${displaced.admittedUal}; it is retried when the inbox has room`,
          ),
        });
    this.finalizationRuntime.attachRecoveryStore(store);
  }

  /** Yield between fixed-size adapter batches so startup cannot monopolize the event loop. */
  protected async yieldRfc64InventoryV1StartupBatch(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  /**
   * Relinquish the control store and single inventory foundation. Clear local
   * references before closing so fail-stop cleanup cannot be retried.
   */
  protected async closeRfc64PersistenceV1(): Promise<void> {
    const persistence = this.rfc64PersistenceV1;
    this.rfc64PersistenceV1 = undefined;
    await persistence?.close();
  }

  /** Drain and checkpoint the inbox before releasing the broader persistence lifetime. */
  protected async closeFinalizationRecoveryStore(): Promise<void> {
    await this.finalizationHandler?.stopRecoveryWorker();
    const store = this.finalizationRuntime.detachRecoveryStore();
    await store?.close();
  }

  async getFinalizationRecoveryHealth(): Promise<FinalizationRecoveryHealth> {
    const store = this.finalizationRuntime.getRecoveryStore();
    if (!store) {
      return {
        available: false,
        closed: false,
        ready: false,
        canonicalReceiptCapability: 'not-configured',
        degradedReason: 'not-configured',
        stateCounts: {},
        livePayloadBytes: 0,
        dueEntries: 0,
      };
    }
    const health = await store.health();
    const canonicalReceiptCapability = this.chain.chainId !== 'none'
      && typeof this.chain.resolveCanonicalFinalizationReceipt === 'function'
      ? 'supported'
      : 'unsupported';
    return {
      ...health,
      ready: (health.ready ?? health.available)
        && canonicalReceiptCapability === 'supported',
      canonicalReceiptCapability,
      ...(
        canonicalReceiptCapability === 'unsupported'
          && health.available
          && health.degradedReason === undefined
          ? {
              degradedReason: 'canonical-finalization-receipt-unsupported',
            }
          : {}
      ),
    };
  }

  /**
   * RpcUsageDrainable: drain the chain adapter's raw JSON-RPC usage window
   * (delta since the previous drain — the provider-billing unit). The
   * adapter capability is optional; an adapter without it reports an empty
   * window here, so consumers never see the optionality. Keeps `chain`
   * protected instead of the daemon reaching through a cast.
   */
  drainRpcUsage(): RpcUsageWindow {
    const normal = this.chain.drainRpcUsage?.() ?? emptyRpcUsageWindow();
    const cache = this.config.coreChainCacheNetworks;
    return cache.length ? mergeRpcUsageWindows(normal, ...cache.map(n => n.registry.drainRpcUsage?.())) : normal;
  }
}
