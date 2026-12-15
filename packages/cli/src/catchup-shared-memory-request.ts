// SPDX-License-Identifier: Apache-2.0
import { normalizeSyncAdmissionSource, type CatchupSharedMemoryContext } from '@origintrail-official/dkg-agent';

/** The worker and host use one named shared-memory RPC contract. */
export interface CatchupSharedMemoryRequest extends CatchupSharedMemoryContext {
  peerId: string;
  contextGraphId: string;
  selectedScheduling?: boolean;
}

/** Validate the structured-clone boundary before invoking any agent operation. */
export function readCatchupSharedMemoryRequest(value: unknown): CatchupSharedMemoryRequest {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new TypeError('Invalid shared-memory request: expected an object');
  }
  const request = value as Record<string, unknown>;
  if (typeof request.peerId !== 'string' || !request.peerId.trim()
    || typeof request.contextGraphId !== 'string' || !request.contextGraphId.trim()) {
    throw new TypeError('Invalid shared-memory request: peerId and contextGraphId must be nonempty strings');
  }
  if (request.priority !== undefined && (typeof request.priority !== 'number' || !Number.isFinite(request.priority))) {
    throw new TypeError('Invalid shared-memory request: priority must be finite');
  }
  return {
    peerId: request.peerId,
    contextGraphId: request.contextGraphId,
    ...(request.priority === undefined ? {} : { priority: request.priority as number }),
    source: normalizeSyncAdmissionSource(typeof request.source === 'string' ? request.source : undefined),
    selectedScheduling: request.selectedScheduling === true,
    ...(request.reservedSlotOnly === true ? { reservedSlotOnly: true } : {}),
  };
}
