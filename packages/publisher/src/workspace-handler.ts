import { refuseRepeatFromOtherPeer, type SharedMemoryApplyOutcome, type WorkspaceSenderKeyReceiver, type WorkspaceSenderKeyDecryptor } from './workspace-sender-key-receive.js';
import type { TripleStore, Quad } from '@origintrail-official/dkg-storage';
import { deleteByPatternWithoutCount, GraphManager, PrivateContentStore, invalidateSwmMaterializationWitness } from '@origintrail-official/dkg-storage';
import type { EventBus } from '@origintrail-official/dkg-core';
import { DKGEvent, Logger, createOperationContext, logKaLifecycleEvent, contextGraphDataUri, contextGraphMetaUri, DKG_ONTOLOGY, SYSTEM_CONTEXT_GRAPHS, DKG_ENTITY, DKG_ROOT_ENTITY_LEGACY, ENTITY_PRED_ALT, GRAPH_KA_CONTENT_SCOPE_VERSION, LegacyKnowledgeAssetReadOnlyError, createGraphKnowledgeAssetScope, knowledgeAssetAgentAddressesEqual, knowledgeAssetLayerGraphUri, MemoryLayer, isRfc64LegacySwmBoundaryRetirementInProgressError, isSparqlTermValidationError } from '@origintrail-official/dkg-core';
import type { PhaseCallback } from './publisher.js';
import { tryReplaceGraphWithDurableRootCompanionAtomically, type DurableRootAtomicCompanionResolver } from './durable-root-atomic-companion.js';
import {
  decodeGossipEnvelope,
  decodeEncryptedWorkspacePayload,
  decodeSwmSenderKeyMessage as decodeSwmSenderKeyMessageWire,
  decryptWorkspacePayload,
  decodeWorkspacePublishRequest,
  computeGossipSigningPayload,
  computeGossipSigningPayloadV2,
  assertSafeIri,
  assertSafeRdfTerm,
  validateSubGraphName,
  GOSSIP_ENVELOPE_FRESHNESS_MS,
  GOSSIP_ENVELOPE_VERSION,
  ENCRYPTED_WORKSPACE_ENVELOPE_TYPE,
  GOSSIP_TYPE_WORKSPACE_PUBLISH,
  GOSSIP_TYPE_WORKSPACE_PUBLISH_CHUNKED,
  SWM_SENDER_KEY_MESSAGE_TYPE,
} from '@origintrail-official/dkg-core';
import type { EncryptedWorkspacePayloadMsg, GossipEnvelopeMsg, OperationContext, SwmSenderKeyMessageMsg, WorkspacePublishRequestMsg, WorkspaceCASConditionMsg, WorkspaceRecipientEncryptionKey } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { validateCanonicalGraphScopedKnowledgeAssetPayload } from './validation.js';
import { PrivateContentAccessRecords } from './private-content-access.js';
import { assertNoReceivedProtocolMetadata } from './protocol-metadata.js';
import { acceptIncomingPublicQuads } from './incoming-public-copy.js';
import { withKeyedLocks, swmKaWriteLockKey } from './keyed-lock.js';
import { hasLocalControlEntry, readLocalControlEntry, replaceLocallyTrustedKnowledgeAssetControlEnvelope } from './metadata.js';
import { ensureSubGraphRegistration } from './sub-graph-registration.js';
import { parseSimpleNQuads } from './publish-handler.js';
import { storeKnowledgeAssetOperationPublicQuads, storeKnowledgeAssetWorkspaceHead, tryResolveKnowledgeAssetWorkspaceHead } from './workspace-resolution.js';
import { workspacePublicQuadsDigest, type WorkspacePublicSnapshotStore } from './workspace-snapshot-store.js';
import { resolveWorkspaceEncryptionRequirement } from './workspace-encryption-policy.js';
import { legacyApplyDeclineReason, type LegacyApplyDecision } from './legacy-apply-decision.js';
import { AGENT_ENVELOPE_INVALID, admitAgentSigner, retryAgentEnvelopeWithRefreshedGate } from './swm-write-gate-refresh.js';
import type { AdmissionMetadata, AgentEnvelopeVerdict, SwmAgentGateRefreshOracle } from './swm-write-gate-refresh.js';
import { holdsPublishedVersion, isPublishedContentHere, readPublishedVersionHere, shareContentRoot } from './published-version-here.js';
import { isOwnerTieOfferRequest } from './owner-tie-offer-request.js';
import { SharedMemoryAuthorSealKeeper } from './shared-memory-author-seal.js';
import { refuseStatedShare, statedShareMessage } from './promoted-share-message.js';
import type { ShareStatementTerms } from './share-author-statement.js';
import { proveShareAuthor, type ContractAuthorSealOracle } from './share-author-proof.js';
import { dropShareAuthorProof, shareGivesWay } from './share-author-record.js';
import { workspaceHeadIncludesShareOperationId } from './workspace-operation-equivalence.js';
import { storageAckOwedCopiesByScopeQuery } from './storage-ack-ledger.js';
import { CONTEXT_GRAPH_AUTHORITY_RPC_SITES as CG_AUTH_RPC_SITES, withRpcUsageSite } from '@origintrail-official/dkg-chain';

interface WorkspaceGossipDecodeResult {
  request?: WorkspacePublishRequestMsg;
  envelope?: GossipEnvelopeMsg;
  signedPayload: Uint8Array;
  encryptedPayload?: EncryptedWorkspacePayloadMsg;
  senderKeyMessage?: SwmSenderKeyMessageMsg;
  encrypted: boolean;
}

/** Transport and policy evidence captured before applying a decoded request. */
interface WorkspaceRequestApplyContext {
  readonly contextGraphId: string;
  readonly encodedSubGraphName: string | null;
  readonly fromPeerId: string;
  readonly ctx: OperationContext;
  readonly onPhase?: PhaseCallback;
  readonly envelope?: GossipEnvelopeMsg;
  readonly signedPayload: Uint8Array;
  readonly allowedPeers: string[] | null;
  readonly trustedReplay: boolean;
  readonly rostered: boolean;
  /** The share comes from a member's record of it, not in an envelope. */
  readonly byStatementOnly?: boolean;
}

type SharedMemoryLifecycleValue = string | number | bigint | (() => string | number | bigint | undefined);

export interface SharedMemoryLifecycleLogOptions {
  localPeerId?: SharedMemoryLifecycleValue;
  localNodeIdentityId?: SharedMemoryLifecycleValue;
}

interface SharedMemoryLifecycleFields {
  assetUal?: string;
  contextGraphId?: string;
  shareOperationId?: string;
  publisherPeerId?: string;
  fromPeerId?: string;
  subGraphName?: string;
}

interface SharedMemoryLifecycleEventInput extends SharedMemoryLifecycleFields {
  rootEntityCount?: number;
  statementCount?: number;
  insertedCount?: number;
  outcome?: string;
  retryable?: boolean;
  reason?: string;
  validationErrorCount?: number;
}

function rejectedSharedMemoryOutcome(
  fields: SharedMemoryLifecycleFields | undefined,
  reason: string,
  retryable: boolean,
  assetVerified: boolean,
): SharedMemoryApplyOutcome {
  return {
    applied: false,
    reason,
    retryable,
    assetUal: assetVerified ? fields?.assetUal : undefined,
    cgId: fields?.contextGraphId,
    shareOperationId: fields?.shareOperationId,
    publisherPeerId: fields?.publisherPeerId,
  };
}

function failedSharedMemoryOutcome(
  fields: SharedMemoryLifecycleFields | undefined,
  reason: string,
): SharedMemoryApplyOutcome {
  return {
    applied: false,
    reason,
    retryable: true,
    assetUal: fields?.assetUal,
    cgId: fields?.contextGraphId,
    shareOperationId: fields?.shareOperationId,
    publisherPeerId: fields?.publisherPeerId,
  };
}

function appliedSharedMemoryOutcome(
  fields: SharedMemoryLifecycleFields,
  insertedTriples: number,
): SharedMemoryApplyOutcome {
  return {
    applied: true,
    assetUal: fields.assetUal,
    cgId: fields.contextGraphId,
    shareOperationId: fields.shareOperationId,
    publisherPeerId: fields.publisherPeerId,
    subGraphName: fields.subGraphName || undefined,
    insertedTriples,
  };
}

export interface ContextGraphMetaOracleRecord {
  allowedPeers?: readonly string[];
  allowedAgents?: readonly string[];
  participantAgents?: readonly string[];
  revokedAgents?: readonly string[];
  accessPolicy?: string;
}

type ContextGraphMetaOracleRead = () => Promise<ContextGraphMetaOracleRecord | null>;

export type { SharedMemoryApplyOutcome } from './workspace-sender-key-receive.js';

/**
 * Structured rejection code for {@link SharedMemoryHandler.verifyHostModeEnvelopeAuthority}.
 * Callers (e.g. the host-mode ingest path's #1124 public-CG exception) key off
 * this stable code rather than the free-form `reason` text, so a wording change
 * to a log message can never silently flip a behavioral branch.
 */
export type HostModeRejectionCode =
  | 'DECODE_FAILED'
  | 'UNSIGNED'
  | 'NO_AGENT_ALLOWLIST'
  | 'PEER_NOT_IN_ALLOWLIST'
  | 'SIG_VERIFY_FAILED'
  | 'CG_MISMATCH'
  | 'PUBLISHER_PEER_MISMATCH';

export type HostModeEnvelopeAuthorityVerdict =
  | { accepted: true }
  | { accepted: false; reasonCode: HostModeRejectionCode; reason: string };

/**
 * Unambiguous composite key for `seenShareOps`.
 *
 * **Why not `${cgId}|${shareOperationId}` (rc.9 PR-A codex follow-up
 * #11)**: both `cgId` and `shareOperationId` are wire-supplied by
 * the publishing peer, neither is structurally constrained to
 * exclude `|`. A peer can therefore craft two distinct logical
 * pairs that hash to the SAME composite-string key
 * (`cgId="a|b" + op="c"` and `cgId="a" + op="b|c"` both produce
 * `"a|b|c"`), letting them collide `redundantApplies` accounting:
 * a legitimate apply on one pair could appear to be a "redundant"
 * re-delivery of the other. The metric is operator-facing, so the
 * skew is bounded but it would still let a hostile peer poison the
 * counter for unrelated tenants.
 *
 * `JSON.stringify([cgId, shareOperationId])` is structurally
 * unambiguous: array delimiters + quote-escaping make every
 * (cgId, op) pair produce a unique key. The performance cost
 * (one `JSON.stringify` per apply) is negligible — this runs only
 * on legitimate deliveries that already passed validation.
 */
function seenShareOpKey(cgId: string, shareOperationId: string): string {
  return JSON.stringify([cgId, shareOperationId]);
}

/**
 * Handles incoming shared memory topic messages (GossipSub).
 * Validates the request, stores public triples into SWM graph
 * and metadata into SWM meta graph. No chain, no UAL.
 */
export class SharedMemoryHandler {
  private readonly store: TripleStore;
  private readonly graphManager: GraphManager;
  private readonly privateAccess: PrivateContentAccessRecords;
  private readonly eventBus: EventBus;
  /** Per-context-graph map of rootEntity → creatorPeerId. Shared with publisher when used by agent. */
  private readonly sharedMemoryOwnedEntities: Map<string, Map<string, string>> = new Map();
  private readonly writeLocks: Map<string, Promise<void>>;
  private readonly localAgentAddresses?: () => readonly string[] | Promise<readonly string[]>;
  private readonly authorSeals: SharedMemoryAuthorSealKeeper;
  private readonly contractAuthorSeal?: ContractAuthorSealOracle;
  private readonly deploymentId?: () => string | undefined;
  private readonly contextGraphMetaOracle?: (
    contextGraphId: string,
  ) => Promise<ContextGraphMetaOracleRecord | null>;
  /** Fresh gate for a signer the projected gate lacked; see `swm-write-gate-refresh.ts`. */
  private readonly agentGateRefreshOracle?: SwmAgentGateRefreshOracle;
  /**
   * Authenticated proof that a CG's SWM is public-readable.
   *
   * The SWM encryption requirement must be decided from the SAME authority on
   * both sides of the wire. The SENDER decides with this predicate
   * (`resolveWorkspaceRecipientsGated` -> `isContextGraphSwmPublic`) and
   * sends PLAINTEXT for a public CG regardless of any agent gate, because on a
   * public CG the allowlist governs PUBLISH AUTHORITY, not READ ACCESS — there
   * is nothing to keep confidential. Without the same predicate here, the
   * receiver decided from local `allowedAgent`/`participantAgent` triples alone
   * and permanently dropped those plaintext writes, which silently broke every
   * member->curator SWM share on a public/curated CG.
   *
   * Returns true ONLY on an authenticated public proof: a live on-chain public
   * policy or, for an unregistered graph, its accepted owner-signed public
   * policy. Absent oracle, `false`, or a
   * throw all mean "not proven public" and keep the encryption requirement —
   * the same fail-closed discipline the sender uses, so a stale mapping or an
   * RPC flake can never become a plaintext-acceptance hole.
   */
  private readonly publicAccessPolicyOracle?: (
    contextGraphId: string,
  ) => Promise<boolean>;
  /**
   * Authority gate for the legacy live SHARE path: false for a CG handed to an
   * exact catalog, so ambient delivery cannot race partial state ahead of it;
   * `null` while the node cannot tell yet (`LegacyApplyDecision`). Omitted
   * means legacy apply remains allowed for backward compatibility.
   */
  private readonly legacyApplyAllowedOracle?: (
    contextGraphId: string,
    subGraphName: string | null,
  ) => LegacyApplyDecision | Promise<LegacyApplyDecision>;
  private readonly isPublishOpen?: (contextGraphId: string, kaUal: string) => Promise<boolean>;
  private readonly resolveDurableRootAtomicCompanion?: DurableRootAtomicCompanionResolver;
  private readonly markContextGraphMetaDirtyFromQuads?: (quads: readonly Quad[]) => void;
  /**
   * OT-RFC-38 / LU-6 Phase B — chain-backed fallback for the agent
   * allowlist read. Returns the participant-agent EOA set for a
   * given cleartext CG id (which the oracle implementation maps to
   * the on-chain numeric id internally), or `null` when the chain
   * has no answer (unregistered id / non-V10 adapter / lookup
   * failure). Consulted only when the local meta-graph has no
   * `DKG_ALLOWED_AGENT`/`DKG_PARTICIPANT_AGENT` triples (the host-
   * mode ingest case on cores that are NOT CG members).
   *
   * The oracle SHOULD cache results (chain reads dominate ingest
   * latency otherwise); this class is intentionally cache-free here
   * because the wiring agent owns the (chainId, cgId) → agents map
   * and can invalidate on chain events.
   */
  private readonly chainAgentGateOracle?: (
    contextGraphId: string,
  ) => Promise<string[] | null>;
  /**
   * OT-RFC-38 / LU-6 Phase B — beacon-curator fallback for the agent
   * allowlist read. Returns the curator EOA pinned for `contextGraphId`
   * via a previously-received discovery beacon (first-claim-wins),
   * or `null` when no beacon has been observed.
   *
   * Consulted ONLY when both the local meta-graph and the chain
   * oracle returned empty. Hits during two race windows that would
   * otherwise drop legitimate ciphertext:
   *
   *   1. Pre-registration: the curator broadcast a beacon and is
   *      already writing SWM, but hasn't sent the on-chain
   *      `ContextGraphCreated` tx yet (or it's pending).
   *   2. Chain-event race: the curator registered on chain N seconds
   *      ago, but the core's `ChainEventPoller` hasn't observed the
   *      event yet (poll cadence ~12s). The local CG-id → numeric-id
   *      mapping in `resolveOnChainParticipantAgents` is therefore
   *      cold, and the chain oracle returns null.
   *
   * Returning the curator EOA is safe: the beacon protocol verifies
   * the curator's EIP-191 signature over `(nameHash, accessPolicy,
   * curatorEoa, timestamp)` before recording the binding, so we
   * KNOW the EOA controls the CG name. Restricting the allowlist
   * to a single address (the curator) during the race window blocks
   * any other signer until the chain truth catches up.
   */
  private readonly beaconCuratorOracle?: (
    contextGraphId: string,
  ) => Promise<string | null>;
  private readonly workspaceRecipientPrivateKeys?: (
    contextGraphId: string,
  ) => readonly WorkspaceRecipientEncryptionKey[] | Promise<readonly WorkspaceRecipientEncryptionKey[]>;
  private readonly workspaceSenderKeyReceiver?: WorkspaceSenderKeyReceiver;
  private readonly lifecycleLogOptions?: SharedMemoryLifecycleLogOptions;
  private readonly now: () => number;
  private readonly publicSnapshotStore?: WorkspacePublicSnapshotStore;
  private readonly log = new Logger('SharedMemoryHandler');

