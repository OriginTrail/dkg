import { Rfc64SwmAuthorInventoryProducerErrorV1 } from '../../rfc64/swm-author-inventory-producer-v1.js';
import { Rfc64ControlEnvelopeSigningErrorV1 } from '../../rfc64/control-envelope-signer-v1.js';
import { isTransientInventorySignerFailure } from './share-inventory-signing-capability.js';
import { createPromoteRetryableFailure, createPromotePostCommitFailure } from '@origintrail-official/dkg-publisher';
import { SWM_INVENTORY_HANDOFF_PENDING_CODE } from '@origintrail-official/dkg-core';
import { isInventoryPersistenceFailure } from '../../rfc64/inventory-persistence-failure.js';
import { SwmCatalogAuthorityNotReady, SwmInventoryWriteFailure } from '../swm-inventory-write.js';

/** Cause code of a committed share whose inventory handoff has not completed yet. */
export { SWM_INVENTORY_HANDOFF_PENDING_CODE };

/** Closed set, so the daemon can name the waiting step without quoting a raw dependency error. */
type InventoryHandoffPendingReason =
  | 'inactive-lane' | 'authority-transition' | 'projection-admission' | 'confirmed-ownership';
const INVENTORY_HANDOFF_PENDING_REASONS: ReadonlySet<string> = new Set<InventoryHandoffPendingReason>(
  ['inactive-lane', 'authority-transition', 'projection-admission', 'confirmed-ownership']);

/** The queue replays the same committed operation; the typed cause says which step it waits on. */
export function inventoryHandoffPendingFailure(reason: InventoryHandoffPendingReason, message: string): Error {
  return createPromoteRetryableFailure(Object.assign(new Error(message), { code: SWM_INVENTORY_HANDOFF_PENDING_CODE, reason }));
}

/** Replay policy consumes persistence provenance; integrity and producer refusals pass through. */
export async function throwInventoryRecoveryFailure(error: unknown): Promise<never> {
  const cause = error instanceof SwmInventoryWriteFailure ? error.cause : error;
  if (cause instanceof SwmCatalogAuthorityNotReady) throw createPromoteRetryableFailure(cause);
  if (cause instanceof Rfc64SwmAuthorInventoryProducerErrorV1
    && cause.code === 'swm-inventory-producer-signer'
    && cause.cause instanceof Rfc64ControlEnvelopeSigningErrorV1
    && cause.cause.phase === 'callback' && isTransientInventorySignerFailure(cause.cause.cause)) {
    throw createPromoteRetryableFailure(cause);
  }
  if (isInventoryPersistenceFailure(cause)) throw createPromotePostCommitFailure(cause);
  throw cause;
}

type RetryableHandoffFailure = ReturnType<typeof createPromoteRetryableFailure>;

/** Explicit normalization result; private fields do not change queue diagnostics. */
export class InventoryHandoffFailure extends Error implements Pick<RetryableHandoffFailure, 'code'> {
  readonly code = 'PROMOTE_RETRYABLE_FAILURE' as const;
  readonly #step: 'inventory' | 'confirmed-ownership';
  readonly #committed?: CommittedSharePendingCatalogHandoff;

  constructor(failure: RetryableHandoffFailure, step: 'inventory' | 'confirmed-ownership', committed?: CommittedSharePendingCatalogHandoff) {
    super(failure.message, { cause: failure.cause });
    this.name = failure.name;
    this.stack = failure.stack;
    this.#step = step;
    this.#committed = committed;
  }

  get step(): 'inventory' | 'confirmed-ownership' { return this.#step; }
  get committedShare(): CommittedSharePendingCatalogHandoff | undefined { return this.#committed; }
}

/** Confirmed ownership never permits a pending-success answer, even for a readiness failure. */
export async function throwConfirmedOwnershipFailure(error: unknown): Promise<never> {
  try { return await throwInventoryRecoveryFailure(error); } catch (failure) {
    throw retryableFailure(failure) ? new InventoryHandoffFailure(failure, 'confirmed-ownership') : failure;
  }
}

/** The queue's retryable marker, read by its code as the publisher's own guard does. */
function retryableFailure(error: unknown): error is RetryableHandoffFailure {
  return error instanceof Error && 'code' in error && error.code === 'PROMOTE_RETRYABLE_FAILURE';
}

/** The typed waiting step of a retryable handoff failure; anything else has none. */
export function inventoryHandoffPendingReason(error: unknown): InventoryHandoffPendingReason | undefined {
  if (!retryableFailure(error)) return undefined;
  const cause: unknown = error.cause;
  if (!(cause instanceof Error) || Reflect.get(cause, 'code') !== SWM_INVENTORY_HANDOFF_PENDING_CODE) return undefined;
  const reason: unknown = Reflect.get(cause, 'reason');
  return typeof reason === 'string' && INVENTORY_HANDOFF_PENDING_REASONS.has(reason)
    ? reason as InventoryHandoffPendingReason : undefined;
}

/**
 * Closed reasons a committed share may be answered as shared while its durable
 * job still owes the catalog handoff: the authoring lane or authority changed
 * after admission. Confirmed VM ownership (any failure of that step) and signer
 * failures are not among them.
 */
export type CommittedShareCatalogHandoffReason =
  | 'inactive-lane' | 'authority-transition' | 'projection-admission' | 'authority-not-ready';

export interface CommittedSharePendingCatalogHandoff {
  readonly reason: CommittedShareCatalogHandoffReason;
  readonly result: Readonly<{ promotedCount: number; sealed: true; publishReady: true; shareOperationId: string }>;
}

export function committedSharePendingReason(error: unknown): CommittedShareCatalogHandoffReason | undefined {
  if (error instanceof InventoryHandoffFailure && error.step === 'confirmed-ownership') return undefined;
  const reason = inventoryHandoffPendingReason(error);
  if (reason === 'inactive-lane' || reason === 'authority-transition' || reason === 'projection-admission') return reason;
  return reason === undefined && retryableFailure(error) && error.cause instanceof SwmCatalogAuthorityNotReady
    ? 'authority-not-ready' : undefined;
}

/** Normalize once to an explicit failure carrying the step and committed result. */
export function attachCommittedShare<E>(error: E, result: CommittedSharePendingCatalogHandoff['result']): E | InventoryHandoffFailure {
  const reason = committedSharePendingReason(error);
  if (reason === undefined || !retryableFailure(error)) return error;
  if (error instanceof InventoryHandoffFailure && error.committedShare) return error;
  return new InventoryHandoffFailure(error, 'inventory', Object.freeze({ reason, result: Object.freeze({ ...result }) }));
}

/** Only normalized inventory failures can carry a pending-success result. */
export function committedSharePendingCatalogHandoff(error: unknown): CommittedSharePendingCatalogHandoff | undefined {
  return error instanceof InventoryHandoffFailure && error.step === 'inventory'
    && error.committedShare?.reason === committedSharePendingReason(error) ? error.committedShare : undefined;
}
