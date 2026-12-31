import type { ShareCompletionEvidence } from './share-completion-evidence.js';
import type { PublishOptions } from './publisher.js';
import type { ShareStatementSigner } from './share-author-statement.js';
import { validatePromoteRecoveryBinding, type PromoteRecoveryBinding } from './promote-recovery-binding.js';
import type { WorkspaceAgentRecipientResolver, WorkspaceSenderKeyEncryptor } from './workspace-agent-recipients.js';
import type { ConfirmWorkspaceGossipBeforeCommit, EncodedWorkspaceGossipPayload } from './workspace-gossip-payload.js';

/** Ephemeral worker authority; never serialized in a recovery binding or accepted from HTTP. */
export interface PromoteExecutionAuthority {
  assertCurrent(): Promise<void>;
  run<T>(mutation: () => Promise<T>): Promise<T>;
}

/** Publisher-owned contract for assertion promotion after agent prerequisites resolve. */
export type PublisherAssertionPromoteOptions = {
  recoveryBinding?: PromoteRecoveryBinding;
  executionAuthority?: PromoteExecutionAuthority;
  entities?: readonly string[] | 'all';
  subGraphName?: string;
  publisherPeerId?: string;
  senderAgentAddress?: string;
  /** Explicit expected seal author, checked inside the lifecycle lock before sharing. */
  authorAgentAddress?: string;
  /** Do not encrypt or emit a network-ready payload for a local capture. */
  localOnly?: boolean;
  /** Immutable access envelope persisted with the graph-scoped share. */
  accessPolicy?: PublishOptions['accessPolicy'];
  /**
   * False when nobody named `accessPolicy` for this share and it is the policy of the context graph. It then says how
   * the draft travels, and who may read the private part is worked out separately.
   */
  accessPolicyNamed?: boolean;
  allowedPeers?: readonly string[];
  trustedNonManifestCatalogTriples?: PublishOptions['trustedNonManifestCatalogTriples'];
  onChainContextGraphId?: string | bigint;
  /**
   * Strict curator-ack gate (OT-RFC-49 curator-leader), the same contract as
   * `ShareOptions.confirmBeforeCommit`: called with the gossip payload once it is
   * built and BEFORE the WM→SWM mutation. `applied: false` aborts the promote
   * (CuratorUnconfirmedError / CuratorRejectedError) leaving WM intact.
   */
  confirmBeforeCommit?: ConfirmWorkspaceGossipBeforeCommit;
  /** Promote-scoped authority resolver; defaults to the configured workspace resolver. */
  resolveWorkspaceRecipients?: WorkspaceAgentRecipientResolver;
  /** Promote-scoped Sender Key encryptor; defaults to the configured one. */
  encryptWorkspacePayload?: WorkspaceSenderKeyEncryptor;
  /** Signs what the asset's author states about the share. Without it, or without an answer, the share goes out without a statement. */
  signShareStatement?: ShareStatementSigner;
};

export type AssertionPromoteResult = {
  promotedCount: number;
  gossipPayload?: EncodedWorkspaceGossipPayload;
  /** @deprecated Use gossipPayload.message. */
  gossipMessage?: Uint8Array;
  promotedAllRoots: boolean;
  shareOperationId?: string;
  shareEvidence?: ShareCompletionEvidence;
  /** Trusted node-owned handoff receipt; never accepted from a share request. */
  swmObservationOwner?: 'durable';
};

/** Snapshot caller-owned collections before waiting on the lifecycle lock. */
export function snapshotPublisherPromoteOptions(opts?: PublisherAssertionPromoteOptions): PublisherAssertionPromoteOptions | undefined {
  return opts ? { ...opts,
    ...(opts.recoveryBinding ? { recoveryBinding: validatePromoteRecoveryBinding(opts.recoveryBinding) } : {}),
    ...(Array.isArray(opts.entities) ? { entities: [...opts.entities] } : {}),
    ...(opts.allowedPeers ? { allowedPeers: [...opts.allowedPeers] } : {}),
    ...(opts.trustedNonManifestCatalogTriples ? { trustedNonManifestCatalogTriples: new Set(opts.trustedNonManifestCatalogTriples) } : {}),
  } : undefined;
}