  /**
   * Per-(cgId, shareOperationId) timestamp of the most recent legitimate
   * delivery, keyed via {@link seenShareOpKey} so neither field can be
   * crafted to collide with another pair (rc.9 PR-A codex follow-up
   * #11). Used purely for measurement of the redundant-apply rate
   * surfaced via /api/slo `swm.redundantApplies`. Bumped (without
   * blocking the apply) whenever we see a `(cgId, shareOperationId)`
   * we already processed within the TTL window.
   *
   * Lives here rather than in DKGAgent because once Step 1a / 1b of the
   * SWM reliable fan-out plan land, the gossip and substrate delivery
   * paths both terminate at `SharedMemoryHandler.handle()` — this is
   * the natural place to count duplicates that result from the two-
   * path race (gossip arrives, then substrate top-up fires before
   * receiver ack catches up to author).
   *
   * Bounded LRU: when size exceeds SEEN_OPS_MAX_SIZE, the oldest entries
   * are evicted in batches. Insertion order is JS-Map-iteration order,
   * so eviction is O(batch_size).
   */
  private readonly seenShareOps = new Map<string, number>();
  private readonly redundantApplyCounts = new Map<string, number>();
  /**
   * Sum of redundant-apply counts evicted into the overflow bucket
   * when `redundantApplyCounts.size` exceeds `redundantAppliesMaxCgs`.
   * Always 0 in normal deployments; non-zero only when redundant
   * applies arrive against thousands of distinct cgIds (typically a
   * buggy or hostile peer). Surfaces via `getStats()` so /api/slo
   * stays bounded.
   *
   * Codex PR #570 R9 caught the unbounded growth.
   */
  private redundantApplyCountsOverflow = 0;
  /** Sticky truncated flag for `redundantApplyCounts` (R9). */
  private redundantApplyCountsTruncated = false;
  private readonly seenOpsTtlMs: number;
  private readonly seenOpsMaxSize: number;
  private readonly seenOpsEvictBatch: number;
  private readonly redundantAppliesMaxCgs: number;
  /**
   * Becomes true the first time the cap eviction had to trim a
   * non-expired entry (i.e., the TTL window stopped being accurate
   * because throughput outran the cap). Surfaced via `getStats()` so
   * `/api/slo` operators can see that `redundantApplies` is a lower
   * bound rather than an exact count. Codex review on PR #570
   * caught the silent undercount.
   */
  private seenOpsCapEvictedLiveEntries = false;
  private static readonly DEFAULT_SEEN_OPS_TTL_MS = 10 * 60 * 1000;
  private static readonly DEFAULT_SEEN_OPS_MAX_SIZE = 50_000;
  private static readonly DEFAULT_SEEN_OPS_EVICT_BATCH = 5_000;
  private static readonly DEFAULT_REDUNDANT_APPLIES_MAX_CGS = 1024;

  constructor(
    store: TripleStore,
    eventBus: EventBus,
    options?: {
      sharedMemoryOwnedEntities?: Map<string, Map<string, string>>;
      writeLocks?: Map<string, Promise<void>>;
      localAgentAddresses?: () => readonly string[] | Promise<readonly string[]>;
      keepsAuthorSeals?: (contextGraphId: string) => boolean | Promise<boolean>;
      contractAuthorSeal?: ContractAuthorSealOracle;
      /** The deployment of this node's chain, over which authors state their shares. */
      deploymentId?: () => string | undefined;
      contextGraphMetaOracle?: (
        contextGraphId: string,
      ) => Promise<ContextGraphMetaOracleRecord | null>;
      /** Fresh gate for a signer the projected gate lacked; see `swm-write-gate-refresh.ts`. Optional. */
      agentGateRefreshOracle?: SwmAgentGateRefreshOracle;
      /**
       * Authenticated public-access proof (live on-chain policy, or an
       * unregistered graph's accepted owner-signed policy), mirroring the
       * sender's recipient resolver. Optional; when omitted the receiver
       * keeps the pre-existing (fail-closed) behaviour and requires
       * encryption for every agent-gated CG.
       * See {@link SharedMemoryHandler#publicAccessPolicyOracle}.
       */
      publicAccessPolicyOracle?: (
        contextGraphId: string,
      ) => Promise<boolean>;
      /**
       * @deprecated Use `publicAccessPolicyOracle`. Kept so existing callers
       * keep their oracle: the proof it asks for is unchanged, only broader.
       */
      publicAccessPolicyOnChainOracle?: (
        contextGraphId: string,
      ) => Promise<boolean>;
      /**
       * False when another authoritative rail owns this CG: the wire is declined
       * for good. `null` declines it for now (`LegacyApplyDecision`).
       */
      legacyApplyAllowedOracle?: (
        contextGraphId: string,
        subGraphName: string | null,
      ) => LegacyApplyDecision | Promise<LegacyApplyDecision>;
      /** Whether this node publishes the asset right now, or has sent a transaction for it whose result it doesn't know. */
      isPublishOpen?: (contextGraphId: string, kaUal: string) => Promise<boolean>;
      resolveDurableRootAtomicCompanion?: DurableRootAtomicCompanionResolver;
      markContextGraphMetaDirtyFromQuads?: (quads: readonly Quad[]) => void;
      /**
       * OT-RFC-38 / LU-6 Phase B chain-backed agent-allowlist
       * fallback. See {@link SharedMemoryHandler#chainAgentGateOracle}.
       * Optional; omitted on test rigs and edge-only deployments
       * that do not host curated CGs.
       */
      chainAgentGateOracle?: (
        contextGraphId: string,
      ) => Promise<string[] | null>;
      /**
       * OT-RFC-38 / LU-6 Phase B beacon-pinned curator fallback. See
       * {@link SharedMemoryHandler#beaconCuratorOracle}. Optional;
       * omitted on test rigs and edge-only deployments that don't run
       * the discovery-beacon machinery.
       */
      beaconCuratorOracle?: (
        contextGraphId: string,
      ) => Promise<string | null>;
      workspaceRecipientPrivateKeys?: (
        contextGraphId: string,
      ) => readonly WorkspaceRecipientEncryptionKey[] | Promise<readonly WorkspaceRecipientEncryptionKey[]>;
      workspaceSenderKeyDecryptor?: WorkspaceSenderKeyDecryptor;
      workspaceSenderKeyReceiver?: WorkspaceSenderKeyReceiver;
      lifecycleLogOptions?: SharedMemoryLifecycleLogOptions;
      now?: () => number;
      publicSnapshotStore?: WorkspacePublicSnapshotStore;
      /**
       * Override the seen-share-op TTL (default 10 min). Lower values
       * are useful in tests / very-low-RAM deployments. Codex review
       * #570 R3 surfaced that the cap-based eviction was potentially
       * silently trimming live entries above ~83 unique ops/sec; the
       * configurable knobs let operators tune for their throughput.
       */
      seenOpsTtlMs?: number;
      /** Override the seen-share-op map capacity (default 50_000). */
      seenOpsMaxSize?: number;
      /** Override the seen-share-op eviction batch size (default 5_000). */
      seenOpsEvictBatch?: number;
      /**
       * Override the per-cgId `redundantApplyCounts` map capacity
       * (default 1024). Codex PR #570 R9: the per-cgId redundant-apply
       * counter map was unbounded — a buggy/hostile peer could grow
       * memory + /api/slo payload by forcing one duplicate on many
       * fresh cgIds. Beyond this cap, the smallest counter is evicted
       * into an overflow bucket so the grand total stays accurate.
       */
      redundantAppliesMaxCgs?: number;
    },
  ) {
    this.store = store;
    this.graphManager = new GraphManager(store);
    this.privateAccess = new PrivateContentAccessRecords(store, new PrivateContentStore(store, this.graphManager));
    this.eventBus = eventBus;
    if (options?.sharedMemoryOwnedEntities) {
      this.sharedMemoryOwnedEntities = options.sharedMemoryOwnedEntities;
    }
    this.writeLocks = options?.writeLocks ?? new Map();
    this.localAgentAddresses = options?.localAgentAddresses;
    this.authorSeals = new SharedMemoryAuthorSealKeeper(store, this.log, options);
    this.contractAuthorSeal = options?.contractAuthorSeal;
    this.deploymentId = options?.deploymentId;
    this.contextGraphMetaOracle = options?.contextGraphMetaOracle;
    this.agentGateRefreshOracle = options?.agentGateRefreshOracle;
    this.publicAccessPolicyOracle = options?.publicAccessPolicyOracle
      ?? options?.publicAccessPolicyOnChainOracle;
    this.legacyApplyAllowedOracle = options?.legacyApplyAllowedOracle;
    this.isPublishOpen = options?.isPublishOpen;
    this.resolveDurableRootAtomicCompanion =
      options?.resolveDurableRootAtomicCompanion;
    this.markContextGraphMetaDirtyFromQuads = options?.markContextGraphMetaDirtyFromQuads;
    this.chainAgentGateOracle = options?.chainAgentGateOracle;
    this.beaconCuratorOracle = options?.beaconCuratorOracle;
    this.workspaceRecipientPrivateKeys = options?.workspaceRecipientPrivateKeys;
    const legacySenderKeyDecryptor = options?.workspaceSenderKeyDecryptor;
    this.workspaceSenderKeyReceiver = options?.workspaceSenderKeyReceiver ?? (legacySenderKeyDecryptor
      ? async (message, contextGraphId, ctx, apply) => apply(await legacySenderKeyDecryptor(message, contextGraphId, ctx))
      : undefined);
    this.lifecycleLogOptions = options?.lifecycleLogOptions;
    this.now = options?.now ?? (() => Date.now());
    this.publicSnapshotStore = options?.publicSnapshotStore;
    // PR #570 Codex follow-up (final, post-merge): validate the
    // bounded-memory tuning knobs. Pre-fix, the four `seenOps*` /
    // `redundantAppliesMaxCgs` options were stored as-is, so a
    // misconfigured `seenOpsEvictBatch: 0` would make Phase-2
    // cap-based eviction a no-op (`evicted >= 0` is immediately
    // true on the first iteration) — letting `seenShareOps` grow
    // unbounded once all entries were still live and the cap was
    // hit, defeating the exact memory bound this PR added. Negative
    // / NaN / non-integer values were similarly accepted and would
    // either break Phase-1 TTL pruning (negative `seenOpsTtlMs`
    // makes the "is expired?" comparison invert and evict every
    // entry on every insert) or silently behave nonsensically.
    //
    // Each knob is now validated via `sanitizePositiveInt`:
    //   - undefined → documented default.
    //   - non-finite (NaN / ±Infinity) → default + WARN.
    //   - < 1 (zero / negative) → default + WARN. (PR #573 R1: a
    //     clamp-to-1 would have silently disabled the metric for
    //     time-based knobs, e.g. seenOpsTtlMs=1ms.)
    //   - fractional but positive → floored + WARN.
    const sysCtx = createOperationContext('system');
    this.seenOpsTtlMs = this.sanitizePositiveInt(
      options?.seenOpsTtlMs,
      SharedMemoryHandler.DEFAULT_SEEN_OPS_TTL_MS,
      'seenOpsTtlMs',
      sysCtx,
    );
    this.seenOpsMaxSize = this.sanitizePositiveInt(
      options?.seenOpsMaxSize,
      SharedMemoryHandler.DEFAULT_SEEN_OPS_MAX_SIZE,
      'seenOpsMaxSize',
      sysCtx,
    );
    this.seenOpsEvictBatch = this.sanitizePositiveInt(
      options?.seenOpsEvictBatch,
      SharedMemoryHandler.DEFAULT_SEEN_OPS_EVICT_BATCH,
      'seenOpsEvictBatch',
      sysCtx,
    );
    this.redundantAppliesMaxCgs = this.sanitizePositiveInt(
      options?.redundantAppliesMaxCgs,
      SharedMemoryHandler.DEFAULT_REDUNDANT_APPLIES_MAX_CGS,
      'redundantAppliesMaxCgs',
      sysCtx,
    );
  }

  /**
   * Validate a configurable tuning knob and return a safe positive
   * integer. Fractional but otherwise-valid values are floored (no
   * behavioral change vs. operator intent), but anything that would
   * actually break the bounded-memory invariants — `undefined`,
   * `NaN`, `±Infinity`, zero, or negative — falls back to the
   * documented default.
   *
   * **Why fall back rather than clamp to 1** (Codex PR #573 R1):
   * the previous version clamped every `< 1` value to `1`, which
   * is safe for caps/batches but actively misleading for
   * `seenOpsTtlMs`: a misconfigured negative TTL silently became a
   * 1ms window — enough to keep the structure bounded, but small
   * enough that redundant-apply detection was effectively disabled
   * with only a WARN to surface the regression. Consistent
   * "fall back to default" gives every knob the same predictable
   * semantics (a healthy production value rather than a barely-
   * functional one) and avoids special-casing TTL.
   *
   * @returns the validated/floored value if `value` is a positive
   *   finite number, otherwise `defaultValue`. Emits a WARN log
   *   when sanitization changes the supplied value so misconfigured
   *   deployments stay visible in operator logs.
   *
   * Rationale: all four knobs (`seenOpsTtlMs`, `seenOpsMaxSize`,
   * `seenOpsEvictBatch`, `redundantAppliesMaxCgs`) underpin the
   * bounded-memory guarantees of `seenShareOps` /
   * `redundantApplyCounts`. The most dangerous of these was
   * `seenOpsEvictBatch: 0`, where the Phase-2 cap eviction loop
   * short-circuits on `evicted >= 0` and the map can grow without
   * bound. WARN + default keeps the handler safe while making
   * misconfiguration visible.
   */
  private sanitizePositiveInt(
    value: number | undefined,
    defaultValue: number,
    name: string,
    ctx: OperationContext,
  ): number {
    if (value === undefined) return defaultValue;
    if (!Number.isFinite(value)) {
      this.log.warn(
        ctx,
        `SharedMemoryHandler option ${name}=${String(value)} is non-finite — falling back to default ${defaultValue}`,
      );
      return defaultValue;
    }
    const floored = Math.floor(value);
    if (floored < 1) {
      this.log.warn(
        ctx,
        `SharedMemoryHandler option ${name}=${value} is not a positive integer — falling back to default ${defaultValue} (a clamp to 1 would have defeated the metric, e.g. a 1ms TTL effectively disables redundant-apply detection)`,
      );
      return defaultValue;
    }
    if (floored !== value) {
      this.log.warn(
        ctx,
        `SharedMemoryHandler option ${name}=${value} is fractional — floored to ${floored}`,
      );
    }
    return floored;
  }

