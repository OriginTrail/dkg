import {
  decodeStorageACK,
  isStorageACKDecline,
  isTransientStorageACKDeclineCode,
  STORAGE_ACK_DECLINE_CODES,
  boundedDeclineCodeLabel,
  isProtocolUnsupportedError,
  isSubscriptionSource,
  withSpan,
  getMetrics,
  type StorageACKMsg,
} from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import type { ACKCollectorDeps, CollectedACK } from './ack-collector.js';
import type { ACKBackoffReason, ACKRoundDiagnostics } from './ack-diagnostics.js';
import type { PeerStatusLedger } from './ack-peer-status-ledger.js';

const MAX_RETRIES = 3;
// #887: transient declines (the core's SWM replica is still catching up
// via gossip — NO_DATA_IN_SWM / MERKLE_MISMATCH_IN_SWM /
// MISSING_CIPHERTEXT_CHUNKS) get their own, larger retry budget than
// transport errors. For a freshly-created CG the publisher's ACK round
// routinely races the very first SWM gossip push to the newly-assigned
// core peers, and propagation can take well over the ~3s the old shared
// 3-attempt / 1s+2s budget allowed — so a core that would have ACKed a
// few seconds later was permanently dropped and the publish failed with
// `storage_ack_insufficient`. The capped-exponential schedule below
// spans ~31s across 6 retries, comfortably under `ACK_TIMEOUT_MS`, and
// keeps quorum reachable once the data lands. Transport errors keep the
// unchanged `MAX_RETRIES` budget (a peer that never answers shouldn't
// hold the round open for 30s).
const MAX_TRANSIENT_DECLINE_RETRIES = 6;
const TRANSIENT_DECLINE_BACKOFF_CAP_MS = 8_000;
function transientDeclineBackoffMs(retry: number): number {
  return Math.min(1000 * 2 ** Math.max(0, retry - 1), TRANSIENT_DECLINE_BACKOFF_CAP_MS);
}
function transientDeclineRetryReason(code: string): string {
  switch (code) {
    case STORAGE_ACK_DECLINE_CODES.NO_DATA_IN_SWM:
      return 'responder is still missing the SWM data';
    case STORAGE_ACK_DECLINE_CODES.MERKLE_MISMATCH_IN_SWM:
      return 'responder SWM root does not match yet';
    case STORAGE_ACK_DECLINE_CODES.MISSING_CIPHERTEXT_CHUNKS:
      return 'responder is still missing ciphertext chunks';
    case STORAGE_ACK_DECLINE_CODES.CORE_TEMPORARILY_UNAVAILABLE:
      return 'responder store is saturated or temporarily unavailable';
    case STORAGE_ACK_DECLINE_CODES.CORE_VM_PROMOTION_UNAVAILABLE:
      return 'responder cannot yet commit to promoting the data to its verifiable memory';
    default:
      return 'the decline is retryable';
  }
}
const MAX_DECLINE_CODE_CHARS = 64;
const MAX_DECLINE_MESSAGE_CHARS = 240;
const MAX_DECLINE_LOG_MESSAGE_CHARS = 160;

function sanitizeDeclineField(value: string, maxChars: number): string {
  // eslint-disable-next-line no-control-regex -- removes control characters from peer-supplied decline text.
  const compacted = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (compacted.length <= maxChars) return compacted;
  return `${compacted.slice(0, Math.max(0, maxChars - 3))}...`;
}

function declineLogMessage(message: string): string {
  return sanitizeDeclineField(message, MAX_DECLINE_LOG_MESSAGE_CHARS);
}

/**
 * What one ACK round lends each of its per-peer requests: the intent it sends,
 * the digest ACK signatures must cover, its lifetime and its bookkeeping.
 */
