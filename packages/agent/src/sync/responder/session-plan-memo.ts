import { bytesToHex } from '@noble/hashes/utils.js';
import { sha256 } from '@noble/hashes/sha2.js';
import type { SyncResponderSnapshotBudget } from './snapshot-budget.js';
import { raceAgainstAbort, throwIfAborted } from './responder-row-page.js';
import {
  exactGraphPlanScalarBytes,
  snapshotBudgetError,
  EXACT_GRAPH_CURSOR_CACHE_MAX_BYTES_ESTIMATE,
  EXACT_GRAPH_PLAN_MAX_BYTES_ESTIMATE,
  type ExactGraphPagePlan,
} from './exact-graph-reader.js';

export interface SessionPlanMemo<T> {
  get(
    key: string,
    load: () => Promise<T>,
    options?: {
      refresh?: boolean;
      /**
       * The session generation the caller belongs to. A plan built for another
       * generation of the same key is not this session's plan: it is replaced
       * (or, with `requireExisting`, reported as missing), whether or not this
       * call carries `refresh`. A session's one refresh can be spent on a
       * request that fails before the plan is built; without the generation
       * its retry would walk the previous session's plan.
       */
      refreshGeneration?: string;
      requireExisting?: boolean;
      signal?: AbortSignal;
    },
  ): Promise<T | null>;
}

interface SessionPlanBudgetAccounting<T> {
  budget: SyncResponderSnapshotBudget;
  phase: 'shared_memory' | 'durable_meta' | 'durable_data';
  bytesEstimate: (value: T) => number;
  /** Keep responder admission until an aborted store load physically settles. */
  drainOnAbort?: boolean;
}

export function createSessionPlanMemo<T>(
  ttlMs: number,
  maxEntries: number,
  accounting?: SessionPlanBudgetAccounting<T>,
): SessionPlanMemo<T> {
  const cached = new Map<string, { value: T; cachedAt: number; budgetEntryId?: symbol; refreshGeneration?: string }>();
  const inflight = new Map<string, { promise: Promise<T>; refreshGeneration?: string }>();
  const deleteEntry = (key: string, reason: 'expired' | 'released' | 'replaced') => {
    const entry = cached.get(key);
    if (!entry) return;
    cached.delete(key);
    if (entry.budgetEntryId) accounting?.budget.remove(entry.budgetEntryId, reason);
  };
  const prune = (now = Date.now()) => {
    for (const [key, entry] of cached) {
      if (now - entry.cachedAt >= ttlMs) deleteEntry(key, 'expired');
    }
  };
  return {
    async get(key, load, options) {
      throwIfAborted(options?.signal);
      const now = Date.now();
      prune(now);
      while (true) {
        const pending = inflight.get(key);
        if (!pending) break;
        const supersedesPending = options?.refreshGeneration !== undefined
          && options.refreshGeneration !== pending.refreshGeneration;
        if (supersedesPending && options?.requireExisting) return null;
        // A new session must not inherit an old discovery. Serialize its load
        // after physical retirement, then recheck: another caller may already
        // have started the same replacement generation while we waited.
        const legacyReplacement = options?.refreshGeneration === undefined
          && options?.refresh && accounting?.drainOnAbort;
        if (!supersedesPending && !legacyReplacement) {
          if (!accounting?.drainOnAbort) return raceAgainstAbort(pending.promise, options?.signal);
          const value = await pending.promise;
          throwIfAborted(options?.signal);
          return value;
        }
        try { await raceAgainstAbort(pending.promise, options?.signal); }
        catch { throwIfAborted(options?.signal); }
        throwIfAborted(options?.signal);
      }
      const existing = cached.get(key);
      const matchesGeneration = options?.refreshGeneration === undefined
        || existing?.refreshGeneration === options.refreshGeneration;
      if (!options?.refresh && existing && matchesGeneration) {
        cached.delete(key);
        cached.set(key, { ...existing, cachedAt: now });
        if (existing.budgetEntryId) {
          // Refresh the global-budget LRU position, then stay evictable: an
          // entry pinned forever would let idle plans exempt themselves from
          // memory-pressure eviction.
          accounting?.budget.touch(existing.budgetEntryId);
          accounting?.budget.release(existing.budgetEntryId);
        }
        return existing.value;
      }
      if (options?.requireExisting) return null;
      if (!existing && cached.size >= maxEntries) {
        deleteEntry(cached.keys().next().value!, 'released');
      }
      const pendingLoad = load()
        .then((value) => {
          if (accounting?.drainOnAbort) throwIfAborted(options?.signal);
          const replaced = cached.get(key);
          let budgetEntryId: symbol | undefined;
          if (accounting) {
            budgetEntryId = Symbol(key);
            // Throws the typed global budget error when the process-wide
            // responder budget cannot admit the plan; the failed refresh leaves
            // any previously-admitted plan in place (memo entry untouched).
            accounting.budget.admit({
              id: budgetEntryId,
              key,
              phase: accounting.phase,
              rows: 0,
              bytesEstimate: accounting.bytesEstimate(value),
              controlPlane: true,
              replaceId: replaced?.budgetEntryId,
              onEvict: () => {
                if (cached.get(key)?.budgetEntryId === budgetEntryId) cached.delete(key);
              },
            });
            accounting.budget.release(budgetEntryId);
          }
          // Concurrent loads for different keys can pass the entry check
          // before either settles. Keep the cap true at settlement as well.
          if (!cached.has(key)) {
            while (cached.size >= maxEntries) deleteEntry(cached.keys().next().value!, 'released');
          }
          cached.set(key, { value, cachedAt: Date.now(), budgetEntryId, refreshGeneration: options?.refreshGeneration });
          return value;
        })
        .finally(() => { if (inflight.get(key)?.promise === pendingLoad) inflight.delete(key); });
      inflight.set(key, { promise: pendingLoad, refreshGeneration: options?.refreshGeneration });
      if (!accounting?.drainOnAbort) return raceAgainstAbort(pendingLoad, options?.signal);
      const value = await pendingLoad;
      throwIfAborted(options?.signal);
      return value;
    },
  };
}

export function createPageOnlySessionPlanMemo<T>(
  ttlMs: number,
  maxEntries: number,
  budget: SyncResponderSnapshotBudget,
  graphPlan: (value: T) => ExactGraphPagePlan,
): SessionPlanMemo<T> {
  const memo = createSessionPlanMemo<T>(ttlMs, maxEntries, {
    budget,
    phase: 'durable_data',
    drainOnAbort: true,
    bytesEstimate: (value) => {
      const plan = graphPlan(value);
      const bytes = exactGraphPlanScalarBytes(plan);
      if (bytes > EXACT_GRAPH_PLAN_MAX_BYTES_ESTIMATE) {
        throw snapshotBudgetError({
          key: 'exact-data-plan', reason: 'snapshot_bytes', rows: plan.entries.length,
          bytesEstimate: bytes, limit: EXACT_GRAPH_PLAN_MAX_BYTES_ESTIMATE,
        });
      }
      return bytes + EXACT_GRAPH_CURSOR_CACHE_MAX_BYTES_ESTIMATE;
    },
  });
  return {
    get(key, load, options) {
      // Opaque request tokens need not have a small wire spelling. Retain a
      // fixed-size digest of the complete server-derived scope/generation.
      const boundedKey = bytesToHex(sha256(new TextEncoder().encode(key)));
      const refreshGeneration = options?.refreshGeneration === undefined ? undefined
        : bytesToHex(sha256(new TextEncoder().encode(options.refreshGeneration)));
      return memo.get(boundedKey, load, { ...options, refreshGeneration });
    },
  };
}