  private resolveLifecycleValue(value: SharedMemoryLifecycleValue | undefined): string | undefined {
    try {
      const resolved = typeof value === 'function' ? value() : value;
      return resolved === undefined ? undefined : resolved.toString();
    } catch {
      return undefined;
    }
  }

  private logSwmLifecycleEvent(
    ctx: OperationContext,
    event: string,
    input: SharedMemoryLifecycleEventInput,
    level?: 'info' | 'warn' | 'error',
  ): void {
    const localPeerId = this.resolveLifecycleValue(this.lifecycleLogOptions?.localPeerId);
    const localNodeIdentityId = this.resolveLifecycleValue(this.lifecycleLogOptions?.localNodeIdentityId);
    if (!input.assetUal || !localPeerId || !localNodeIdentityId) return;
    logKaLifecycleEvent(this.log, ctx, {
      assetUal: input.assetUal,
      stage: 'swm_share',
      event,
      role: 'receiver',
      localPeerId,
      localNodeIdentityId,
      peer: input.fromPeerId ?? input.publisherPeerId,
      level,
      metadata: {
        contextGraphId: input.contextGraphId,
        shareOperationId: input.shareOperationId,
        publisherPeerId: input.publisherPeerId,
        subGraphName: input.subGraphName,
        rootEntityCount: input.rootEntityCount,
        statementCount: input.statementCount,
        insertedCount: input.insertedCount,
        outcome: input.outcome,
        retryable: input.retryable,
        reason: input.reason,
        validationErrorCount: input.validationErrorCount,
      },
    });
  }

  /**
   * Bump the redundant-apply counter when a (cgId, shareOpId) pair
   * is observed a second time within the TTL window. Idempotent on
   * repeat observations within TTL (counter increments each repeat).
   *
   * Codex review on PR #570 surfaced four correctness issues that
   * this fixed shape addresses:
   *
   *   R1: callers must only invoke this AFTER the delivery has
   *       passed allowlist + sub-graph validation + CAS + actual
   *       write — counting rejected deliveries would skew the
   *       /api/slo `swm.redundantApplies` gauge that informs the
   *       rc10 dedup decision. Call site is now inside the
   *       `if (applied)` block in `handle()`.
   *
   *   R2: eviction is true LRU, not just least-recently-inserted.
   *       `Map#set(existingKey, …)` updates the value but leaves
   *       iteration order untouched, so a hot key inserted long
   *       ago could still be evicted when the map crosses
   *       seenOpsMaxSize. We now `delete(key)` before
   *       re-inserting on a hit, which moves the key to the end of
   *       iteration order so eviction takes the genuinely oldest
   *       entries.
   *
   *   R3: eviction prunes TTL-expired entries first, then falls
   *       back to cap-based batch eviction only if everything is
   *       still live. Pre-fix, at ~83 unique ops/sec the cap was
   *       hit before TTL expiry, so live entries got dropped and
   *       `redundantApplies` undercounted exactly when the metric
   *       was meant to inform the rc10 dedup decision. When the
   *       fallback path DOES have to trim live entries (e.g.,
   *       configured cap too small for the throughput), we set a
   *       sticky flag so operators see `redundantAppliesLowerBound`
   *       on the `/api/slo` snapshot.
   *
   *   R4: see workspace.test.ts — the regression test now drives
   *       the map past the configured cap so the LRU refresh +
   *       prune-expired-first paths are exercised, not just the
   *       insertion-order assertion.
   */
  private recordSeenShareOp(
    cgId: string,
    shareOperationId: string,
    ctx: import('@origintrail-official/dkg-core').OperationContext,
  ): void {
    const key = seenShareOpKey(cgId, shareOperationId);
    const nowMs = this.now();
    const previousAt = this.seenShareOps.get(key);
    if (previousAt !== undefined) {
      if (nowMs - previousAt < this.seenOpsTtlMs) {
        const next = (this.redundantApplyCounts.get(cgId) ?? 0) + 1;
        this.redundantApplyCounts.set(cgId, next);
        this.enforceRedundantApplyCountsCap();
        this.log.debug(ctx, `SWM redundant apply (cgId=${cgId} op=${shareOperationId} count=${next})`);
      }
      // PR-A R2: refresh the LRU position. `Map#set(existingKey, v)`
      // alone does NOT move the key to the end of iteration order;
      // we must delete first so the subsequent set re-inserts at the
      // tail. Without this, a hot key inserted at t=0 keeps the same
      // position even after a t=now access and eventually gets
      // evicted as if it were cold.
      this.seenShareOps.delete(key);
    }
    this.seenShareOps.set(key, nowMs);
    if (this.seenShareOps.size > this.seenOpsMaxSize) {
      // PR-A R3 Phase 1: prune TTL-expired entries first. Iteration
      // order is LRU (oldest first thanks to the delete+set in R2),
      // so we can sweep from the front and bail at the first live
      // entry — O(actually-expired), not O(n).
      for (const [k, ts] of this.seenShareOps) {
        if (nowMs - ts < this.seenOpsTtlMs) break;
        this.seenShareOps.delete(k);
      }
      // PR-A R3 Phase 2: if the map is STILL over the cap after
      // pruning expired, it means throughput has outrun the
      // configured cap and we must trim still-live entries to stay
      // bounded. This makes redundantApplies a lower bound rather
      // than exact — surface that to operators via the sticky
      // `seenOpsCapEvictedLiveEntries` flag (exposed through
      // getStats()) so `/api/slo` can flag it.
      if (this.seenShareOps.size > this.seenOpsMaxSize) {
        let evicted = 0;
        for (const k of this.seenShareOps.keys()) {
          if (evicted >= this.seenOpsEvictBatch) break;
          this.seenShareOps.delete(k);
          evicted += 1;
        }
        if (!this.seenOpsCapEvictedLiveEntries) {
          this.seenOpsCapEvictedLiveEntries = true;
          this.log.warn(
            ctx,
            `SWM seenShareOps cap eviction trimmed ${evicted} live (non-TTL-expired) entries — redundantApplies is now a lower bound. Consider raising seenOpsMaxSize (current=${this.seenOpsMaxSize}).`,
          );
        }
      }
    }
  }

  /**
   * PR-A R9: bound the per-cgId redundant-apply counter map. The
   * receiver-side `redundantApplyCounts` would otherwise grow O(distinct
   * cgIds ever observed) — a buggy or hostile peer could force one
   * duplicate apply on many fresh cgIds and inflate both process
   * memory and the /api/slo response payload indefinitely. Mirrors
   * the swmGossipPublishFailures cap on the sender side.
   *
   * Eviction picks the GLOBAL smallest counter (including the
   * just-incremented one) — so when the new entry IS the smallest,
   * it gets evicted into the overflow bucket and the existing hot
   * cgIds stay intact (Codex PR #570 R8 lifted here too).
   */
  private enforceRedundantApplyCountsCap(): void {
    if (this.redundantApplyCounts.size <= this.redundantAppliesMaxCgs) return;
    let smallestCg: string | null = null;
    let smallestCount = Infinity;
    for (const [cg, count] of this.redundantApplyCounts) {
      if (count < smallestCount) {
        smallestCount = count;
        smallestCg = cg;
      }
    }
    if (smallestCg !== null) {
      this.redundantApplyCounts.delete(smallestCg);
      this.redundantApplyCountsOverflow += smallestCount;
      if (!this.redundantApplyCountsTruncated) {
        this.redundantApplyCountsTruncated = true;
      }
    }
  }

  /**
   * Snapshot of receiver-side SWM metrics for /api/slo. rc.9 PR-A.
   *
   * - `redundantApplies`: per-cgId counts of redundant applies (same
   *   `shareOpId` delivered twice within the TTL window AND both
   *   deliveries actually applied to the store). Counter increments
   *   each additional delivery beyond the first.
   * - `redundantAppliesLowerBound`: sticky boolean set to true the
   *   moment cap-based eviction had to trim a still-live (non-TTL-
   *   expired) entry from `seenShareOps`. Once true, the
   *   `redundantApplies` figures are a lower bound for the operating
   *   window — surfaces via Codex PR #570 R3 so operators can spot
   *   the configured `seenOpsMaxSize` no longer fits their throughput.
   * - `redundantAppliesOverflow`: sum of counters evicted into
   *   overflow when `redundantApplyCounts.size` crossed
   *   `redundantAppliesMaxCgs`. Surfaces via Codex PR #570 R9 so the
   *   grand total stays accurate even when the per-cgId breakdown
   *   gets truncated.
   * - `redundantAppliesTruncated`: sticky boolean, true once R9
   *   eviction has fired. Means the per-cgId breakdown is partial;
   *   total is still `sum(redundantApplies) + redundantAppliesOverflow`.
   */
  getStats(): {
    redundantApplies: Record<string, number>;
    redundantAppliesLowerBound: boolean;
    redundantAppliesOverflow: number;
    redundantAppliesTruncated: boolean;
  } {
    return {
      redundantApplies: Object.fromEntries(this.redundantApplyCounts),
      redundantAppliesLowerBound: this.seenOpsCapEvictedLiveEntries,
      redundantAppliesOverflow: this.redundantApplyCountsOverflow,
      redundantAppliesTruncated: this.redundantApplyCountsTruncated,
    };
  }

  private withWriteLocks<T>(keys: string[], fn: () => Promise<T>): Promise<T> {
    return withKeyedLocks(this.writeLocks, keys, fn);
  }

  /**
   * Whether this workspace scope has a signed StorageACK copy still owed and
   * absent from VM. A local self-ACK keeps the queued head, so its ledger
   * operation need not appear among the head aliases.
   */
  private async headIsUnpromotedOwedAckCopy(
    contextGraphId: string,
    head: { readonly kaUal: string },
    version: bigint,
    subGraphName?: string,
  ): Promise<boolean> {
    const owed = await this.store.query(storageAckOwedCopiesByScopeQuery({
      namespace: contextGraphId,
      metaGraph: this.graphManager.sharedMemoryMetaUri(contextGraphId, subGraphName),
      kaUal: head.kaUal,
      assertionVersion: version,
    }), {
      source: 'publisher.swm.graphScoped.owedAckCopy',
    });
    if (owed.type !== 'bindings' || owed.bindings.length === 0) return false;
    return !await holdsPublishedVersion(this.store, contextGraphId, head.kaUal, version, 'publisher.swm.graphScoped.owedAckCopyPromoted');
  }

  /**
   * Enforce CAS conditions carried in a gossip message.
   * Must be called inside a write lock so no concurrent mutation can
   * interleave between the check and the subsequent write.
   * Returns false if any condition fails (write should be skipped).
   */
  private async enforceCASConditions(
    conditions: WorkspaceCASConditionMsg[],
    swmGraph: string,
    ctx: import('@origintrail-official/dkg-core').OperationContext,
  ): Promise<boolean> {
    for (const cond of conditions) {
      try {
        assertSafeIri(cond.subject);
        assertSafeIri(cond.predicate);
        if (!cond.expectAbsent) {
          if (!cond.expectedValue) {
            this.log.warn(ctx, `CAS rejected: empty expectedValue for non-absent condition`);
            return false;
          }
          assertSafeRdfTerm(cond.expectedValue);
        }
      } catch {
        this.log.warn(ctx, `CAS rejected: invalid IRI/term in condition — possible injection attempt`);
        return false;
      }

      try {
        if (cond.expectAbsent) {
          const ask = `ASK { GRAPH <${swmGraph}> { <${cond.subject}> <${cond.predicate}> ?o } }`;
          const result = await this.store.query(ask);
          if (result.type !== 'boolean' || result.value) {
            this.log.warn(ctx, `CAS rejected: <${cond.subject}> <${cond.predicate}> expected absent`);
            return false;
          }
        } else {
          const ask = `ASK { GRAPH <${swmGraph}> { <${cond.subject}> <${cond.predicate}> ${cond.expectedValue} } }`;
          const result = await this.store.query(ask);
          if (result.type !== 'boolean' || !result.value) {
            this.log.warn(ctx, `CAS rejected: <${cond.subject}> <${cond.predicate}> expected ${cond.expectedValue}`);
            return false;
          }
        }
      } catch (err) {
        this.log.warn(ctx, `CAS rejected: query failed — ${err instanceof Error ? err.message : String(err)}`);
        return false;
      }
    }
    this.log.info(ctx, `Remote CAS conditions passed (${conditions.length})`);
    return true;
  }