export interface ACKPeerRequestRound {
  readonly deps: Pick<ACKCollectorDeps, 'sendP2P' | 'verifyIdentity' | 'verifyIdentityDetailed'>;
  readonly ackProtocolId: string;
  readonly intentBytes: Uint8Array;
  readonly ackDigest: Uint8Array;
  readonly merkleRoot: Uint8Array;
  readonly signal: AbortSignal;
  readonly diagnostics: ACKRoundDiagnostics;
  readonly peerStatuses: PeerStatusLedger;
  /** True once the round settled, timed out or holds its quorum. */
  readonly roundIsOver: () => boolean;
  readonly sleep: (ms: number, reason: ACKBackoffReason) => Promise<void>;
  readonly log: (msg: string) => void;
}

/**
 * Ask one candidate for its StorageACK, retrying transport errors and
 * transient declines on their own budgets, and return the ACK only once its
 * signature, Merkle root and signer identity check out. Every terminal
 * outcome is recorded in the round's peer status ledger.
 */
export async function requestACKFromPeer(round: ACKPeerRequestRound, peerId: string): Promise<CollectedACK | null> {
  const {
    deps, ackProtocolId, intentBytes, ackDigest, merkleRoot,
    diagnostics, peerStatuses, roundIsOver, sleep, log,
  } = round;
  // #887: transient SWM declines and transport errors now have
  // independent retry budgets. A core whose SWM is still catching up
  // (transient decline) is given the larger `MAX_TRANSIENT_DECLINE_
  // RETRIES` budget below; a core that simply won't answer keeps the
  // unchanged transport `MAX_RETRIES` budget. Mixing them in one
  // counter (the pre-#887 behaviour) let a couple of transport blips
  // burn the whole budget a slow-gossip core needed to ACK.
  let transportAttempts = 0;
  let declineRetries = 0;
  for (;;) {
    if (roundIsOver()) return null;
    try {
      // publisher.ack_peer_request — one per-peer sendP2P attempt.
      // Transport throw → withSpan auto-records ERROR; the catch below
      // tags ackPeerTotal{result:'transport_error'}. A decline response
      // is an expected negative (status stays OK, dkg.decline_code set).
      const ack: StorageACKMsg | null = await withSpan(
        'publisher.ack_peer_request',
        async (span) => {
          const response = await diagnostics.measureAttempt(() => deps.sendP2P(peerId, ackProtocolId, intentBytes, { signal: round.signal }));
          round.signal.throwIfAborted();
          if (roundIsOver()) return null;
          // A ZERO-LENGTH reply is not a StorageACK — it is what the
          // requester reads when the responder aborts the stream
          // mid-handler (protocol-router stream.abort → clean EOF →
          // readAll returns empty bytes). decodeStorageACK would turn it
          // into a default message with empty signature fields, which
          // recoverACKSigner then rejects as INVALID_SIGNATURE — a
          // cryptographic verdict on what is really a transport/store
          // hiccup, permanently deselecting a healthy peer mid-round.
          // 2026-07-07 mainnet incident: cores under store load returned
          // CORE_TEMPORARILY_UNAVAILABLE declines whose stream had already
          // been abandoned by the publisher's send timeout, so every such
          // round surfaced as "Invalid ACK signature". Treat an empty
          // reply as a recoverable transport error: it rides the transport
          // retry budget and, if it persists, terminates as TRANSPORT_ERROR
          // (the peer's 6-step transient ladder / a re-dial can still land
          // a real ACK) rather than a terminal signature rejection.
          if (response.length === 0) {
            throw new Error('empty ACK reply (stream aborted remotely — responder decline/abort or connection churn)');
          }
          const decoded: StorageACKMsg = decodeStorageACK(response);
          if (isStorageACKDecline(decoded)) {
            const declineCode = sanitizeDeclineField(
              decoded.declineCode ?? 'UNKNOWN',
              MAX_DECLINE_CODE_CHARS,
            ) || 'UNKNOWN';
            span.setAttribute('dkg.decline_code', declineCode);
            getMetrics().ackPeerTotal.add(1, {
              result: 'decline',
              // `declineCode` is peer-supplied and untrusted — bound it to the
              // known enum so a peer can't explode metric cardinality with
              // unique codes. Full code stays on the span + status ledger.
              decline_code: boundedDeclineCodeLabel(declineCode),
            });
          }
          // A non-decline response is NOT counted as a successful ACK here:
          // it is still unverified. The terminal ackPeerTotal{result:'ack'}
          // is recorded only after signature/merkle/identity validation
          // passes below; failed validation is counted {result:'rejected'}.
          return decoded;
        },
        {
          attributes: {
            'dkg.protocol_id': ackProtocolId,
            'dkg.peer': peerId.slice(0, 8),
          },
        },
      );
      if (!ack || roundIsOver()) return null;

      if (isStorageACKDecline(ack)) {
        const code = sanitizeDeclineField(
          ack.declineCode ?? 'UNKNOWN',
          MAX_DECLINE_CODE_CHARS,
        ) || 'UNKNOWN';
        const declineMessage = sanitizeDeclineField(
          ack.declineMessage ?? '',
          MAX_DECLINE_MESSAGE_CHARS,
        );
        // Record the latest decline reason so it surfaces in the
        // final `storage_ack_insufficient` error. Overwriting any
        // prior entry is intentional — operators care most about
        // why the peer ultimately could not ACK.
        peerStatuses.recordStorageDecline(peerId, code, declineMessage);

        // Transient declines (SWM replication catching up via
        // gossip) can resolve on a retry, so re-send with backoff
        // instead of permanently deselecting the peer. Codex review
        // on PR #559 flagged the "every decline is permanent" path
        // as a regression: a core that would have ACKed seconds
        // later was being removed from the quorum pool the moment
        // its SWM trailed the publish by even one gossip cycle.
        // #887 widened this further — the old budget shared with
        // transport retries gave only ~3s, which a fresh CG's first
        // gossip push to its assigned cores routinely overran.
        if (isTransientStorageACKDeclineCode(code) && declineRetries < MAX_TRANSIENT_DECLINE_RETRIES) {
          if (roundIsOver()) {
            log(
              `[ACKCollector] Quorum already settled — abandoning transient-decline ` +
              `retry for ${peerId.slice(-8)} (${code})`,
            );
            return null;
          }
          declineRetries += 1;
          const waitMs = transientDeclineBackoffMs(declineRetries);
          const retryReason = transientDeclineRetryReason(code);
          const logMessage = declineLogMessage(declineMessage);
          log(
            `[ACKCollector] Transient decline from ${peerId.slice(-8)}: ${code}` +
            (logMessage ? ` — ${logMessage}` : '') +
            `; retrying because ${retryReason} ` +
            `(retry ${declineRetries}/${MAX_TRANSIENT_DECLINE_RETRIES}, waiting ${waitMs}ms)`,
          );
          await sleep(waitMs, 'transient_decline');
          // #896 review: quorum may have settled DURING the backoff above
          // (collect() resolves the instant the last needed ACK lands on
          // another peer). Re-check before re-dialing so a decided round
          // never leaks one more `sendP2P` after the caller moved on.
          if (roundIsOver()) {
            log(
              `[ACKCollector] Quorum settled during backoff — abandoning ` +
              `transient-decline retry for ${peerId.slice(-8)} (${code})`,
            );
            return null;
          }
          continue;
        }

        const logMessage = declineLogMessage(declineMessage);
        log(
          `[ACKCollector] Decline from ${peerId.slice(-8)}: ${code}` +
          (logMessage ? ` — ${logMessage}` : ''),
        );
        return null;
      }

      const recoveredAddress = recoverACKSigner(ack, ackDigest);
      if (!recoveredAddress) {
        peerStatuses.recordACKValidation(peerId, 'INVALID_SIGNATURE');
        getMetrics().ackPeerTotal.add(1, { result: 'rejected' });
        log(`[ACKCollector] Invalid ACK signature from ${peerId.slice(-8)}`);
        return null;
      }

      if (!merkleRootsMatch(ack.merkleRoot, merkleRoot)) {
        peerStatuses.recordACKValidation(peerId, 'MERKLE_ROOT_MISMATCH');
        getMetrics().ackPeerTotal.add(1, { result: 'rejected' });
        log(`[ACKCollector] Merkle root mismatch from ${peerId.slice(-8)}`);
        return null;
      }

      const identityId = typeof ack.nodeIdentityId === 'number'
        ? BigInt(ack.nodeIdentityId)
        : BigInt(ack.nodeIdentityId.low) | (BigInt(ack.nodeIdentityId.high) << 32n);

      // Prefer the detailed verifier — surfaces the specific failing
      // gate in the rejection log so operators can tell apart "this
      // signer is genuinely not registered" (operator-side) from
      // "the node is registered but has not crossed minimumStake"
      // (operator-side, different action) from "we couldn't reach
      // the chain to check" (infra-side, retryable). Pre-PR every
      // failure surfaced as the same "not registered" string.
      if (deps.verifyIdentityDetailed) {
        const verdict = await withSpan(
          'publisher.ack_verify_identity',
          async (span) => {
            const v = await deps.verifyIdentityDetailed!(recoveredAddress, identityId, { signal: round.signal });
            // A rejected identity is an expected negative, not a span
            // error (status stays OK). withSpan only flips ERROR on throw.
            span.setAttribute('dkg.verify_result', v.valid ? 'valid' : (v.reason ?? 'unknown'));
            getMetrics().ackVerifyTotal.add(1, {
              result: v.valid ? 'valid' : (v.reason ?? 'key-not-registered'),
            });
            return v;
          },
          { attributes: { 'dkg.identity_id': String(identityId) } },
        );
        if (roundIsOver()) return null;
        if (!verdict.valid) {
          const reason = sanitizeDeclineField(verdict.reason ?? 'unknown', MAX_DECLINE_CODE_CHARS) || 'unknown';
          peerStatuses.recordACKValidation(peerId, `ACK_VERIFY:${reason}`);
          getMetrics().ackPeerTotal.add(1, { result: 'rejected' });
          log(
            `[ACKCollector] ACK from ${peerId.slice(-8)} rejected: ${reason}` +
            ` (signer=${recoveredAddress.slice(0, 10)}..., identity=${identityId})`,
          );
          return null;
        }
      } else if (deps.verifyIdentity) {
        const valid = await withSpan(
          'publisher.ack_verify_identity',
          async (span) => {
            const ok = await deps.verifyIdentity!(recoveredAddress, identityId, { signal: round.signal });
            // Legacy boolean verifier surfaces no structured reason; an
            // invalid result maps to the generic registration gate.
            span.setAttribute('dkg.verify_result', ok ? 'valid' : 'key-not-registered');
            getMetrics().ackVerifyTotal.add(1, {
              result: ok ? 'valid' : 'key-not-registered',
            });
            return ok;
          },
          { attributes: { 'dkg.identity_id': String(identityId) } },
        );
        if (roundIsOver()) return null;
        if (!valid) {
          peerStatuses.recordACKValidation(peerId, 'ACK_VERIFY:key-not-registered');
          getMetrics().ackPeerTotal.add(1, { result: 'rejected' });
          log(`[ACKCollector] Signer ${recoveredAddress.slice(0, 10)}... not registered for identity ${identityId} — rejecting ACK from ${peerId.slice(-8)}`);
          return null;
        }
      }

      // Clear any prior transient-decline record now that this peer
      // has produced a valid ACK on a later retry — otherwise the
      // stale decline would still appear in `storage_ack_insufficient`
      // if quorum fails for unrelated reasons.
      peerStatuses.clear(peerId);

      // PR5: capture the peer-reported ACK-provenance source if
      // present. Pre-PR5 cores never set the field; treat any
      // unknown / off-enum value as `undefined` (strict additive
      // wire — only documented enum members are honoured).
      const subscriptionSource = isSubscriptionSource(ack.subscriptionSource)
        ? ack.subscriptionSource
        : undefined;

      const sourceTag = subscriptionSource ? ` source=${subscriptionSource}` : '';
      log(`[ACKCollector] Valid ACK from ${peerId.slice(-8)} (identity=${identityId}, signer=${recoveredAddress.slice(0, 10)}...${sourceTag})`);

      // Terminal: a fully-validated ACK (signature + merkle + identity all
      // passed). Counted here, not at decode time, so the 'ack' result
      // reflects accepted ACKs only.
      getMetrics().ackPeerTotal.add(1, { result: 'ack' });

      return {
        peerId,
        signatureR: ack.coreNodeSignatureR,
        signatureVS: ack.coreNodeSignatureVS,
        nodeIdentityId: identityId,
        ...(subscriptionSource ? { subscriptionSource } : {}),
      };
    } catch (err) {
      if (roundIsOver()) return null;
      const msg = err instanceof Error ? err.message : String(err);
      if (isProtocolUnsupportedError(err)) {
        getMetrics().ackPeerTotal.add(1, { result: 'protocol_unsupported' });
        peerStatuses.recordProtocolUnsupported(
          peerId,
          sanitizeDeclineField(msg, MAX_DECLINE_MESSAGE_CHARS),
        );
        log(
          `[ACKCollector] Peer ${peerId.slice(-8)} does not negotiate ${ackProtocolId}; `
            + 'settling it without transport retries',
        );
        return null;
      }
      transportAttempts += 1;
      getMetrics().ackPeerTotal.add(1, { result: 'transport_error' });
      if (transportAttempts < MAX_RETRIES) {
        if (roundIsOver()) {
          log(
            `[ACKCollector] Quorum already settled — abandoning transport retry ` +
            `for ${peerId.slice(-8)}: ${msg}`,
          );
          return null;
        }
        log(`[ACKCollector] Retry ${transportAttempts}/${MAX_RETRIES} for ${peerId.slice(-8)}: ${msg}`);
        await sleep(transportAttempts * 1000, 'transport');
        // #896 review: re-check after the backoff too — quorum may have
        // settled while we waited, so don't re-dial a decided round.
        if (roundIsOver()) {
          log(
            `[ACKCollector] Quorum settled during backoff — abandoning ` +
            `transport retry for ${peerId.slice(-8)}: ${msg}`,
          );
          return null;
        }
        continue;
      }
      // Terminal transport failure on the final attempt. ALWAYS record
      // it — not only when this peer transient-declined earlier. The old
      // `declines.has(peerId)` gate (a remnant of the PR #559 "stale
      // decline shadows the real failure" overwrite) meant a peer that
      // never got a single byte back surfaced as a bare `no_response`
      // in `snapshotPeerOutcomes` + the final error, with the real
      // transport error string erased (testnet dead-air incident:
      // 7 cores dialled × 3 attempts, ALL `no_response`, 0 declines —
      // zero diagnostic signal for the operator). Recording the
      // sanitized, bounded message here makes the terminal cause ride
      // `QuorumUnmetError.peerOutcomes` (reason `TRANSPORT_ERROR`) and
      // the `Declines:` detail on the aggregated message.
      peerStatuses.recordTransportError(
        peerId,
        sanitizeDeclineField(msg, MAX_DECLINE_MESSAGE_CHARS),
      );
      log(`[ACKCollector] Failed to get ACK from ${peerId.slice(-8)} after ${MAX_RETRIES} attempts: ${msg}`);
      return null;
    }
  }
}

/**
 * Recover the signer address from an ACK signature. Returns the address
 * or null if the signature is malformed. On-chain verification in
 * KnowledgeAssetsV10 binds this address to the claimed nodeIdentityId.
 */
function recoverACKSigner(ack: StorageACKMsg, expectedDigest: Uint8Array): string | null {
  try {
    const r = ethers.hexlify(ack.coreNodeSignatureR);
    const vs = ethers.hexlify(ack.coreNodeSignatureVS);

    const prefixedHash = ethers.hashMessage(expectedDigest);
    const recovered = ethers.recoverAddress(prefixedHash, { r, yParityAndS: vs });

    return recovered || null;
  } catch {
    return null;
  }
}

function merkleRootsMatch(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}
