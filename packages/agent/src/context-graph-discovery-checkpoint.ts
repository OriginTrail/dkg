// SPDX-License-Identifier: Apache-2.0
import type { ContextGraphStorageDiscoveryRecord } from './context-graph-storage-discovery.js';

const CHECKPOINT_VERSION = 1;
const DECIMAL_ID = /^[1-9][0-9]*$/;
const LOWER_ADDRESS = /^0x[0-9a-f]{40}$/;
const LOWER_BYTES32 = /^0x[0-9a-f]{64}$/;

export interface CheckpointV1 {
  readonly storageAddress: string | null;
  readonly nextId: bigint;
  readonly refreshNextId: bigint | null;
  readonly retryRefresh?: boolean;
  readonly lastRefreshAt: number | null;
  /** Disputed IDs without an accepted row. Never hydrate a candidate as a fact. */
  readonly pending: ReadonlySet<string>;
  readonly entries: ReadonlyMap<string, ContextGraphStorageDiscoveryRecord>;
}

export const EMPTY_CHECKPOINT: CheckpointV1 = Object.freeze({
  storageAddress: null,
  nextId: 1n,
  refreshNextId: null,
  lastRefreshAt: null,
  pending: new Set<string>(), entries: new Map(),
});

export function encodeCheckpoint(checkpoint: CheckpointV1): unknown {
  return {
    version: CHECKPOINT_VERSION,
    storageAddress: checkpoint.storageAddress,
    nextId: checkpoint.nextId.toString(10),
    refreshNextId: checkpoint.refreshNextId === null ? null : checkpoint.refreshNextId.toString(10),
    lastRefreshAt: checkpoint.lastRefreshAt,
    ...(checkpoint.retryRefresh && { retryRefresh: true }),
    ...(checkpoint.pending.size && { pending: [...checkpoint.pending].sort(compareDecimalIds) }),
    entries: [...checkpoint.entries.values()]
      .sort((a, b) => compareDecimalIds(a.contextGraphId, b.contextGraphId))
      .map((record) => ({
        contextGraphId: record.contextGraphId,
        owner: record.owner,
        active: record.active,
        createdAt: record.createdAt,
        accessPolicy: record.accessPolicy,
        publishPolicy: record.publishPolicy,
        publishAuthority: record.publishAuthority,
        nameHash: record.nameHash,
        observedAtBlock: record.observedAtBlock,
        ...(record.observedAtHash && { observedAtHash: record.observedAtHash }),
        ...(record.forkFenced ? { forkFenced: true } : {}),
        ...(record.forkId && { forkId: record.forkId }),
      })),
  };
}

/** Strict decoder: anything malformed yields `undefined` (enumerate afresh). */
export function decodeCheckpoint(raw: unknown): CheckpointV1 | undefined {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const value = raw as Record<string, unknown>;
  if (value.version !== CHECKPOINT_VERSION) return undefined;
  const storageAddress = value.storageAddress;
  if (storageAddress !== null && (typeof storageAddress !== 'string' || !LOWER_ADDRESS.test(storageAddress))) {
    return undefined;
  }
  if (typeof value.nextId !== 'string' || !DECIMAL_ID.test(value.nextId)) return undefined;
  const nextId = BigInt(value.nextId);
  let refreshNextId: bigint | null = null;
  if (value.refreshNextId !== null) {
    if (typeof value.refreshNextId !== 'string' || !DECIMAL_ID.test(value.refreshNextId)) return undefined;
    refreshNextId = BigInt(value.refreshNextId);
  }
  const lastRefreshAt = value.lastRefreshAt;
  if (lastRefreshAt !== null && !isNonNegativeSafeInteger(lastRefreshAt)) return undefined;
  if (!Array.isArray(value.entries)) return undefined;
  const pending = value.pending === undefined ? [] : value.pending;
  if (!Array.isArray(pending) || !pending.every(id => typeof id === 'string' && DECIMAL_ID.test(id))) return undefined;
  const entries = new Map<string, ContextGraphStorageDiscoveryRecord>();
  for (const candidate of value.entries) {
    const record = decodeRecord(candidate);
    if (record === undefined) return undefined;
    // A proven single-slot recovery can precede enumeration of its ID.
    if (BigInt(record.contextGraphId) >= nextId && !record.forkFenced) continue;
    entries.set(record.contextGraphId, record);
  }
  return Object.freeze({
    storageAddress: storageAddress as string | null,
    nextId,
    refreshNextId,
    lastRefreshAt: lastRefreshAt as number | null,
    ...(value.retryRefresh === true && { retryRefresh: true }),
    entries, pending: new Set<string>(pending),
  });
}

function decodeRecord(candidate: unknown): ContextGraphStorageDiscoveryRecord | undefined {
  if (candidate === null || typeof candidate !== 'object' || Array.isArray(candidate)) return undefined;
  const r = candidate as Record<string, unknown>;
  if (typeof r.contextGraphId !== 'string' || !DECIMAL_ID.test(r.contextGraphId)) return undefined;
  if (typeof r.owner !== 'string' || !LOWER_ADDRESS.test(r.owner)) return undefined;
  if (typeof r.active !== 'boolean') return undefined;
  if (!isNonNegativeSafeInteger(r.createdAt)) return undefined;
  if (!isUint8(r.accessPolicy) || !isUint8(r.publishPolicy)) return undefined;
  if (r.publishAuthority !== null
    && (typeof r.publishAuthority !== 'string' || !LOWER_ADDRESS.test(r.publishAuthority))) {
    return undefined;
  }
  if (r.nameHash !== null && (typeof r.nameHash !== 'string' || !LOWER_BYTES32.test(r.nameHash))) {
    return undefined;
  }
  if (r.observedAtHash !== undefined && (typeof r.observedAtHash !== 'string' || !LOWER_BYTES32.test(r.observedAtHash))) return undefined;
  if (r.forkId !== undefined && (!r.forkFenced || typeof r.forkId !== 'string' || !/^[a-f0-9-]{36}$/.test(r.forkId))) return undefined;
  if (!isNonNegativeSafeInteger(r.observedAtBlock) || (r.forkFenced !== undefined && r.forkFenced !== true)) return undefined;
  return Object.freeze({
    contextGraphId: r.contextGraphId,
    owner: r.owner,
    active: r.active,
    createdAt: r.createdAt as number,
    accessPolicy: r.accessPolicy as number,
    publishPolicy: r.publishPolicy as number,
    publishAuthority: r.publishAuthority as string | null,
    nameHash: r.nameHash as string | null,
    observedAtBlock: r.observedAtBlock as number,
    ...(typeof r.observedAtHash === 'string' && { observedAtHash: r.observedAtHash }),
    ...(r.forkFenced ? { forkFenced: true as const } : {}),
    ...(typeof r.forkId === 'string' && { forkId: r.forkId }),
  });
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isUint8(value: unknown): value is number {
  return isNonNegativeSafeInteger(value) && value <= 255;
}

function compareDecimalIds(a: string, b: string): number {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
}