  /**
   * Handler for SWM share delivery. Originally introduced as the
   * GossipSub shared-memory topic callback; as of rc.9 PR-C it
   * ALSO services the substrate fan-out path (`PROTOCOL_SWM_UPDATE`).
   *
   * Validates, stores to SWM + SWM meta, updates
   * sharedMemoryOwnedEntities, returns a {@link SharedMemoryApplyOutcome}
   * the caller can use to decide whether to ACK / retry / drop.
   *
   * Codex review on PR #576 (R3) flagged that the previous
   * `Promise<void>` signature made every substrate delivery look
   * `delivered: true` from the sender's POV, even when this
   * function silently `return;`-rejected the share (sender key
   * package hasn't arrived yet, peer not in allowlist, etc.).
   * The structured return restores end-to-end semantics: the
   * caller learns whether the apply succeeded, and if not,
   * whether a retry with the same payload could plausibly help
   * (`retryable: true` for thrown errors like missing sender key
   * state; `retryable: false` for permanent rejections like bad
   * signatures).
   *
   * Existing gossip callers (gossip.onMessage(swmTopic, …))
   * remain unchanged in BEHAVIOUR — they discard the return,
   * matching pre-PR-C "fire-and-forget, sync-on-reconnect is the
   * safety net" semantics. The new PR-C substrate receiver
   * inspects the outcome and throws on `retryable: true` so the
   * substrate's outbox keeps the share queued for retry.
   */
  /**
   * Apply a wire-format SWM gossip message.
   *
   * `options.trustedReplay` (OT-RFC-38 LU-6): when true, the handler
   * SKIPS the two pubsub-transport-layer peer assertions:
   *   1. `publisherPeerId === fromPeerId` (gossipsub `from` matches
   *       envelope-declared publisher)
   *   2. `allowedPeers.includes(fromPeerId)` (peer allowlist gate)
   *
   * Used by LU-6 host-catchup, where the member replays opaque
   * ciphertext envelopes it just fetched from a CORE host. The CORE
   * is NOT the original publisher (its peerId won't match what the
   * sender packaged), and it isn't necessarily in the curated peer
   * allowlist. The cryptographic chain (gossip-envelope signature
   * verification + sender-key AEAD decryption) is still enforced
   * for every replayed envelope — so a host can't forge or tamper
   * with what it stored opaquely, only relay it.
   */
  async handle(
    data: Uint8Array,
    fromPeerId: string,
    onPhase?: PhaseCallback,
    options?: { trustedReplay?: boolean },
  ): Promise<SharedMemoryApplyOutcome> {
    const trustedReplay = options?.trustedReplay === true;
    const ctx = createOperationContext('share');
    // Malformed envelope bytes are terminal: retransmission cannot make them
    // decodable. I/O failures in later authentication/application remain retryable.
    let decoded: WorkspaceGossipDecodeResult;
    try {
      onPhase?.('decode', 'start');
      decoded = this.decodeWorkspaceGossipMessage(data);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      this.log.warn(ctx, `SWM write rejected: protobuf decode failed: ${reason}`);
      return { applied: false, reason: `protobuf decode failed: ${reason}`, retryable: false };
    }
    let applicationOutcome: SharedMemoryApplyOutcome | undefined;
    try {
      const { envelope, signedPayload } = decoded;
      let request = decoded.request;
      const contextGraphId = request?.contextGraphId ?? decoded.senderKeyMessage?.contextGraphId ?? envelope?.contextGraphId;
      if (!contextGraphId) {
        const reason = 'missing context graph id';
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return { applied: false, reason, retryable: false };
      }
      // An LU-11 chunk envelope feeds host-mode ingest, which verifies it
      // elsewhere. A member receives it on the same topic and has nothing to
      // apply from it.
      if (envelope?.type === GOSSIP_TYPE_WORKSPACE_PUBLISH_CHUNKED) {
        const reason = `chunked envelope for context graph "${contextGraphId}" is for host-mode ingest`;
        this.log.debug(ctx, `SWM write skipped: ${reason}`);
        return { applied: false, reason, retryable: false };
      }

      // Every currently supported wire shape carries its scope outside the
      // plaintext. Check it before policy work/decryption so a catalog-owned
      // ROOT write is cheap to decline. The authoritative request is checked
      // again below when an encrypted envelope claims a different scope.
      const encodedSubGraphName = request?.subGraphName
        ?? decoded.senderKeyMessage?.subGraphName
        ?? decoded.encryptedPayload?.subGraphName
        ?? null;
      // Still undecrypted, a write the gate declines for now can be offered again.
      const declined = await this.declineUnlessLegacyApplies(contextGraphId, encodedSubGraphName, ctx);
      if (declined) return declined;

      // One inbound envelope must be judged from one projected metadata read.
      // Besides keeping the agent/peer/policy gates on a coherent snapshot,
      // this matters when the injected oracle proves an approved private
      // replica against finalized/live authority: the three consumers below
      // must not repeat that authority read independently on the hot path.
      const readProjectedMeta = this.createContextGraphMetaOracleRead(contextGraphId);
      const agentGateAddresses = await withRpcUsageSite(
        CG_AUTH_RPC_SITES.workspaceApply,
        () => this.getContextGraphAgentGateAddresses(contextGraphId, readProjectedMeta),
      );
      const allowedPeers = await this.getContextGraphAllowedPeers(contextGraphId, readProjectedMeta);
      const hasPrivateAccessPolicy = await this.contextGraphHasPrivateAccessPolicy(contextGraphId, readProjectedMeta);

      if (hasPrivateAccessPolicy && agentGateAddresses === null && allowedPeers === null) {
        const reason = `private context graph "${contextGraphId}" has no gossip allowlist`;
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return { applied: false, reason, retryable: false };
      }

      if (hasPrivateAccessPolicy && agentGateAddresses === null) {
        const reason = `private context graph "${contextGraphId}" requires DKG agent encryption recipients`;
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return { applied: false, reason, retryable: false };
      }

      if (agentGateAddresses !== null) {
        const verdict = await this.verifyAgentEnvelope(envelope, signedPayload, contextGraphId, agentGateAddresses, ctx, {
          // LU-6 host-catchup replay (PR #610 Codex round-2 #1): the 5-minute `GOSSIP_ENVELOPE_FRESHNESS_MS`
          // window protects live gossip against replay, but a member that comes online hours/days after a curator
          // wrote to SWM legitimately replays far older envelopes. Skipping the check on trusted replays is safe: the
          // signature + decryption chain still verifies, and host catalog `seqno` monotonicity prevents re-applying.
          skipTimestampFreshness: trustedReplay,
        });
        if (verdict.kind !== 'verified') {
          // Logged at WARN. Invalid is permanent; a signer the projected gate lacked gets one fresh look.
          const retry = await retryAgentEnvelopeWithRefreshedGate({
            verdict, oracle: this.agentGateRefreshOracle, contextGraphId, fromPeerId, trustedReplay, allowedPeers,
            localAgentAddresses: this.localAgentAddresses?.bind(this),
            revokedAgents: await this.getContextGraphRevokedAgents(contextGraphId, await readProjectedMeta?.()),
            readRefreshedMetadata: () => this.readAdmissionMetadata(contextGraphId),
            logWarn: (message) => this.log.warn(ctx, message), logInfo: (message) => this.log.info(ctx, message),
          });
          if (!retry.accepted) return { applied: false, reason: 'agent envelope verification failed', retryable: retry.retryable };
        }
      } else if (trustedReplay && !hasPrivateAccessPolicy && !decoded.senderKeyMessage && !decoded.encryptedPayload) {
        // GH #1124 (otReviewAgent #1239) — PUBLIC-CG host-catchup forgery gate.
        // A public CG has no agent allowlist, so the curated branch above is
        // skipped and a plaintext public envelope was previously applied with
        // ZERO signature verification. That is acceptable on the LIVE gossip path
        // (sender == publisher, bound by `publisherPeerId === fromPeerId` at the
        // guard further below), but NOT on the `trustedReplay` host-catchup path:
        // there the sender is an UNTRUSTED relaying host, the transport bind is
        // skipped, and a malicious host can FABRICATE brand-new public bytes that
        // never traversed any member's live ingest gate. So when replaying, the
        // envelope MUST be self-signed and that signature MUST verify — otherwise
        // a forged / unsigned / tampered public envelope would be applied.
        //
        // Self-consistency: the claimed signer is its own one-entry allowlist —
        // a pure crypto check (no chain read). The signed payload
        // (computeGossipSigningPayload over {type, contextGraphId, timestamp,
        // encoded WorkspacePublishRequest}) authenticates the inner request
        // (contextGraphId / publisherPeerId / nquads) as a unit, and
        // verifyAgentEnvelope's `envelope.contextGraphId === contextGraphId`
        // check is the cross-CG bind. Freshness is skipped (aged catchup), but
        // the signature still must hold. Scoped to `trustedReplay` because the
        // LIVE public path is judged with the author of the share, in
        // `proveShareAuthor` below. (publisherPeerId OWNERSHIP attribution is NOT recoverable on
        // catchup for an open-publish CG — see the residual note on the PR.)
        if (!envelope || !envelope.agentAddress || !ethers.isAddress(envelope.agentAddress)) {
          const reason = `public context graph "${contextGraphId}" host-catchup envelope is unsigned — refusing to replay`;
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
          return { applied: false, reason, retryable: false };
        }
        const selfConsistent = await this.verifyAgentEnvelope(
          envelope, signedPayload, contextGraphId, [ethers.getAddress(envelope.agentAddress)], ctx,
          { requireLocalMembership: false, skipTimestampFreshness: true },
        );
        if (selfConsistent.kind !== 'verified') {
          return { applied: false, reason: 'public-CG host-catchup envelope failed signature verification', retryable: false };
        }
      }

      // Policy rationale lives in `workspace-encryption-policy.ts` (the
      // must-vs-may split and its fail-closed discipline). Local sequencing
      // note only: the probe is LAZY — evaluated solely when the CG is
      // agent-gated, because the policy consumes provenPublic
      // exclusively behind `isAgentGated` and awaiting the chain RPC
      // unconditionally put ~30ms on the hot path of EVERY SWM gossip receive
      // (measured devnet regression: receive-apply 3ms -> 33ms flipped the
      // public-CG sync gate red). Keep this evaluation order.
      const { requiresEncryptedPayload, supportsEncryptedPayload } =
        resolveWorkspaceEncryptionRequirement({
          hasPrivateAccessPolicy,
          agentGateAddresses,
          provenPublic: agentGateAddresses !== null
            ? await withRpcUsageSite(
              CG_AUTH_RPC_SITES.plaintextProbe,
              () => this.isContextGraphProvenPublic(contextGraphId, ctx),
            )
            : false,
        });
      if (requiresEncryptedPayload && !decoded.encryptedPayload && !decoded.senderKeyMessage) {
        const reason = `Sender Key encrypted workspace payload required for private or agent-gated context graph "${contextGraphId}"`;
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return { applied: false, reason, retryable: false };
      }

      const applyContext: WorkspaceRequestApplyContext = {
        contextGraphId, encodedSubGraphName, fromPeerId, ctx, onPhase,
        envelope, signedPayload, allowedPeers, trustedReplay, rostered: agentGateAddresses !== null,
      };
      if (decoded.senderKeyMessage) {
        if (!supportsEncryptedPayload) {
          const reason = `Sender Key payload is only supported for private or agent-gated context graph "${contextGraphId}"`;
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
          return { applied: false, reason, retryable: false };
        }
        if (!this.workspaceSenderKeyReceiver) {
          const reason = `no local Sender Key state decryptor for context graph "${contextGraphId}"`;
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
          // Receiver-side init order: this branch fires when the
          // SharedMemoryHandler exists but workspaceSenderKeyDecryptor
          // was not wired by the agent. Marking retryable so the
          // sender's substrate outbox keeps the share queued
          // across a daemon restart that re-wires the decryptor.
          return { applied: false, reason, retryable: true };
        }
        if (decoded.senderKeyMessage.contextGraphId !== contextGraphId) {
          const reason = `Sender Key contextGraphId "${decoded.senderKeyMessage.contextGraphId}" does not match envelope "${contextGraphId}"`;
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
          return { applied: false, reason, retryable: false };
        }
        return refuseRepeatFromOtherPeer(await this.workspaceSenderKeyReceiver(decoded.senderKeyMessage, contextGraphId, ctx, async plaintext => {
          let decodedRequest: WorkspacePublishRequestMsg;
          try { decodedRequest = decodeWorkspacePublishRequest(plaintext); }
          catch (error) {
            return { applied: false, retryable: false, reason: `Sender Key payload decode failed: ${error instanceof Error ? error.message : String(error)}` };
          }
          if (decodedRequest.contextGraphId !== contextGraphId) {
            const reason = `Sender Key decrypted payload contextGraphId "${decodedRequest.contextGraphId}" does not match envelope "${contextGraphId}"`;
            this.log.warn(ctx, `SWM write rejected: ${reason}`);
            return { applied: false, reason, retryable: false };
          }
          applicationOutcome = await this.applyWorkspaceRequest(decodedRequest, applyContext);
          return applicationOutcome;
        }), applyContext, reason => this.log.warn(ctx, `SWM write rejected: ${reason}`));
      }
      if (decoded.encryptedPayload) {
        // Same must-vs-may split as the Sender-Key branch above: acceptance is
        // governed by whether the CG is gated at all, not by whether the local
        // chain probe currently proves it public.
        if (!supportsEncryptedPayload) {
          const reason = `encrypted workspace payload is only supported for private or agent-gated context graph "${contextGraphId}"`;
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
          return { applied: false, reason, retryable: false };
        }
        if (this.workspaceSenderKeyReceiver) {
          const reason = `legacy encrypted workspace payload is not accepted for Sender Key protected context graph "${contextGraphId}"`;
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
          return { applied: false, reason, retryable: false };
        }
        if (decoded.encryptedPayload.contextGraphId !== contextGraphId) {
          const reason = `encrypted contextGraphId "${decoded.encryptedPayload.contextGraphId}" does not match envelope "${contextGraphId}"`;
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
          return { applied: false, reason, retryable: false };
        }
        const plaintext = await this.decryptEncryptedWorkspacePayload(decoded.encryptedPayload, contextGraphId);
        request = decodeWorkspacePublishRequest(plaintext);
        if (request.contextGraphId !== contextGraphId) {
          const reason = `decrypted payload contextGraphId "${request.contextGraphId}" does not match envelope "${contextGraphId}"`;
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
          return { applied: false, reason, retryable: false };
        }
      }

      if (!request) {
        const reason = `no workspace publish request for context graph "${contextGraphId}"`;
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return { applied: false, reason, retryable: false };
      }

      return await this.applyWorkspaceRequest(request, applyContext);
    } catch (err) {
      return this.failedWorkspaceApply(ctx, err, applicationOutcome && {
        assetUal: applicationOutcome.assetUal, contextGraphId: applicationOutcome.cgId,
        shareOperationId: applicationOutcome.shareOperationId, publisherPeerId: applicationOutcome.publisherPeerId,
      });
    }
  }

  /**
   * Take a share that `fromPeerId` keeps a record of, as if its author had sent it here: when the author states exactly
   * this share, with this content, and may write here by the graph's `settings`, which are read if not given. It is not sent on, and its sender gets no receipt.
   */
  async applyStatedShare(terms: ShareStatementTerms, statement: Uint8Array, quads: readonly Quad[], fromPeerId: string, settings?: ContextGraphMetaOracleRead): Promise<SharedMemoryApplyOutcome> {
    const [ctx, contextGraphId, encodedSubGraphName] = [createOperationContext('share'), terms.contextGraphId, terms.subGraphName ?? null];
    try {
      const declined = await this.declineUnlessLegacyApplies(contextGraphId, encodedSubGraphName, ctx)
        ?? refuseStatedShare(terms, await this.readAdmissionMetadata(contextGraphId, settings), (message) => this.log.warn(ctx, message));
      return declined ?? await this.applyWorkspaceRequest(statedShareMessage(terms, statement, quads), {
        contextGraphId, encodedSubGraphName, fromPeerId, ctx, signedPayload: new Uint8Array(), allowedPeers: null, trustedReplay: true, rostered: true, byStatementOnly: true,
      });
    } catch (err) {
      return this.failedWorkspaceApply(ctx, err);
    }
  }

  /** The answer to a write in a scope that takes none this way, or only later (`null`); nothing where it goes on. */
  private async declineUnlessLegacyApplies(contextGraphId: string, subGraphName: string | null, ctx: OperationContext) {
    const applies = this.legacyApplyAllowedOracle === undefined || await this.legacyApplyAllowedOracle(contextGraphId, subGraphName);
    return applies === true ? undefined : this.declineNonAuthoritativeLegacyApply(contextGraphId, subGraphName, ctx, applies === null);
  }

  private declineNonAuthoritativeLegacyApply(contextGraphId: string, subGraphName: string | null, ctx: OperationContext, pending = false): SharedMemoryApplyOutcome {
    const reason = legacyApplyDeclineReason(contextGraphId, subGraphName, pending);
    this.log.debug(ctx, `SWM write declined: ${reason}`);
    return { applied: false, reason, retryable: pending };
  }

  private failedWorkspaceApply(ctx: OperationContext, err: unknown, fields?: SharedMemoryLifecycleFields): SharedMemoryApplyOutcome {
    const reason = err instanceof Error ? err.message : String(err);
    this.log.error(ctx, `SWM handle failed: ${reason}`);
    return isSparqlTermValidationError(err)
      ? rejectedSharedMemoryOutcome(fields, reason, false, true)
      : { ...failedSharedMemoryOutcome(fields, reason), ...(isRfc64LegacySwmBoundaryRetirementInProgressError(err) ? { fenced: true } : {}) };
  }

