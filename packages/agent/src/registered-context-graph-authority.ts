// SPDX-License-Identifier: Apache-2.0

import type { ApprovedPrivateReplicaAuthority } from './approved-private-replica.js';

/**
 * What could not answer when Context Graph authority is unavailable, for
 * server-side diagnostics only (#2834): `store` is the local triple store or
 * the metadata in it, `chain` is chain RPC or the finalized chain index,
 * `local-state` is in-process registration or bootstrap state, and `unknown`
 * is a failure whose error says neither.
 */
export type ContextGraphReadAuthorityDependency = 'store' | 'chain' | 'local-state' | 'unknown';

/**
 * Which check of the recipient-authority stability loop refused a share or a
 * publish (GH#3067), for server-side diagnostics only: a closed set, so a log
 * can carry it without any free text.
 */
export type ContextGraphAuthorityFailureSite =
  | 'transport-unavailable'
  | 'transport-changed'
  | 'revision-moved'
  | 'recipient-set-changed';

/**
 * Why a name that is absent on chain has no accepted unregistered authority,
 * for server-side diagnostics only: a closed set, so a log can carry it where
 * the free-text `detail` may not go. The `replica-` codes belong to an approved
 * member's local proof: it ran out of its time limit, failed, found no current
 * proof, was discarded on every run because the graph's metadata moved, or was
 * followed by a binding change or a registration its own metadata claims.
 */
export type ContextGraphFinalizedAbsenceDetailCode =
  | 'no-accepted-authority'
  | 'replica-proof-timeout'
  | 'replica-proof-error'
  | 'replica-proof-absent'
  | 'replica-metadata-moved'
  | 'replica-binding-changed'
  | 'replica-registered-metadata';

export type LiveOnChainAccessPolicyUnavailableReason =
  | 'chain-access-policy-timeout'
  | 'chain-access-policy-unknown';

export type LiveOnChainAccessPolicyUnavailable = {
  kind: 'unavailable';
  reason: LiveOnChainAccessPolicyUnavailableReason;
  detail?: string;
  /** Set where the failed read's own error says which dependency could not answer. */
  dependency?: ContextGraphReadAuthorityDependency;
};

export type RegisteredContextGraphAuthorityUnavailableReason =
  | LiveOnChainAccessPolicyUnavailableReason
  | 'finalized-name-absence-unaccepted'
  | 'chain-name-binding-unavailable'
  // The shared RFC-64 authority circuit is cooling down. This is a deferral,
  // not a failed chain read: the pool was not contacted, and a caller may
  // retry on the circuit's own cadence.
  | 'authority-circuit-open'
  | 'local-chain-binding-unavailable'
  | 'local-existence-unavailable'
  | 'chain-access-policy-unavailable'
  | 'chain-participant-authority-unsupported'
  | 'chain-participant-authority-unavailable'
  | 'chain-participant-authority-invalid';

type RegisteredContextGraphAuthorityNonPolicyUnavailableReason = Exclude<
  RegisteredContextGraphAuthorityUnavailableReason,
  LiveOnChainAccessPolicyUnavailableReason
>;

export type RegisteredContextGraphAuthorityUnavailable =
  | (LiveOnChainAccessPolicyUnavailable & { onChainId: bigint })
  | {
      kind: 'unavailable';
      reason: RegisteredContextGraphAuthorityNonPolicyUnavailableReason;
      onChainId?: bigint;
      detail?: string;
      /** Set where the failed read's own error says which dependency could not answer. */
      dependency?: ContextGraphReadAuthorityDependency;
      /** Set by the producers of `finalized-name-absence-unaccepted` that classify their `detail`. */
      detailCode?: ContextGraphFinalizedAbsenceDetailCode;
      confirmedRegistrationAbsence?: true;
    };

/** Explicit non-applicability proof, separate from legacy read fallbacks. */
export type ContextGraphUnregisteredEvidence =
  | 'local-create'
  | 'accepted-rfc64-finalized-absence'
  | 'approved-private-replica-finalized-absence';

/** Stable public contract for registered Context Graph authority state. */
export type RegisteredAuthorityBlock = NonNullable<
  import('@origintrail-official/dkg-chain').ContextGraphLiveAuthority['authorityBlock']
>;

export type RegisteredContextGraphAuthority =
  | {
      kind: 'unregistered';
      /** Missing on compatibility fallbacks: those do not exempt VM catch-up. */
      unregisteredEvidence?: ContextGraphUnregisteredEvidence;
      /** Current participant-only authority for an approved private replica. */
      approvedPrivateReplicaAuthority?: ApprovedPrivateReplicaAuthority;
    }
  | { kind: 'public'; onChainId: bigint; authorityBlock?: RegisteredAuthorityBlock }
  | { kind: 'private'; onChainId: bigint; participantAgents: string[]; authorityBlock?: RegisteredAuthorityBlock }
  | RegisteredContextGraphAuthorityUnavailable;

/**
 * Which chain view proves a registered Context Graph's current authority.
 *
 * `live-current` performs point reads against current chain state and is the
 * default for mutation, encryption rosters, subscription admission, and legacy
 * consumers. The two finalized modes consume the complete deployment-scoped
 * finalized authority snapshot instead, so a slow live RPC cannot stall a
 * read-only decision, and differ only in the lane: `finalized-index` (scoped
 * query authorization) reads through the shared authority circuit's
 * foreground lane, while `finalized-index-or-live` (read-only host/sync/share
 * gates and the encryption policy bit) bypasses the circuit, so the retained
 * projection answers even while the pool is exhausted.
 *
 * Finalized evidence fails closed: a malformed, inactive, or name-mismatched
 * snapshot never falls back. No evidence falls back to the bounded
 * current-state read: no finalized capability, a lane fault, deadline, or open
 * circuit, an absent snapshot, and a private roster the reader could not serve
 * fresh or that the caller must read live (`requireLiveRosterForPrivate`). A
 * public snapshot answers at any provenance.
 */
export type ContextGraphAuthorityReadMode =
  | 'live-current'
  | 'finalized-index'
  | 'finalized-index-or-live';
