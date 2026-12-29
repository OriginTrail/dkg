// SPDX-License-Identifier: Apache-2.0
import type { OperationContext, SwmSenderKeyMessageMsg } from '@origintrail-official/dkg-core';

/**
 * The receiver owns decryption, application and receive-state persistence in one scope.
 * For a message it applied before, it may answer with that share as applied, without calling `apply`.
 */
export type WorkspaceSenderKeyReceiver = (
  message: SwmSenderKeyMessageMsg, contextGraphId: string, ctx: OperationContext,
  apply: (plaintext: Uint8Array) => Promise<SharedMemoryApplyOutcome>,
) => Promise<SharedMemoryApplyOutcome>;
/** Compatibility boundary for existing byte-only integrations. */
export type WorkspaceSenderKeyDecryptor = (
  message: SwmSenderKeyMessageMsg, contextGraphId: string, ctx: OperationContext,
) => Promise<Uint8Array>;

/**
 * Outcome of one `SharedMemoryHandler.handle()` invocation. Added
 * in rc.9 PR-C (codex R3) so the new substrate fan-out receiver
 * (`PROTOCOL_SWM_UPDATE`) can distinguish "share applied
 * locally" from "receiver dropped the share for a stated reason"
 * — without it, the substrate ACKs every delivery as successful
 * even when the receiver silently `return;`-rejected (sender key
 * package hasn't arrived yet, peer not in allowlist, etc.) and
 * the sender's `sendReliable` records a `delivered` count that
 * misrepresents end-to-end success.
 *
 * The `retryable` flag tells the substrate caller whether the
 * rejection is something a future delivery attempt could
 * resolve:
 *
 *   - `retryable: false` — permanent rejection. Bad signature,
 *     peer not in allowlist, CAS conditions don't hold, payload
 *     malformed. A retry with the SAME payload won't apply
 *     either; the sender should NOT queue the share for retry
 *     (drop it). The pre-PR-C gossip behaviour was identical:
 *     drop silently, rely on sync-on-reconnect as the safety
 *     net.
 *   - `retryable: true` — transient rejection. Most commonly
 *     this is an UNEXPECTED throw caught by the outer try/catch
 *     in `handle()` (sender key state for the current epoch
 *     hasn't arrived yet, decryptor temporarily unavailable,
 *     triple-store hiccup). A retry once the local state has
 *     converged would likely succeed; the substrate caller
 *     SHOULD keep the share queued so it gets re-attempted.
 *
 * Gossip callers consume the `applied: true` variant — rc.9 PR-D
 * (SWM ack-quorum overlay) reads `cgId`, `shareOperationId` and
 * `publisherPeerId` to address the `PROTOCOL_SWM_SHARE_ACK`
 * message back to the original publisher. Substrate callers
 * consume `applied + retryable` to decide whether to ACK / throw /
 * return the rejection sentinel. The substrate path DOES NOT
 * emit a PROTOCOL_SWM_SHARE_ACK — the substrate response is
 * itself the ack signal at the substrate layer; the metadata
 * fields are populated regardless so a future receiver
 * (e.g. a sync-emitted apply) could choose its own ack policy.
 *
 * The metadata fields are optional because two early-return paths
 * (missing contextGraphId / pre-decode of the publish request)
 * applied successfully in a prior shape can't surface them
 * reliably; if a caller can't extract them from the outcome it
 * MUST fall back to NOT emitting an ack (silent best-effort, same
 * as pre-PR-D gossip behaviour).
 */
export type SharedMemoryApplyOutcome =
  | {
      applied: true;
      assetUal?: string;
      /** Context graph the share applied into. Set on the apply path. */
      cgId?: string;
      /**
       * Publisher-minted unique ID for the original share. Same
       * value the sender keyed its `SwmAckQuorum` record on.
       * Optional only because legacy callers shouldn't be forced
       * to consume it; the apply path always sets it when known.
       */
      shareOperationId?: string;
      /**
       * libp2p peerId of the publisher (`request.publisherPeerId`,
       * which the apply path enforces equals `fromPeerId`).
       * Caller addresses the PROTOCOL_SWM_SHARE_ACK to this peer.
       */
      publisherPeerId?: string;
      /** Named sub-graph the share applied into; undefined for the context graph's root. */
      subGraphName?: string;
      /**
       * Number of N-Quads that were inserted into the SWM graph
       * by this apply (i.e., `quads.length` after decode + decrypt).
       *
       * Distinct from "envelope was applied" (the boolean
       * `applied` flag): one envelope can carry many quads, so
       * callers aggregating per-triple counts (e.g. the LU-6
       * host-catchup endpoint that reports `totalInsertedTriples`)
       * MUST consume this field rather than counting `applied`
       * booleans. Codex PR #610 R2 caught the undercount when
       * `hostCatchup.appliedTotal` was being summed from envelope
       * counts. Optional only because the false variant cannot
       * carry it; the true variant always sets it from the same
       * `quads.length` used in the success-path log line.
       */
      insertedTriples?: number;
    }
  | {
      applied: false;
      reason: string;
      retryable: boolean;
      /** The scope is held for a moment by the change to its catalog, which ends by itself. */
      fenced?: true;
      assetUal?: string;
      cgId?: string;
      shareOperationId?: string;
      publisherPeerId?: string;
    };

/**
 * A receiver that answers for a message it applied before does not call `apply`,
 * which checks the peer that delivers it. The same checks, for that answer: only
 * the share's publisher, still allowed in the graph, is told that it is done.
 */
export function refuseRepeatFromOtherPeer(
  outcome: SharedMemoryApplyOutcome,
  delivery: { readonly fromPeerId: string; readonly trustedReplay: boolean; readonly allowedPeers: readonly string[] | null },
  onRefused: (reason: string) => void,
): SharedMemoryApplyOutcome {
  if (!outcome.applied || delivery.trustedReplay || outcome.publisherPeerId === undefined) return outcome;
  const { fromPeerId, allowedPeers } = delivery;
  const reason = outcome.publisherPeerId !== fromPeerId
    ? `payload publisherPeerId "${outcome.publisherPeerId}" does not match sender "${fromPeerId}"`
    : allowedPeers !== null && !allowedPeers.includes(fromPeerId)
      ? `peer "${fromPeerId}" not in allowlist for context graph "${outcome.cgId}"`
      : undefined;
  if (reason === undefined) return outcome;
  onRefused(reason);
  return { applied: false, reason, retryable: false };
}