  private async applyWorkspaceRequest(request: WorkspacePublishRequestMsg, context: WorkspaceRequestApplyContext): Promise<SharedMemoryApplyOutcome> {
    const { contextGraphId, encodedSubGraphName, fromPeerId, onPhase, envelope, signedPayload,
      allowedPeers, trustedReplay, rostered } = context;
    let ctx = context.ctx;
    let verifiedLifecycleFields: SharedMemoryLifecycleFields | undefined;
    type SwmWriteDecision =
      | { readonly applied: true; readonly alreadyPublished?: true }
      | { readonly applied: false; readonly kind: 'validation' | 'cas' | 'corrupt-head' | 'deferred' | 'authority'; readonly reason?: string };
    const swmWriteApplied: SwmWriteDecision = { applied: true };
    const rejectWithinLocks = (
      kind: 'validation' | 'cas' | 'corrupt-head' | 'deferred' | 'authority',
      reason?: string,
    ): SwmWriteDecision => ({ applied: false, kind, ...(reason === undefined ? {} : { reason }) });
    try {
      const requestSubGraphName = request.subGraphName ?? null;
      if (
        requestSubGraphName !== encodedSubGraphName
        && this.legacyApplyAllowedOracle !== undefined
        && !await this.legacyApplyAllowedOracle(contextGraphId, requestSubGraphName)
      ) {
        return this.declineNonAuthoritativeLegacyApply(contextGraphId, requestSubGraphName, ctx);
      }

      if (request.operationId) {
        ctx = createOperationContext('share', request.operationId);
      }
      const {
        nquads,
        manifest,
        publisherPeerId,
        timestampMs,
        casConditions,
        subGraphName,
        agentAddress: kaAuthorAddress,
        kaNumber,
        contentScopeVersion,
        kaUal,
        assertionVersion,
        publicTripleCount,
        privateMerkleRoot,
        privateTripleCount,
        accessPolicy: wireAccessPolicy,
        allowedPeers: wireAllowedPeers,
      } = request;
      const sealedShare = request;
      const shareOperationId = request.shareOperationId?.trim();
      const requestLifecycleFields: SharedMemoryLifecycleFields = {
        contextGraphId,
        shareOperationId,
        publisherPeerId,
        fromPeerId,
        subGraphName,
      };
      const rejectOutcome = (reason: string, retryable: boolean): SharedMemoryApplyOutcome =>
        rejectedSharedMemoryOutcome(requestLifecycleFields, reason, retryable, false);
      const sgLabel = subGraphName ? `/${subGraphName}` : '';
      this.log.info(ctx, `SWM write from ${fromPeerId} for context graph ${contextGraphId}${sgLabel} op=${shareOperationId}`);

      if (!shareOperationId) {
        const reason = `missing shareOperationId for context graph "${contextGraphId}"`;
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return rejectOutcome(reason, false);
      }

      if (!trustedReplay && publisherPeerId !== fromPeerId) {
        const reason = `payload publisherPeerId "${publisherPeerId}" does not match sender "${fromPeerId}"`;
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return rejectOutcome(reason, false);
      }

      // PR-A R1 NOTE: the redundant-apply counter is bumped AFTER the
      // write succeeds (inside `if (applied)` below), not here. Counting
      // pre-validation deliveries would let bogus / replay-rejected /
      // CAS-rejected messages skew the `/api/slo` `redundantApplies`
      // gauge that the rc10 dedup decision relies on. Codex review on
      // PR #570 caught the earlier shape.

      // Enforce peer allowlist for curated CGs. Skipped under
      // `trustedReplay` (LU-6 host-catchup): the relaying host
      // need not be in the curated peer allowlist; the original
      // publisher's identity is bound by the envelope signature
      // and the sender-key AEAD chain.
      if (!trustedReplay && allowedPeers !== null && !allowedPeers.includes(fromPeerId)) {
        const reason = `peer "${fromPeerId}" not in allowlist for context graph "${contextGraphId}"`;
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return rejectOutcome(reason, false);
      }

      if (subGraphName) {
        const v = validateSubGraphName(subGraphName);
        if (!v.valid) {
          const reason = `invalid subGraphName "${subGraphName}": ${v.reason}`;
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
          return rejectOutcome(reason, false);
        }
      }

      const wireScopeVersion = contentScopeVersion ?? 0;
      if (wireScopeVersion !== GRAPH_KA_CONTENT_SCOPE_VERSION) {
        const reason = wireScopeVersion <= 1
          ? (() => {
              const error = new LegacyKnowledgeAssetReadOnlyError();
              return `${error.code}: ${error.message}`;
            })()
          : `UNSUPPORTED_KA_CONTENT_SCOPE_VERSION: ${wireScopeVersion}`;
        if (isOwnerTieOfferRequest(request)) {
          this.log.debug(ctx, `SWM write skipped: an owner tie offer for context graph "${contextGraphId}" carries no content to apply`);
        } else {
          this.log.warn(ctx, `SWM write rejected: ${reason}`);
        }
        return rejectOutcome(reason, false);
      }
      if ((manifest?.length ?? 0) !== 0) {
        const reason =
          'MIXED_KA_CONTENT_SCOPE: graph-scoped v2 messages must leave the legacy root manifest empty';
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return rejectOutcome(reason, false);
      }

      let contentScope;
      let graphAccessPolicy: 'public' | 'ownerOnly' | 'allowList';
      let graphAllowedPeers: string[];
      try {
        contentScope = createGraphKnowledgeAssetScope(
          kaUal ?? '',
          assertionVersion ?? '',
        );
        if ((kaUal ?? '').trim() !== contentScope.ual) {
          throw new Error(`kaUal is not canonical: ${kaUal ?? ''}`);
        }
        if (
          kaAuthorAddress &&
          !knowledgeAssetAgentAddressesEqual(kaAuthorAddress, contentScope.agentAddress)
        ) {
          throw new Error(
            `agentAddress "${kaAuthorAddress}" conflicts with kaUal author "${contentScope.agentAddress}"`,
          );
        }
        if (kaNumber) {
          let canonicalKaNumber: string;
          try {
            canonicalKaNumber = BigInt(kaNumber).toString();
          } catch {
            throw new Error(`invalid kaNumber "${kaNumber}"`);
          }
          if (canonicalKaNumber !== contentScope.kaNumber) {
            throw new Error(
              `kaNumber "${kaNumber}" conflicts with kaUal number "${contentScope.kaNumber}"`,
            );
          }
        }
        const privateCount = privateTripleCount ?? 0;
        if (!Number.isSafeInteger(privateCount) || privateCount < 0) {
          throw new Error(`invalid privateTripleCount ${privateCount}`);
        }
        const privateRootLength = privateMerkleRoot?.length ?? 0;
        if (privateCount > 0 && privateRootLength !== 32) {
          throw new Error(
            'privateTripleCount requires exactly one 32-byte privateMerkleRoot',
          );
        }
        if (privateCount === 0 && privateRootLength !== 0) {
          throw new Error(
            'privateMerkleRoot requires a positive privateTripleCount',
          );
        }
        const normalizedWirePolicy = String(wireAccessPolicy ?? '').trim();
        graphAccessPolicy = normalizedWirePolicy === ''
          ? (privateCount > 0 ? 'ownerOnly' : 'public')
          : normalizedWirePolicy === 'public'
            || normalizedWirePolicy === 'ownerOnly'
            || normalizedWirePolicy === 'allowList'
            ? normalizedWirePolicy
            : (() => { throw new Error(`invalid accessPolicy "${normalizedWirePolicy}"`); })();
        graphAllowedPeers = [...new Set(
          (wireAllowedPeers ?? []).map((peerId) => peerId.trim()).filter(Boolean),
        )].sort();
        if (graphAccessPolicy === 'allowList' && graphAllowedPeers.length === 0) {
          throw new Error('allowList accessPolicy requires allowedPeers');
        }
        if (graphAccessPolicy !== 'allowList' && graphAllowedPeers.length > 0) {
          throw new Error('allowedPeers requires allowList accessPolicy');
        }
      } catch (error) {
        const reason = `INVALID_KA_CONTENT_SCOPE: ${error instanceof Error ? error.message : String(error)}`;
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return rejectOutcome(reason, false);
      }

      const verifiedFields = { ...requestLifecycleFields, assetUal: contentScope.ual };
      verifiedLifecycleFields = verifiedFields;
      this.logSwmLifecycleEvent(ctx, 'swm_update_received', {
        ...verifiedFields,
        rootEntityCount: 0,
        outcome: 'received',
      });

      let quads: Quad[];
      try {
        quads = parseSimpleNQuads(new TextDecoder().decode(nquads));
        assertNoReceivedProtocolMetadata(quads);
      } catch (error) {
        const reason = `INVALID_KA_RDF: ${error instanceof Error ? error.message : String(error)}`;
        this.log.warn(ctx, `SWM write rejected: ${reason}`);
        return rejectOutcome(reason, false);
      }
      onPhase?.('decode', 'end');

      const author = await proveShareAuthor({ share: request, scope: contentScope, quads, delivery: { envelope, signedPayload },
        rostered, envelopeVerified: rostered || trustedReplay, sender: publisherPeerId, contractAuthorSeal: this.contractAuthorSeal,
        deploymentId: this.deploymentId?.(), byStatementOnly: context.byStatementOnly });
      if (!author.accepted) {
        this.log.warn(ctx, `SWM write rejected: neither the envelope nor the seal of ${contentScope.ual} proves its author`);
        return rejectOutcome('agent envelope verification failed', author.retryable);
      }

      await this.graphManager.ensureContextGraph(contextGraphId);

      if (subGraphName) {
        await this.graphManager.ensureSubGraph(contextGraphId, subGraphName);
        const registration = await ensureSubGraphRegistration(this.store, {
          contextGraphId,
          subGraphName,
          createdBy: publisherPeerId || 'swm-discovery',
          timestamp: new Date(),
        });
        if (registration.registered) {
          this.markContextGraphMetaDirtyFromQuads?.(registration.quads);
          this.log.info(ctx, `Auto-registered sub-graph "${subGraphName}" in context graph "${contextGraphId}" from SWM`);
        }
      }

      const expectedWireGraph = this.graphManager.dataGraphUri(contextGraphId);
      const swmGraph = knowledgeAssetLayerGraphUri(
        contextGraphId,
        MemoryLayer.SharedWorkingMemory,
        contentScope,
        subGraphName,
      );
      // All assertion versions currently replace the same exact per-KA layer
      // graph. Lock by UAL, not subject and not version, so concurrent version
      // deliveries cannot interleave a DROP/INSERT pair. The key is derived by
      // the SHARED helper so the public catch-up materializer serializes on the
      // identical string — see swmKaWriteLockKey for why drift here is silent.
      const lockKeys = [swmKaWriteLockKey(contextGraphId, subGraphName, contentScope.ual)];

      onPhase?.('store', 'start');
      const decision = await this.withWriteLocks(lockKeys, async (): Promise<SwmWriteDecision> => {
        onPhase?.('validate', 'start');
        const validation = validateCanonicalGraphScopedKnowledgeAssetPayload(
          quads,
          expectedWireGraph,
          publicTripleCount ?? 0,
        );
        if (!validation.valid) {
          const reason = validation.errors.join('; ');
          this.log.warn(ctx, `SWM validation rejected: ${reason}`);
          this.logSwmLifecycleEvent(ctx, 'swm_validation_failed', {
            ...verifiedFields,
            rootEntityCount: 0,
            outcome: 'rejected',
            retryable: false,
            reason,
            validationErrorCount: validation.errors.length,
          }, 'warn');
          return rejectWithinLocks('validation', reason);
        }
        this.logSwmLifecycleEvent(ctx, 'swm_validation_passed', {
          ...verifiedFields,
          rootEntityCount: 0,
          statementCount: quads.length,
          outcome: 'accepted',
        });
        onPhase?.('validate', 'end');

        // Validated as received; record and persist it in the form the store
        // returns it in.
        const normalized = acceptIncomingPublicQuads(quads).map((q) => ({ ...q, graph: swmGraph }));
        const operationTimestamp = new Date(Number(timestampMs));
        if (Number.isNaN(operationTimestamp.getTime())) {
          const reason = `invalid timestampMs ${String(timestampMs)}`;
          this.log.warn(ctx, `SWM validation rejected: ${reason}`);
          return rejectWithinLocks('validation', reason);
        }
        const resolveRootCompanion = () => subGraphName === undefined
          ? this.resolveDurableRootAtomicCompanion?.(Object.freeze({
              contextGraphId,
              kaUal: contentScope.ual,
              assertionVersion: contentScope.assertionVersion,
              shareOperationId,
              authorSeal: sealedShare.authorSeal,
            }))
          : undefined;
        const metaGraph = this.graphManager.sharedMemoryMetaUri(contextGraphId, subGraphName);
        let replacedPublisher: string | undefined;
        let root: Uint8Array | undefined;
        const contentRoot = (): Uint8Array => root ??= shareContentRoot(normalized, privateMerkleRoot);
        const persistLocallyTrustedControls = async (): Promise<void> => {
          // A version whose private part is here was written by this node, and so are its controls.
          if ((privateTripleCount ?? 0) > 0 && await this.privateAccess.holds({ contextGraphId, scope: contentScope, subGraphName })) return;
          const merkleRoot = contentRoot();
          // A received share never replaces an entry, which can be the one of this node's own publish or update.
          // Only the entry of the publisher whose share just gave way goes with that share.
          const entry = [this.store, contentScope.ual, contentScope.assertionVersion, ethers.hexlify(merkleRoot)] as const;
          if (await hasLocalControlEntry(...entry)
            && (replacedPublisher === undefined || (await readLocalControlEntry(...entry))?.publisherPeerId !== replacedPublisher)) return;
          await replaceLocallyTrustedKnowledgeAssetControlEnvelope(
            this.store,
            contentScope.ual,
            { assertionVersion: contentScope.assertionVersion, merkleRoot },
            { publisherPeerId, accessPolicy: graphAccessPolicy, allowedPeers: graphAllowedPeers },
          );
        };
        const incomingPrivateRootHex = privateMerkleRoot?.length
          ? ethers.hexlify(privateMerkleRoot).toLowerCase()
          : undefined;
        // GH#2273 — the resolver fails closed on a multi-valued head (catch-up union
        // residue). The monotonicity gate cannot read such a head, so NOTHING is written
        // (fail closed), and this path deliberately forgoes its own delete-then-insert
        // head rewrite, which would otherwise adopt whatever the inbound share claims
        // over a head we cannot even read. The rejection is TRANSIENT ('corrupt-head'
        // channel below): the corruption is local state the sync lane's
        // identity-preserving repair heals, so the sender's budget-bounded outbox must
        // keep the payload queued — a permanent drop would lose a valid newer share
        // that becomes applicable the moment the head converges.
        const headResolution = await tryResolveKnowledgeAssetWorkspaceHead({
          store: this.store,
          graphManager: this.graphManager,
          contextGraphId,
          kaUal: contentScope.ual,
          subGraphName,
        });
        if (headResolution.status === 'corrupt') {
          const reason = `CORRUPT_SWM_HEAD: ${headResolution.error.message}`;
          this.log.warn(ctx, `SWM share deferred: ${reason}`);
          return rejectWithinLocks('corrupt-head', reason);
        }
        const currentHead = headResolution.status === 'resolved' ? headResolution.head : undefined;
        if (currentHead) {
          const incomingVersion = BigInt(contentScope.assertionVersion);
          const currentVersion = BigInt(currentHead.assertionVersion);
          if (incomingVersion < currentVersion) {
            const reason = `STALE_KA_ASSERTION_VERSION: incoming=${incomingVersion}, current=${currentVersion}`;
            this.log.warn(ctx, `SWM validation rejected: ${reason}`);
            return rejectWithinLocks('validation', reason);
          }
          if (incomingVersion === currentVersion) {
            const publicDigest = workspacePublicQuadsDigest(normalized, currentHead.publicQuadsDigest);
            const sameAssertion =
              workspaceHeadIncludesShareOperationId(currentHead, shareOperationId) &&
              currentHead.publisherPeerId === publisherPeerId &&
              currentHead.publicQuadsDigest === publicDigest &&
              currentHead.publicTripleCount === (publicTripleCount ?? 0) &&
              currentHead.privateTripleCount === (privateTripleCount ?? 0) &&
              currentHead.privateMerkleRoot?.toLowerCase() === incomingPrivateRootHex &&
              currentHead.assertionGraph === swmGraph &&
              currentHead.access.accessPolicy === graphAccessPolicy &&
              currentHead.access.allowedPeers.slice().sort().join('\u0000') === graphAllowedPeers.join('\u0000');
            if (sameAssertion) {
              if (
                this.legacyApplyAllowedOracle !== undefined
                && !await this.legacyApplyAllowedOracle(contextGraphId, subGraphName ?? null)
              ) {
                return rejectWithinLocks(
                  'authority',
                  `legacy SWM apply is not authoritative for ${subGraphName === undefined ? 'root scope' : `subgraph "${subGraphName}"`} of context graph "${contextGraphId}"`,
                );
              }
              // A pre-upgrade or torn exact replay may have the graph/head but
              // no late-boundary witness. Replacing the same verified bytes
              // with the companion closes that gap atomically; without a
              // companion the replay remains the old no-churn path.
              const companion = resolveRootCompanion();
              if (companion !== undefined) {
                const replaced = await tryReplaceGraphWithDurableRootCompanionAtomically(
                  this.store,
                  swmGraph,
                  normalized,
                  companion,
                  { source: 'publisher.swm.graphScopedReplay.atomicRootCompanion' },
                );
                if (!replaced) {
                  throw Object.assign(
                    new Error('Root SWM replay requires atomic graph/subject replacement support'),
                    { code: 'SWM_ATOMIC_GRAPH_AND_SUBJECT_REPLACE_UNSUPPORTED' },
                  );
                }
              }
              // Refresh local-only controls so a retry completes a prior
              // head/sidecar tear.
              await persistLocallyTrustedControls();
              if (author.signedByAuthor) await dropShareAuthorProof(this.store, metaGraph, contextGraphId, shareOperationId);
              await this.authorSeals.keep(ctx, sealedShare, contentScope, contentRoot, { envelope, signedPayload, signer: author.signer });
              return swmWriteApplied;
            }
            // The later share stays, see shareGivesWay; a published one always does, and so does an owed one with the
            // same content. An owed one with other content is left to the check below: there the share gets a later try.
            const sameContent = currentHead.publicQuadsDigest === publicDigest && currentHead.privateMerkleRoot?.toLowerCase() === incomingPrivateRootHex;
            const givesWay = author.signer !== undefined
              && await shareGivesWay(this.store, metaGraph, contextGraphId, currentHead, {
                author: contentScope.agentAddress, signer: author.signer, signedByAuthor: author.signedByAuthor === true,
                samePublisher: currentHead.publisherPeerId === publisherPeerId, sameContent, signedAt: operationTimestamp })
              && !(sameContent && await this.headIsUnpromotedOwedAckCopy(contextGraphId, currentHead, currentVersion, subGraphName))
              && !await holdsPublishedVersion(this.store, contextGraphId, contentScope.ual, currentVersion, 'publisher.swm.graphScoped.publishedSameVersion');
            if (!givesWay) {
              const reason = `CONFLICTING_KA_ASSERTION_VERSION: ${contentScope.ual} version ${incomingVersion} is already bound to a different operation or content digest`;
              this.log.warn(ctx, `SWM validation rejected: ${reason}`);
              return rejectWithinLocks('validation', reason);
            }
            replacedPublisher = currentHead.publisherPeerId;
          }
          if (!author.signedByAuthor && currentHead.publisherPeerId !== publisherPeerId) {
            const reason = `KA_PUBLISHER_MISMATCH: ${contentScope.ual} is owned in SWM by ${currentHead.publisherPeerId}, not ${publisherPeerId}`;
            this.log.warn(ctx, `SWM validation rejected: ${reason}`);
            return rejectWithinLocks('validation', reason);
          }
          // Only the content that a transaction carries can be recorded once it is mined. No answer counts as open.
          if (await this.isPublishOpen?.(contextGraphId, contentScope.ual).catch(() => true)) {
            const reason = `KA_PUBLISH_OPEN: this node publishes ${contentScope.ual} version ${currentVersion}, and the result is not known yet`;
            this.log.info(ctx, `SWM share deferred: ${reason}`);
            return rejectWithinLocks('deferred', reason);
          }
          // A core replaces the StorageACK copy it signed only once that
          // version is in its VM (or the chain moved past it, which releases
          // the copy). Defer the newer share meanwhile, like a head repair:
          // the sender keeps it queued and it applies once the copy is
          // promoted.
          if (await this.headIsUnpromotedOwedAckCopy(contextGraphId, currentHead, currentVersion, subGraphName)) {
            const reason = `OWED_STORAGE_ACK_COPY: ${contentScope.ual} version ${currentVersion} is a StorageACK `
              + 'copy this node signed and has not promoted yet';
            this.log.info(ctx, `SWM share deferred: ${reason}`);
            return rejectWithinLocks('deferred', reason);
          }
        }
        // The shares that waited for a node while it was off can arrive after the published state. An older version, or
        // a copy of the published one, would then stand beside it until a cleanup finds it.
        const incoming = BigInt(contentScope.assertionVersion);
        const published = await readPublishedVersionHere(this.store, contextGraphId, contentScope.ual,
          'publisher.swm.graphScoped.overtakenShare');
        if (published !== undefined && published.version > incoming) {
          const reason = `STALE_KA_ASSERTION_VERSION: incoming=${incoming}, and a later version is published`;
          this.log.info(ctx, `SWM share not stored: ${reason}`);
          return rejectWithinLocks('validation', reason);
        }
        if (!currentHead && await isPublishedContentHere(this.store, published, {
          contextGraphId, subGraphName, kaUal: contentScope.ual, assertionVersion: contentScope.assertionVersion, publicTriples: normalized.length, merkleRoot: contentRoot,
        }, 'publisher.swm.graphScoped.publishedContent')) {
          this.log.info(ctx, `SWM share not stored: ${contentScope.ual} version ${incoming} is published here with this content`);
          return { applied: true, alreadyPublished: true };
        }

        if (casConditions && casConditions.length > 0) {
          const passed = await this.enforceCASConditions(casConditions, swmGraph, ctx);
          if (!passed) {
            // Intentional: we reject writes whose CAS pre-conditions don't hold
            // locally. This can cause temporary divergence if gossip delivers
            // writes out-of-order, but the originator's SWM-sync protocol
            // replays missed writes on reconnect, converging replicas eventually.
            // Accepting stale-CAS writes would silently corrupt local state.
            this.log.info(ctx, `Skipping SWM write ${shareOperationId} — remote CAS conditions not met`);
            return rejectWithinLocks('cas');
          }
        }

        // Authority may change while envelope verification, policy reads, or
        // the per-KA lock are pending. Re-check at the final pre-mutation
        // boundary so the catalog receiver remains the sole root materializer.
        if (
          this.legacyApplyAllowedOracle !== undefined
          && !await this.legacyApplyAllowedOracle(contextGraphId, subGraphName ?? null)
        ) {
          const scope = subGraphName === undefined ? 'root scope' : `subgraph "${subGraphName}"`;
          return rejectWithinLocks(
            'authority',
            `legacy SWM apply is not authoritative for ${scope} of context graph "${contextGraphId}"`,
          );
        }

        const rootCompanion = resolveRootCompanion();
        const replacedAtomically = await tryReplaceGraphWithDurableRootCompanionAtomically(
          this.store,
          swmGraph,
          normalized,
          rootCompanion,
          { source: 'publisher.swm.graphScopedReplace' },
        );
        if (!replacedAtomically) {
          throw Object.assign(
            new Error('Graph-scoped SWM writes require atomic TripleStore.update() support'),
            { code: 'SWM_ATOMIC_REPLACE_UNSUPPORTED' },
          );
        }
        // #2079: this graph's content just changed, so the catch-up lane's
        // materialization witness for it now describes bytes that are gone.
        //
        // This is the ONLY replace path outside the materializer holding a lock
        // the witness module can see — the key above is deliberately the same
        // `swmKaWriteLockKey` string — and the count gate cannot cover it,
        // because a replace leaves the count matching.
        //
        // Ordinarily a successful apply also advances the head, so catch-up
        // skips an older descriptor before the witness is consulted at all.
        // The case this closes is a TORN apply: the replace above succeeds and
        // the snapshot-file or head write then throws, leaving content=v2,
        // head=v1 and a witness for v1's digest. A peer re-offering v1 would
        // pass the head guard, pass the count gate, and HIT the witness —
        // reported materialized while the store holds v2. Pre-#2079 the
        // read-back returned false there and the graph was repaired.
        //
        // Best-effort: failing to drop a memo must never fail an apply that has
        // already committed.
        await invalidateSwmMaterializationWitness(this.store, swmGraph, {
          source: 'publisher.swm.graphScopedReplace.witnessInvalidate',
        }).catch(() => {});
        await storeKnowledgeAssetOperationPublicQuads({
          store: this.store,
          graphManager: this.graphManager,
          contextGraphId,
          shareOperationId,
          kaUal: contentScope.ual,
          assertionVersion: contentScope.assertionVersion,
          quads: normalized,
          privateMerkleRoot,
          privateTripleCount: privateTripleCount ?? 0,
          publisherPeerId,
          accessPolicy: graphAccessPolicy,
          allowedPeers: graphAllowedPeers,
          // An agent address, so that the name survives peer-key rotation (GH #748).
          agentAddress: author.agentAddress, claimedAgentAddress: author.claimedAgentAddress,
          authorStatement: request.authorStatement,
          authorProof: author.provenByStatement ? 'signed' : author.provenBySeal ? 'seal' : author.claimedAgentAddress ? 'none' : undefined,
          subGraphName,
          timestamp: operationTimestamp,
          publicSnapshotStore: this.publicSnapshotStore,
        });
        await storeKnowledgeAssetWorkspaceHead({
          store: this.store,
          graphManager: this.graphManager,
          contextGraphId,
          kaUal: contentScope.ual,
          assertionVersion: contentScope.assertionVersion,
          shareOperationId,
          subGraphName,
        });
        // The transport/envelope checks above authenticate these mutable
        // controls. Persist them outside sync-visible metadata, anchored to
        // this assertion's locally recomputed root, only after the durable SWM
        // head has committed. Receipt recovery must fail closed without them.
        await persistLocallyTrustedControls();
        await this.authorSeals.keep(ctx, sealedShare, contentScope, contentRoot, { envelope, signedPayload, signer: author.signer });

        return swmWriteApplied;
      });

      onPhase?.('store', 'end');
      // The node has the content, so the sender is done. Nothing changed here that anybody waits to hear of.
      if (decision.applied && decision.alreadyPublished) return appliedSharedMemoryOutcome(verifiedFields, 0);
      if (decision.applied) {
        // PR-A R1: only record the observation after the apply actually
        // succeeded — passing allowlist + sub-graph validation + CAS +
        // the durable store insert. Recording earlier would let
        // rejected duplicate deliveries count as "redundant applies"
        // and skew the `/api/slo` metric.
        this.recordSeenShareOp(contextGraphId, shareOperationId, ctx);
        this.logSwmLifecycleEvent(ctx, 'swm_state_changed', {
          ...verifiedFields,
          rootEntityCount: 0,
          statementCount: quads.length,
          insertedCount: quads.length,
          outcome: 'applied',
        });
        this.log.info(ctx, `Stored SWM write ${shareOperationId} (${quads.length} quads)`);
        this.eventBus.emit(DKGEvent.MEMORY_GRAPH_CHANGED, {
          contextGraphId,
          layers: ['swm'],
          subGraphName,
          operation: 'shared_memory_gossiped',
          source: 'gossip',
          counts: { triples: quads.length },
        });
        return appliedSharedMemoryOutcome(verifiedFields, quads.length);
      }
      // Rejected by the locked closure. The kind -> outcome policy lives
      // HERE, in one switch adjacent to the channel docs: 'validation' is
      // deterministic (retry produces the same outcome, so permanent); 'cas'
      // is TRANSIENT (PR-C codex R4 — the missed upstream write might still
      // arrive and make the condition pass); 'corrupt-head' is TRANSIENT for
      // the same convergent-local-state reason (GH#2273 — sync repair
      // collapses the multi-valued head, and the sender's budget-bounded
      // outbox must keep the payload queued rather than record a terminal
      // drop of a share that will apply once the head heals).
      const rejectionKind = decision.kind;
      switch (rejectionKind) {
        case 'authority':
          return rejectedSharedMemoryOutcome(
            verifiedFields,
            decision.reason ?? 'legacy SWM apply is no longer authoritative',
            false,
            true,
          );
        case 'corrupt-head':
          return rejectedSharedMemoryOutcome(
            verifiedFields,
            `${decision.reason ?? 'CORRUPT_SWM_HEAD'} (transient: may apply after sync repair converges the head)`,
            true,
            true,
          );
        case 'deferred':
          // The stored copy is healthy, and a result that is still to come decides. The sender's outbox tries again for a
          // while, and after that a sync brings the share.
          return rejectedSharedMemoryOutcome(
            verifiedFields,
            `${decision.reason ?? 'SWM_SHARE_DEFERRED'} (transient: may apply once that is settled)`,
            true,
            true,
          );
        case 'cas':
          return rejectedSharedMemoryOutcome(
            verifiedFields,
            'CAS pre-conditions not met against current SWM state (transient: may apply after upstream writes converge)',
            true,
            true,
          );
        case 'validation':
          return rejectedSharedMemoryOutcome(
            verifiedFields,
            decision.reason ?? 'validation rejected graph-scoped KA payload (permanent)',
            false,
            true,
          );
        default: {
          // Compile-time exhaustiveness: a future SwmWriteDecision kind fails
          // HERE instead of silently inheriting the permanent validation
          // policy.
          const unreachable: never = rejectionKind;
          return unreachable;
        }
      }
    } catch (err) { return this.failedWorkspaceApply(ctx, err, verifiedLifecycleFields); }
  }

