import {
  ATOMIC_ASSET_GROUP_MAX_ASSETS,
  isAtomicAssetGroupByteLimitError,
  UnsupportedTripleStoreCapabilityError,
  type AtomicAssetReplacement,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import type { PromoteExecutionAuthority } from './assertion-promote-types.js';

/** A short window to collect ready commits. A slow KA or curator never sets the deadline. */
const READY_WRITE_WINDOW_MS = 5;

export interface PromoteSwmWriteBatch {
  tryReplace(contextGraphId: string, replacement: AtomicAssetReplacement, authority: PromoteExecutionAuthority): Promise<boolean>;
}

interface PendingWrite {
  replacement: AtomicAssetReplacement;
  authority: PromoteExecutionAuthority;
  resolve(replaced: boolean): void;
  reject(cause: unknown): void;
}

interface PendingGraphWrites {
  writes: PendingWrite[];
  timer: ReturnType<typeof setTimeout>;
}

/** Each caller retains its lifecycle lock and owns finalization of its exact share. */
export function createPromoteSwmWriteBatch(
  store: TripleStore, candidates: ReadonlyMap<string, number>,
): PromoteSwmWriteBatch | undefined {
  const replaceGroup = store.replaceAssetGroup?.bind(store);
  if (!replaceGroup) return undefined;
  const pending = new Map<string, PendingGraphWrites>();

  async function flush(contextGraphId: string, group: PendingGraphWrites): Promise<void> {
    pending.delete(contextGraphId);
    clearTimeout(group.timer);
    const checks = await Promise.allSettled(group.writes.map(async write => write.authority.assertCurrent()));
    const ready = group.writes.filter((write, index) => {
      const check = checks[index]!;
      if (check.status === 'fulfilled') return true;
      write.reject(check.reason);
      return false;
    });
    const graphs = new Set(ready.map(write => write.replacement.graphUri));
    const metadataSubjects = new Set(ready.map(({ replacement }) => `${replacement.metaGraphUri}\0${replacement.metadataSubject}`));
    if (ready.length < 2 || graphs.size !== ready.length || metadataSubjects.size !== ready.length) {
      for (const write of ready) write.resolve(false);
      return;
    }

    try {
      await replaceGroup!(ready.map(write => write.replacement), { source: 'publisher.assertionPromote.atomicAssetGroup' });
      for (const write of ready) write.resolve(true);
    } catch (cause) {
      const preflightRefusal = isAtomicAssetGroupByteLimitError(cause)
        || (cause instanceof UnsupportedTripleStoreCapabilityError && cause.capability === 'replaceAssetGroup');
      for (const write of ready) {
        if (preflightRefusal) write.resolve(false);
        else write.reject(cause);
      }
    }
  }

  return {
    tryReplace(contextGraphId, replacement, authority) {
      const limit = Math.min(candidates.get(contextGraphId) ?? 0, ATOMIC_ASSET_GROUP_MAX_ASSETS);
      if (limit < 2) return Promise.resolve(false);
      const group: PendingGraphWrites = pending.get(contextGraphId) ?? {
        writes: [],
        timer: setTimeout(() => void flush(contextGraphId, group), READY_WRITE_WINDOW_MS),
      };
      pending.set(contextGraphId, group);
      return new Promise((resolve, reject) => {
        group.writes.push({ replacement, authority, resolve, reject });
        if (group.writes.length === limit) void flush(contextGraphId, group);
      });
    },
  };
}
