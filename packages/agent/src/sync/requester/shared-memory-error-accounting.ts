// SPDX-License-Identifier: Apache-2.0

import {
  didSyncPeerRespond,
  isSyncBackoffWorthyError,
  isSyncTransportFailure,
} from '../error-tags.js';
import { SharesLeftOutError } from './shares-left-out.js';
import {
  recordSharedMemoryPhaseFailure,
  type SharedMemorySyncResult,
} from '../shared-memory-diagnostics.js';

/**
 * Count one Context Graph's failed shared-memory round. The incremental pull
 * and the private recovery count the same way: a refusal is an answer about
 * that graph and never pauses the peer, a peer that could not be reached is
 * `failedPeers`, and every other error is a failed phase. Whether the peer is
 * paused follows from the error alone.
 *
 * Returns whether the error is a reason to pause the peer.
 */
export function recordSharedMemorySyncError(
  result: SharedMemorySyncResult,
  error: unknown,
  /** The peer already answered a request of this round. */
  peerResponded = false,
): boolean {
  if (error instanceof SharesLeftOutError) {
    // The store here did not take some shares, so the peer is not paused. The rest of the round counts as stored.
    const { insertedDataQuads, insertedMetaQuads, droppedDataTriples, alreadyHeldGraphs = 0 } = error.recovered;
    result.insertedDataTriples += insertedDataQuads;
    result.insertedMetaTriples += insertedMetaQuads;
    result.insertedTriples += insertedDataQuads + insertedMetaQuads;
    result.droppedDataTriples += droppedDataTriples;
    result.alreadyHeldAssets = (result.alreadyHeldAssets ?? 0) + alreadyHeldGraphs;
    recordSharedMemoryPhaseFailure(result, 'materialization');
    return false;
  }
  const backoffWorthy = isSyncBackoffWorthyError(error);
  if (backoffWorthy) {
    result.backoffWorthyFailures = (result.backoffWorthyFailures ?? 0) + 1;
  }
  if ((error as { syncDenied?: boolean } | null | undefined)?.syncDenied) {
    result.deniedPhases += 1;
  } else if (peerResponded || didSyncPeerRespond(error) || !isSyncTransportFailure(error)) {
    recordSharedMemoryPhaseFailure(
      result,
      isSyncTransportFailure(error) ? 'transport' : 'materialization',
    );
  } else {
    result.failedPeers = 1;
  }
  return backoffWorthy;
}