  private decodeWorkspaceGossipMessage(data: Uint8Array): WorkspaceGossipDecodeResult {
    let envelope: GossipEnvelopeMsg | undefined;
    try {
      envelope = decodeGossipEnvelope(data);
    } catch {
      // Legacy raw workspace messages are still valid for non-agent-gated CGs.
    }
    if (
      envelope?.version === GOSSIP_ENVELOPE_VERSION &&
      envelope.type === GOSSIP_TYPE_WORKSPACE_PUBLISH &&
      envelope.payload &&
      envelope.payload.length > 0
    ) {
      const signedPayload = new Uint8Array(envelope.payload);
      const encryptedPayload = this.decodeEncryptedWorkspacePayload(signedPayload);
      const senderKeyMessage = encryptedPayload ? undefined : this.decodeSwmSenderKeyMessage(signedPayload);
      return {
        request: encryptedPayload || senderKeyMessage ? undefined : decodeWorkspacePublishRequest(signedPayload),
        envelope,
        signedPayload,
        encryptedPayload,
        senderKeyMessage,
        encrypted: encryptedPayload !== undefined || senderKeyMessage !== undefined,
      };
    }
    // OT-RFC-38 LU-11 chunked curated publish envelope. The payload is
    // `[32-byte batchId][ciphertext]` and is NEVER a WorkspacePublishRequest
    // — pre-LU-11 cores would (correctly) drop this in the legacy decoder.
    // We surface it here as `signedPayload = envelope.payload` so the
    // chunked-aware ingest path can run its own [batchId|ct] split AND so
    // `verifyHostModeEnvelopeAuthority` can pick the V2 signing helper
    // via the envelope's `type` discriminator. `request` stays undefined
    // — callers MUST inspect `envelope.type` before treating
    // `signedPayload` as a publish request.
    if (
      envelope?.version === GOSSIP_ENVELOPE_VERSION &&
      envelope.type === GOSSIP_TYPE_WORKSPACE_PUBLISH_CHUNKED &&
      envelope.payload &&
      envelope.payload.length > 0
    ) {
      return {
        request: undefined,
        envelope,
        signedPayload: new Uint8Array(envelope.payload),
        encrypted: true,
      };
    }
    return {
      request: decodeWorkspacePublishRequest(data),
      signedPayload: data,
      encrypted: false,
    };
  }

