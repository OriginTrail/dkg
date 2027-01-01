import { DEFAULT_SEND_TIMEOUT_MS, MAX_NODE_TIMER_DELAY_MS } from '@origintrail-official/dkg-core';
import {
  ACK_HANDLER_DEADLINE_SAFETY_MARGIN_MS,
  DEFAULT_ACK_HANDLER_DEADLINE_MS,
} from './storage-ack-handler.js';

// Object spread keeps this marker across daemon startup. JSON configuration
// cannot supply it, so persisted input always goes through environment resolution.
const resolvedTiming = Symbol('resolvedStorageAckTiming');

export interface StorageAckTiming {
  handlerDeadlineMs: number;
  sendTimeoutMs: number;
  /** Maximum ACK collection rounds that this publisher may run at once. */
  maxConcurrentCollections: number;
}

export interface ResolvedStorageAckTiming extends StorageAckTiming {
  readonly [resolvedTiming]: true;
}

// JSON configuration has no marker. A daemon handoff must already have
// every field and is checked again without applying a second environment.
function hasResolvedTiming(timing: StorageAckTimingInput | ResolvedStorageAckTiming | null | undefined, label: string): timing is ResolvedStorageAckTiming {
  if (!timing || !(resolvedTiming in timing) || timing[resolvedTiming] !== true) return false;
  if (timing.handlerDeadlineMs === undefined || timing.sendTimeoutMs === undefined ||
      timing.maxConcurrentCollections === undefined) {
    throw new Error(`${label} requires all resolved timing values`);
  }
  return true;
}

export interface StorageAckTimingInput {
  handlerDeadlineMs?: number;
  sendTimeoutMs?: number;
  maxConcurrentCollections?: number;
}

export const STORAGE_ACK_SEND_TIMEOUT_DEFAULT_MS = DEFAULT_SEND_TIMEOUT_MS;
export const STORAGE_ACK_HANDLER_DEADLINE_DEFAULT_MS = DEFAULT_ACK_HANDLER_DEADLINE_MS;
export const STORAGE_ACK_TIMING_SAFETY_MARGIN_MS = ACK_HANDLER_DEADLINE_SAFETY_MARGIN_MS;
export const STORAGE_ACK_MAX_CONCURRENT_COLLECTIONS_DEFAULT = 1;

function requirePositiveSafeIntegerMs(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) <= 0) {
    throw new Error(`${label} must be a positive safe integer number of milliseconds`);
  }
  return value as number;
}

function requireNonNegativeSafeIntegerMs(value: unknown, label: string): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || (value as number) < 0) {
    throw new Error(`${label} must be a non-negative safe integer number of milliseconds`);
  }
  return value as number;
}

export function resolveStorageAckTiming(
  storageAck?: StorageAckTimingInput | ResolvedStorageAckTiming | null,
  label = 'storageAck',
  { fallbackHandlerDeadlineMs, fallbackSendTimeoutMs, environmentDeadline }: {
    fallbackHandlerDeadlineMs?: number;
    fallbackSendTimeoutMs?: number;
    environmentDeadline?: string;
  } = {},
): ResolvedStorageAckTiming {
  if (storageAck != null && (typeof storageAck !== 'object' || Array.isArray(storageAck))) {
    throw new Error(
      `${label} must be an object with optional handlerDeadlineMs/sendTimeoutMs/` +
      'maxConcurrentCollections fields',
    );
  }
  // Normalize the handler before deriving or validating the sender budget.
  // In particular, an explicit zero disables the deadline.
  if (hasResolvedTiming(storageAck, label)) return validateTiming(storageAck, label);
  const raw = environmentDeadline?.trim();
  const handlerOverride = raw ? requireNonNegativeSafeIntegerMs(
    Number(raw), 'DKG_STORAGE_ACK_HANDLER_DEADLINE_MS',
  ) : requireNonNegativeSafeIntegerMs(
    storageAck?.handlerDeadlineMs === undefined ? fallbackHandlerDeadlineMs : storageAck.handlerDeadlineMs,
    `${label}.handlerDeadlineMs`,
  );
  const sendOverride = requirePositiveSafeIntegerMs(
    storageAck?.sendTimeoutMs === undefined ? fallbackSendTimeoutMs : storageAck.sendTimeoutMs,
    `${label}.sendTimeoutMs`,
  );
  const maxConcurrentCollections = requirePositiveSafeIntegerMs(
    storageAck?.maxConcurrentCollections,
    `${label}.maxConcurrentCollections`,
  ) ?? STORAGE_ACK_MAX_CONCURRENT_COLLECTIONS_DEFAULT;
  const handlerDeadlineMs = handlerOverride ?? STORAGE_ACK_HANDLER_DEADLINE_DEFAULT_MS;
  const sendTimeoutMs = sendOverride ?? Math.max(
    STORAGE_ACK_SEND_TIMEOUT_DEFAULT_MS,
    handlerDeadlineMs + STORAGE_ACK_TIMING_SAFETY_MARGIN_MS,
  );
  return validateTiming({ handlerDeadlineMs, sendTimeoutMs, maxConcurrentCollections }, label);
}

function validateTiming(
  { handlerDeadlineMs, sendTimeoutMs, maxConcurrentCollections }: StorageAckTiming, label: string,
): ResolvedStorageAckTiming {
  requireNonNegativeSafeIntegerMs(handlerDeadlineMs, `${label}.handlerDeadlineMs`);
  requirePositiveSafeIntegerMs(sendTimeoutMs, `${label}.sendTimeoutMs`);
  requirePositiveSafeIntegerMs(maxConcurrentCollections, `${label}.maxConcurrentCollections`);
  if (handlerDeadlineMs > MAX_NODE_TIMER_DELAY_MS) throw new Error(`${label}.handlerDeadlineMs exceeds the timer limit of ${MAX_NODE_TIMER_DELAY_MS}ms`);
  if (sendTimeoutMs > MAX_NODE_TIMER_DELAY_MS) throw new Error(`${label}.sendTimeoutMs exceeds the timer limit of ${MAX_NODE_TIMER_DELAY_MS}ms`);
  if (
    handlerDeadlineMs > 0 &&
    sendTimeoutMs - handlerDeadlineMs < STORAGE_ACK_TIMING_SAFETY_MARGIN_MS
  ) {
    throw new Error(
      `${label}.sendTimeoutMs must be at least ${STORAGE_ACK_TIMING_SAFETY_MARGIN_MS}ms ` +
      `greater than ${label}.handlerDeadlineMs ` +
      `(got handlerDeadlineMs=${handlerDeadlineMs}, sendTimeoutMs=${sendTimeoutMs})`,
    );
  }
  return { [resolvedTiming]: true, handlerDeadlineMs, sendTimeoutMs, maxConcurrentCollections };
}