  private decodeEncryptedWorkspacePayload(payload: Uint8Array): EncryptedWorkspacePayloadMsg | undefined {
    try {
      const encrypted = decodeEncryptedWorkspacePayload(payload);
      return encrypted.type === ENCRYPTED_WORKSPACE_ENVELOPE_TYPE ? encrypted : undefined;
    } catch {
      return undefined;
    }
  }

  private decodeSwmSenderKeyMessage(payload: Uint8Array): SwmSenderKeyMessageMsg | undefined {
    try {
      const message = decodeSwmSenderKeyMessageWire(payload);
      return message.type === SWM_SENDER_KEY_MESSAGE_TYPE ? message : undefined;
    } catch {
      return undefined;
    }
  }

  private async decryptEncryptedWorkspacePayload(
    encrypted: EncryptedWorkspacePayloadMsg,
    contextGraphId: string,
  ): Promise<Uint8Array> {
    if (!this.workspaceRecipientPrivateKeys) {
      throw new Error(`No local workspace recipient encryption keys available for context graph "${contextGraphId}"`);
    }
    const recipientKeys = await this.workspaceRecipientPrivateKeys(contextGraphId);
    const decrypted = await decryptWorkspacePayload(encrypted, recipientKeys);
    return decrypted.plaintext;
  }

  /**
   * Lightweight authority check for LU-6 host-mode ingest.
   *
   * Validates raw gossip bytes against the curated CG's agent
   * allowlist + peer allowlist WITHOUT attempting decryption — the
   * chain key lives on members, not on the hosting core. Returns
   * `{ accepted: true }` only if:
   *   - the bytes decode as an agent-signed `GossipEnvelopeMsg`
   *     bound to `contextGraphId`,
   *   - the envelope signature is valid and recovers to an
   *     address present in the CG's agent gate
   *     (DKG_ALLOWED_AGENT ∪ DKG_PARTICIPANT_AGENT),
   *   - if a peer allowlist is set on the CG, `fromPeerId` is in
   *     it.
   *
   * Codex PR #610 R4 (DoS): without this check, any peer that
   * could reach the gossip topic could spam a core's
   * `SwmHostModeStore` with structurally-valid-but-unauthorized
   * envelopes and evict legitimate history once the per-CG FIFO
   * cap kicked in.
   *
   * Returns `{ accepted: false, reason }` on every failure so
   * the caller can log a single concise breadcrumb.
   */
  async verifyHostModeEnvelopeAuthority(
    rawBytes: Uint8Array,
    contextGraphId: string,
    fromPeerId: string,
    options?: {
      /**
       * GH #1124 — resolver the host-mode ingest caller injects to prove this CG
       * is FULLY OPEN (`accessPolicy === 0` AND `publishPolicy === 1`). This
       * verifier CALLS it and enforces BOTH axes itself, so the self-signed
       * exception cannot be taken by merely passing a flag — it requires the
       * caller's actual (forced-fresh, fail-closed) on-chain policy. Any
       * undefined/throw → treated as NOT open (fail-closed). When the policy
       * resolves open, the self-signed public path is taken REGARDLESS of
       * whether a (possibly STALE) participant/agent allowlist still exists on
       * the CG, because an open-publish CG admits ANY authorized publisher — the
       * contract's `isAuthorizedPublisher` ignores `participantAgents` for open
       * publish, so a CG flipped to open publish without clearing its old
       * allowlist must NOT fall into the curated branch and drop valid open
       * publishers (otReviewAgent #1239). When unset, only curated/allowlisted
       * traffic is accepted (a no-allowlist CG is dropped defensively). Callers
       * SHOULD skip passing this for obviously-ciphertext envelopes so the
       * dominant curated path pays no chain read.
       */
      resolveOpenPublishPolicy?: () => Promise<{ accessPolicy?: number; publishPolicy?: number }>;
    },
  ): Promise<HostModeEnvelopeAuthorityVerdict> {
    const ctx = createOperationContext('share');
    let decoded: WorkspaceGossipDecodeResult;
    try {
      decoded = this.decodeWorkspaceGossipMessage(rawBytes);
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      return { accepted: false, reasonCode: 'DECODE_FAILED', reason: `decode failed: ${reason}` };
    }
    const { envelope, signedPayload, request } = decoded;
    if (!envelope) {
      return { accepted: false, reasonCode: 'UNSIGNED', reason: 'unsigned envelope (host mode requires agent-signed gossip)' };
    }
    // Agent and peer gates are two views of the same authority snapshot. Read
    // the injected projection once so an authority-backed oracle is not
    // resolved twice for one host-mode envelope.
    const readProjectedMeta = this.createContextGraphMetaOracleRead(contextGraphId);
    const agentGateAddresses = await withRpcUsageSite(
      CG_AUTH_RPC_SITES.hostEnvelope,
      () => this.getContextGraphAgentGateAddresses(contextGraphId, readProjectedMeta),
    );
    const allowedPeers = await this.getContextGraphAllowedPeers(contextGraphId, readProjectedMeta);

    // GH #1124 — resolve "fully-open (self-publishable) CG" HERE rather than
    // trusting a caller flag: the caller injects the (forced-fresh, fail-closed)
    // on-chain policy resolver and THIS verifier enforces BOTH axes
    // (accessPolicy === 0 AND publishPolicy === 1). Any undefined/throw → not
    // open (fail-closed). Gated INDEPENDENTLY of `agentGateAddresses`: an
    // open-publish CG admits ANY authorized publisher (the contract's
    // `isAuthorizedPublisher` ignores `participantAgents` for open publish), so a
    // CG that retains a STALE participant allowlist after being flipped open must
    // NOT fall into the curated branch and drop valid open publishers.
    let confirmedOpenPublish = false;
    if (options?.resolveOpenPublishPolicy) {
      try {
        const { accessPolicy, publishPolicy } = await options.resolveOpenPublishPolicy();
        confirmedOpenPublish = accessPolicy === 0 && publishPolicy === 1;
      } catch {
        confirmedOpenPublish = false;
      }
    }

    if (confirmedOpenPublish) {
      // Self-signed public path — verify through the SAME `verifyAgentEnvelope`
      // the curated path uses (signature + 5-minute timestamp-freshness window:
      // replay / store-eviction guard), with the claimed signer as its own
      // one-entry allowlist (self-consistency). Accepted regardless of any
      // (stale) participant gate, per the open-publish rationale above.
      if (!envelope.agentAddress || !ethers.isAddress(envelope.agentAddress)) {
        return { accepted: false, reasonCode: 'SIG_VERIFY_FAILED', reason: 'public-CG envelope missing a valid signer address' };
      }
      const selfConsistent = await this.verifyAgentEnvelope(
        envelope, signedPayload, contextGraphId, [ethers.getAddress(envelope.agentAddress)], ctx, { requireLocalMembership: false },
      );
      if (selfConsistent.kind !== 'verified') {
        return { accepted: false, reasonCode: 'SIG_VERIFY_FAILED', reason: 'public-CG envelope failed signature/freshness verification' };
      }
      // A public self-signed host-mode entry is later applied via host catchup
      // with `trustedReplay` (which SKIPS the publisherPeerId↔sender transport
      // binding at apply time — see the `!trustedReplay && publisherPeerId !==
      // fromPeerId` guard below). So bind it HERE, before it is ever stored:
      //   1. REQUIRE a decoded WorkspacePublishRequest — a ciphertext / garbage
      //      payload has no verifiable inner identity, so reject it (don't fall
      //      through to accept as the prior `request && …` check did).
      //   2. Bind the inner request to THIS CG (the apply path derives the target
      //      from `request.contextGraphId`) — block cross-CG injection on the
      //      open host-mode topic.
      //   3. Bind `request.publisherPeerId` to the actual sender. Without this a
      //      peer could relay an honestly-signed public envelope naming a
      //      DIFFERENT publisherPeerId and have catchup apply the write under that
      //      spoofed publisher/ownership identity (otReviewAgent #1239-r4).
      if (!request) {
        return { accepted: false, reasonCode: 'CG_MISMATCH', reason: 'public-CG envelope carries no decodable WorkspacePublishRequest' };
      }
      if (request.contextGraphId !== contextGraphId) {
        return { accepted: false, reasonCode: 'CG_MISMATCH', reason: `inner request contextGraphId "${request.contextGraphId}" != envelope CG "${contextGraphId}"` };
      }
      if (request.publisherPeerId !== fromPeerId) {
        return { accepted: false, reasonCode: 'PUBLISHER_PEER_MISMATCH', reason: `public-CG inner publisherPeerId "${request.publisherPeerId}" does not match sender "${fromPeerId}"` };
      }
      return { accepted: true };
    }

    if (agentGateAddresses === null) {
      // Not confirmed open-publish AND no curated allowlist → curated mid-race or
      // unknown → drop defensively. (The host-mode ingest caller keys its
      // transient-race log off `reasonCode === 'NO_AGENT_ALLOWLIST'` — keep the
      // code stable.)
      return { accepted: false, reasonCode: 'NO_AGENT_ALLOWLIST', reason: 'no agent allowlist on context graph' };
    }
    if (allowedPeers !== null && !allowedPeers.includes(fromPeerId)) {
      return { accepted: false, reasonCode: 'PEER_NOT_IN_ALLOWLIST', reason: `peer ${fromPeerId} not in peer allowlist` };
    }
    const verified = await this.verifyAgentEnvelope(
      envelope,
      signedPayload,
      contextGraphId,
      agentGateAddresses,
      ctx,
      { requireLocalMembership: false },
    );
    if (verified.kind !== 'verified') {
      return { accepted: false, reasonCode: 'SIG_VERIFY_FAILED', reason: 'agent envelope verification failed (see preceding WARN log)' };
    }
    return { accepted: true };
  }

  private async verifyAgentEnvelope(
    envelope: GossipEnvelopeMsg | undefined,
    payload: Uint8Array,
    contextGraphId: string,
    agentGateAddresses: string[],
    ctx: import('@origintrail-official/dkg-core').OperationContext,
    options?: {
      /**
       * When false, skip the final "local node is a CG member"
       * check. LU-6 host-mode ingest uses this — a core node
       * relays/stores ciphertext for a CG it is NOT a member of,
       * so requiring `localAgentAddresses` overlap with the
       * allowlist would always fail and reject every host-mode
       * envelope. The remaining (cryptographic) checks still run.
       */
      requireLocalMembership?: boolean;
      /**
       * When true, skip the `GOSSIP_ENVELOPE_FRESHNESS_MS` 5-minute
       * timestamp window. LU-6 host-catchup replay uses this — a
       * member replaying envelopes pulled from a host store hours/
       * days after the original write would otherwise reject every
       * aged envelope as `stale or invalid gossip timestamp`. Safe
       * because the signature + sender-key AEAD chain still
       * verifies, and host catalog `seqno` monotonicity prevents
       * actual replay attacks. Codex PR #610 round-2 finding #1.
       */
      skipTimestampFreshness?: boolean;
    },
  ): Promise<AgentEnvelopeVerdict> {
    if (!envelope) {
      this.log.warn(ctx, `SWM write rejected: unsigned workspace gossip for agent-gated context graph "${contextGraphId}"`);
      return AGENT_ENVELOPE_INVALID;
    }

    // OT-RFC-38 LU-11: accept both the legacy single-blob type
    // (`share-write`) and the chunked curated type (`share-write-chunked`).
    // The chunked path uses `computeGossipSigningPayloadV2` for its
    // signature so we dispatch the right verifier below based on the
    // exact type string.
    if (
      envelope.version !== GOSSIP_ENVELOPE_VERSION
      || (envelope.type !== GOSSIP_TYPE_WORKSPACE_PUBLISH
        && envelope.type !== GOSSIP_TYPE_WORKSPACE_PUBLISH_CHUNKED)
    ) {
      this.log.warn(ctx, `SWM write rejected: invalid gossip envelope type/version for context graph "${contextGraphId}"`);
      return AGENT_ENVELOPE_INVALID;
    }
    if (envelope.contextGraphId !== contextGraphId) {
      this.log.warn(ctx, `SWM write rejected: envelope contextGraphId "${envelope.contextGraphId}" does not match payload "${contextGraphId}"`);
      return AGENT_ENVELOPE_INVALID;
    }
    if (!envelope.signature || envelope.signature.length === 0) {
      this.log.warn(ctx, `SWM write rejected: missing agent signature for context graph "${contextGraphId}"`);
      return AGENT_ENVELOPE_INVALID;
    }

    const timestampMs = Date.parse(envelope.timestamp);
    if (!Number.isFinite(timestampMs)) {
      this.log.warn(ctx, `SWM write rejected: invalid gossip timestamp "${envelope.timestamp}"`);
      return AGENT_ENVELOPE_INVALID;
    }
    if (!options?.skipTimestampFreshness && Math.abs(this.now() - timestampMs) > GOSSIP_ENVELOPE_FRESHNESS_MS) {
      this.log.warn(ctx, `SWM write rejected: stale or invalid gossip timestamp "${envelope.timestamp}"`);
      return AGENT_ENVELOPE_INVALID;
    }

    let claimedAgent: string;
    let recovered: string;
    try {
      claimedAgent = ethers.getAddress(envelope.agentAddress);
      // OT-RFC-38 LU-11: dispatch the signing helper by envelope type.
      // Chunked envelopes MUST verify against `computeGossipSigningPayloadV2`
      // because the publisher folded `swmMessageIndex` into the signed
      // payload to prevent chunk-index re-attribution attacks. Falling
      // back to V1 here would reject every legitimate chunked envelope.
      const signingPayload = envelope.type === GOSSIP_TYPE_WORKSPACE_PUBLISH_CHUNKED
        ? computeGossipSigningPayloadV2(
            envelope.type,
            envelope.contextGraphId,
            envelope.timestamp,
            payload,
            typeof envelope.swmMessageIndex === 'number' ? envelope.swmMessageIndex : 0,
          )
        : computeGossipSigningPayload(
            envelope.type,
            envelope.contextGraphId,
            envelope.timestamp,
            payload,
          );
      recovered = ethers.verifyMessage(signingPayload, ethers.hexlify(envelope.signature));
    } catch (err) {
      this.log.warn(ctx, `SWM write rejected: invalid agent signature (${err instanceof Error ? err.message : String(err)})`);
      return AGENT_ENVELOPE_INVALID;
    }

    if (recovered.toLowerCase() !== claimedAgent.toLowerCase()) {
      this.log.warn(ctx, `SWM write rejected: recovered signer ${recovered} does not match envelope agent ${claimedAgent}`);
      return AGENT_ENVELOPE_INVALID;
    }

    // Authenticated; admission is separate so a fresh gate can re-admit the signer without verifying it again.
    return admitAgentSigner({
      signer: recovered,
      contextGraphId,
      agentGateAddresses,
      requireLocalMembership: options?.requireLocalMembership !== false,
      localAgentAddresses: this.localAgentAddresses?.bind(this),
      logWarn: (message) => this.log.warn(ctx, message),
    });
  }

  /**
   * Read a single agent-list predicate (allowed / participant / revoked)
   * for a context graph from the local `_meta` graph. Used as the per-field
   * store fallback when the (partial) projection did not carry that field.
   */
  private async queryMetaAgents(contextGraphId: string, predicate: string): Promise<string[]> {
    const cgMeta = contextGraphMetaUri(contextGraphId);
    const cgData = contextGraphDataUri(contextGraphId);
    const result = await this.store.query(
      `SELECT ?agent WHERE { GRAPH <${cgMeta}> { <${cgData}> <${predicate}> ?agent } }`,
    );
    if (result.type !== 'bindings') return [];
    return result.bindings
      .map(row => row['agent'])
      .filter((v): v is string => typeof v === 'string')
      .map(stripRdfLiteral);
  }

  /**
   * Build a lazy request-local read of the projected context-graph metadata.
   * Laziness preserves the RPC-usage context of the first gate that consumes
   * it; promise memoization keeps every later gate on the same snapshot.
   */
  private createContextGraphMetaOracleRead(
    contextGraphId: string,
  ): ContextGraphMetaOracleRead | undefined {
    const oracle = this.contextGraphMetaOracle;
    if (oracle === undefined) return undefined;
    let projected: Promise<ContextGraphMetaOracleRecord | null> | undefined;
    return () => {
      projected ??= oracle(contextGraphId);
      return projected;
    };
  }

  /**
   * Returns the peer allowlist for a context graph, or null if no allowlist
   * is set (open CG — all peers allowed).
   */
  private async getContextGraphAllowedPeers(
    contextGraphId: string,
    readProjectedMeta?: ContextGraphMetaOracleRead,
  ): Promise<string[] | null> {
    // The oracle record is intentionally PARTIAL (OT-RFC-49 public
    // projection): a populated record does NOT imply every gate field
    // was projected. Short-circuit on the projection ONLY for the
    // `allowedPeers` field, and ONLY when that field was actually
    // projected (`!== undefined`). Treating the whole record as a
    // complete snapshot here would let a projection that carried only
    // `accessPolicy`/agent fields skip the peer allowlist entirely
    // (returns null ⇒ "open CG — all peers allowed").
    const projected = await (readProjectedMeta?.() ?? this.contextGraphMetaOracle?.(contextGraphId));
    if (projected?.allowedPeers !== undefined) {
      const peers = [...new Set(projected.allowedPeers.filter((v): v is string => typeof v === 'string'))];
      return peers.length > 0 ? peers : null;
    }

    const cgMeta = contextGraphMetaUri(contextGraphId);
    const cgData = contextGraphDataUri(contextGraphId);
    const result = await this.store.query(
      `SELECT ?peer WHERE { GRAPH <${cgMeta}> { <${cgData}> <${DKG_ONTOLOGY.DKG_ALLOWED_PEER}> ?peer } }`,
    );
    if (result.type !== 'bindings' || result.bindings.length === 0) {
      return null;
    }
    return result.bindings
      .map(row => row['peer'])
      .filter((v): v is string => typeof v === 'string')
      .map(stripRdfLiteral);
  }

  /** Revoked tombstones, lowercased: the projection when it carried the field, otherwise `_meta`.
   * Applied to whichever source an allowlist comes from (a projected revocation kicks a store member). */
  private async getContextGraphRevokedAgents(
    contextGraphId: string,
    projected: ContextGraphMetaOracleRecord | null | undefined,
  ): Promise<ReadonlySet<string>> {
    const revokedAgents = projected?.revokedAgents ?? await this.queryMetaAgents(contextGraphId, DKG_ONTOLOGY.DKG_REVOKED_AGENT);
    return new Set(revokedAgents
      .filter((v): v is string => typeof v === 'string' && ethers.isAddress(v))
      .map((v) => v.toLowerCase()));
  }

  /** The revocations and peer allowlist of the metadata as it is now, from one projected read. */
  private async readAdmissionMetadata(contextGraphId: string, read = this.createContextGraphMetaOracleRead(contextGraphId)): Promise<AdmissionMetadata> {
    const revokedAgents = await this.getContextGraphRevokedAgents(contextGraphId, await read?.());
    return { revokedAgents, allowedPeers: await this.getContextGraphAllowedPeers(contextGraphId, read) };
  }

  /**
   * Returns the accepted SWM writer agent addresses for a context graph, or
   * null if the graph is not agent-gated. Includes DKG_ALLOWED_AGENT and
   * DKG_PARTICIPANT_AGENT metadata.
   */
  private async getContextGraphAgentGateAddresses(
    contextGraphId: string,
    readProjectedMeta?: ContextGraphMetaOracleRead,
  ): Promise<string[] | null> {
    // The oracle record is intentionally PARTIAL (OT-RFC-49 public
    // projection): each gate field is resolved INDEPENDENTLY from the
    // projection-if-present-else-store, so a projection that carried
    // only `revokedAgents` (or only `accessPolicy`) cannot silently
    // discard revocations or skip the allowlist. The allowlist
    // (allowed + participant) and the revoked tombstone set are
    // resolved separately and then subtracted — short-circuiting on a
    // whole truthy record here would let a partial projection fall
    // back to a *stale store allowlist with no revocation applied*.
    const projected = await (readProjectedMeta?.() ?? this.contextGraphMetaOracle?.(contextGraphId));
    const revoked = await this.getContextGraphRevokedAgents(contextGraphId, projected);

    // Resolve EACH allowlist field (allowed, participant) INDEPENDENTLY:
    // projection-if-that-specific-field-was-projected, else `_meta` store
    // fallback for that one field. A partial projection that carried only
    // `allowedAgents` must NOT suppress the store fallback for
    // `participantAgents` (and vice versa) — otherwise the gate would be
    // built from a half-empty allowlist and silently drop legitimate
    // writers whose membership lives only in the field the oracle omitted.
    const allowedResolved = projected?.allowedAgents !== undefined
      ? projected.allowedAgents
      : await this.queryMetaAgents(contextGraphId, DKG_ONTOLOGY.DKG_ALLOWED_AGENT);
    const participantResolved = projected?.participantAgents !== undefined
      ? projected.participantAgents
      : await this.queryMetaAgents(contextGraphId, DKG_ONTOLOGY.DKG_PARTICIPANT_AGENT);

    // The CG is agent-gated iff EITHER field resolved to any member (from
    // projection or store). `null` ⇒ not curated (caller falls through);
    // an empty-but-non-null list ⇒ curated-then-fully-revoked (rejects all).
    const allowlist: string[] | null =
      allowedResolved.length > 0 || participantResolved.length > 0
        ? [...allowedResolved, ...participantResolved]
        : null;

    if (allowlist !== null) {
      const agents = allowlist
        .filter((v): v is string => typeof v === 'string' && ethers.isAddress(v) && !revoked.has(v.toLowerCase()))
        .map((v) => ethers.getAddress(v));
      const unique = [...new Set(agents)];
      if (unique.length > 0) return unique;
      // The CG IS agent-gated (an allowlist field was present) but every
      // member is revoked — return an empty gate (rejects all writers),
      // NOT null (which the caller reads as "not curated → fall through").
      if (allowlist.length > 0) return [];
    }

    // OT-RFC-38 / LU-6 Phase B: chain-backed fallback when the local
    // meta-graph has no allowlist triples. Hits on hosting cores that
    // are NOT CG members (so they never received the curator's meta
    // gossip), letting them authoritatively verify gossip envelopes
    // against the on-chain `ContextGraphStorage.getParticipantAgents`
    // truth. Returns `null` when the chain has no answer either —
    // the caller treats that as "not curated, reject defensively"
    // (`verifyHostModeEnvelopeAuthority`) which is the correct
    // failure mode.
    // Lifted out of `this` so the labelled closure below calls it directly.
    // Safe because it is an INJECTED callback (assigned from options in the
    // constructor), not a prototype method, so it has no `this` of its own to
    // lose — but this is a G2-adjacent admission path, so the reason is written
    // down rather than rediscovered.
    const chainAgentGateOracle = this.chainAgentGateOracle;
    if (chainAgentGateOracle) {
      try {
        const chainAgents = await withRpcUsageSite(
          CG_AUTH_RPC_SITES.hostAdmit,
          () => chainAgentGateOracle.call(this, contextGraphId),
        );
        if (chainAgents && chainAgents.length > 0) {
          const normalised = chainAgents
            .filter((v) => ethers.isAddress(v))
            .map((v) => ethers.getAddress(v));
          if (normalised.length > 0) {
            return [...new Set(normalised)];
          }
        }
      } catch (err) {
        this.log.warn(
          createOperationContext('share'),
          `chainAgentGateOracle threw for "${contextGraphId}": ${err instanceof Error ? err.message : String(err)} — treating as no allowlist`,
        );
      }
    }

    // OT-RFC-38 / LU-6 Phase B — final fallback: beacon-pinned curator
    // EOA. Hits during the pre-registration and chain-event-race
    // windows where the chain oracle has no answer but the curator has
    // already broadcast (and we verified) a discovery beacon
    // committing themselves as the curator for this CG. Returning
    // `[curatorEoa]` admits envelopes signed by that one address only
    // — sufficient to keep curator-side writes flowing until the
    // chain truth catches up, and tight enough that no other signer
    // can sneak ciphertext through during the race window.
    //
    // See `beaconCuratorOracle` jsdoc for why the curator signature on
    // the beacon makes this safe.
    if (this.beaconCuratorOracle) {
      try {
        const curatorEoa = await this.beaconCuratorOracle(contextGraphId);
        if (curatorEoa && ethers.isAddress(curatorEoa)) {
          return [ethers.getAddress(curatorEoa)];
        }
      } catch (err) {
        this.log.warn(
          createOperationContext('share'),
          `beaconCuratorOracle threw for "${contextGraphId}": ${err instanceof Error ? err.message : String(err)} — treating as no allowlist`,
        );
      }
    }
    return null;
  }

  /**
   * True only on an authenticated proof that this CG's access policy is
   * public (live on-chain, or an unregistered graph's accepted owner-signed
   * policy; see the oracle's wiring in the agent).
   *
   * Fail-closed by construction: no oracle, a `false` answer, or a throw all
   * yield `false` ("not proven public"), which keeps the encryption
   * requirement. This mirrors the sender's `isContextGraphSwmPublic` so the
   * two sides of the wire cannot disagree about whether plaintext SWM is
   * acceptable. A throw is logged rather than swallowed silently — a
   * persistently failing probe means agent-gated public CGs keep rejecting
   * plaintext, which is safe but worth diagnosing.
   */
  private async isContextGraphProvenPublic(
    contextGraphId: string,
    ctx: OperationContext,
  ): Promise<boolean> {
    if (!this.publicAccessPolicyOracle) return false;
    try {
      return await this.publicAccessPolicyOracle(contextGraphId);
    } catch (err) {
      this.log.warn(
        ctx,
        `public-access probe failed for "${contextGraphId}" — treating as NOT public `
        + `(fail-closed: agent-gated SWM keeps requiring encryption): `
        + `${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  private async contextGraphHasPrivateAccessPolicy(
    contextGraphId: string,
    readProjectedMeta?: ContextGraphMetaOracleRead,
  ): Promise<boolean> {
    if ((Object.values(SYSTEM_CONTEXT_GRAPHS) as string[]).includes(contextGraphId)) {
      return false;
    }

    // Field-specific short-circuit: only when `accessPolicy` was actually
    // projected (`!== undefined`). The oracle record is PARTIAL, so a
    // record carrying only agent/peer fields must NOT be read as
    // "accessPolicy absent ⇒ not private"; fall back to the store.
    const projected = await (readProjectedMeta?.() ?? this.contextGraphMetaOracle?.(contextGraphId));
    if (projected?.accessPolicy !== undefined) {
      return projected.accessPolicy.trim().toLowerCase() === 'private';
    }

    const ontologyGraph = contextGraphDataUri(SYSTEM_CONTEXT_GRAPHS.ONTOLOGY);
    const cgMeta = contextGraphMetaUri(contextGraphId);
    const cgData = contextGraphDataUri(contextGraphId);
    const result = await this.store.query(
      `SELECT ?policy WHERE {
        {
          GRAPH <${ontologyGraph}> {
            <${cgData}> <${DKG_ONTOLOGY.DKG_ACCESS_POLICY}> ?policy
          }
        } UNION {
          GRAPH <${cgMeta}> {
            <${cgData}> <${DKG_ONTOLOGY.DKG_ACCESS_POLICY}> ?policy
          }
        }
      }`,
    );
    if (result.type !== 'bindings') {
      return false;
    }
    return result.bindings.some((row) => {
      const policy = row['policy'];
      return typeof policy === 'string' && stripRdfLiteral(policy) === 'private';
    });
  }

  /**
   * Remove the SWM meta link for a specific rootEntity.
   * Only deletes the entire operation subject when no rootEntity links remain,
   * preserving metadata for other roots written in the same operation.
   */
  private async deleteMetaForRoot(metaGraph: string, rootEntity: string): Promise<void> {
    const result = await this.store.query(
      `SELECT DISTINCT ?op WHERE { GRAPH <${metaGraph}> { ?op ${ENTITY_PRED_ALT} <${rootEntity}> } }`,
    );
    if (result.type !== 'bindings') return;
    for (const row of result.bindings) {
      const op = row['op'];
      if (!op) continue;

      await this.store.delete([
        { subject: op, predicate: DKG_ROOT_ENTITY_LEGACY, object: rootEntity, graph: metaGraph },
        { subject: op, predicate: DKG_ENTITY, object: rootEntity, graph: metaGraph },
      ]);

      const remaining = await this.store.query(
        `SELECT (COUNT(DISTINCT ?r) AS ?c) WHERE { GRAPH <${metaGraph}> { <${op}> ${ENTITY_PRED_ALT} ?r } }`,
      );
      const rawCount = remaining.type === 'bindings' && remaining.bindings[0]?.['c'];
      const countVal = parseCountLiteral(rawCount);
      if (countVal === 0) {
        await deleteByPatternWithoutCount(this.store, { graph: metaGraph, subject: op });
      }
    }
  }
}

/** @deprecated Use SharedMemoryHandler */
export const WorkspaceHandler = SharedMemoryHandler;

function parseCountLiteral(val: string | false | undefined): number {
  if (!val) return NaN;
  const stripped = val.replace(/^"/, '').replace(/"(\^\^<[^>]+>)?$/, '');
  const n = Number(stripped);
  return Number.isFinite(n) ? n : NaN;
}

function stripRdfLiteral(value: string): string {
  return value
    .replace(/^"/, '')
    .replace(/"(@[a-zA-Z-]+|\^\^<[^>]+>)?$/, '');
}
