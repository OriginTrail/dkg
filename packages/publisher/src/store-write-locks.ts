import type { TripleStore } from '@origintrail-official/dkg-storage';

/**
 * Publisher instances that target the same in-process store must serialize
 * lifecycle mutations together. A per-instance default lets a writer race a
 * promote in another publisher and disappear when promote drops the stale WM
 * snapshot. Explicitly supplied locks still win so the agent can share its
 * wider handler lock domain with the publisher.
 */
const STORE_WRITE_LOCKS = new WeakMap<TripleStore, Map<string, Promise<void>>>();

export function writeLocksForStore(
  store: TripleStore,
  suppliedLocks?: Map<string, Promise<void>>,
): Map<string, Promise<void>> {
  const existingLocks = STORE_WRITE_LOCKS.get(store);
  if (existingLocks) {
    if (suppliedLocks && suppliedLocks !== existingLocks) {
      throw new Error(
        'DKGPublisher instances sharing one TripleStore must share the same writeLocks map',
      );
    }
    return existingLocks;
  }
  const locks = suppliedLocks ?? new Map();
  STORE_WRITE_LOCKS.set(store, locks);
  return locks;
}

export function assertionLifecycleWriteLockKey(
  contextGraphId: string,
  name: string,
  agentAddress: string,
  subGraphName?: string,
): string {
  const normalizedAgentAddress = /^0x[0-9a-fA-F]{40}$/.test(agentAddress)
    ? agentAddress.toLowerCase()
    : agentAddress;
  return `assertion-lifecycle:${JSON.stringify([
    contextGraphId,
    subGraphName ?? '',
    normalizedAgentAddress,
    name,
  ])}`;
}

/** The shares of named assets that run in one lock domain, by the write-lock key of their asset. */
export class SharesInProgress {
  readonly #counts = new Map<string, number>();

  /** Run one share. It counts from the moment `work` names its asset until it ends either way. */
  async track<T>(work: (begin: (kaWriteLockKey: string) => void) => Promise<T>): Promise<T> {
    const begun: string[] = [];
    try {
      return await work((key) => {
        begun.push(key);
        this.#counts.set(key, (this.#counts.get(key) ?? 0) + 1);
      });
    } finally {
      for (const key of begun) {
        const left = this.#counts.get(key)! - 1;
        if (left === 0) this.#counts.delete(key);
        else this.#counts.set(key, left);
      }
    }
  }

  has(kaWriteLockKey: string): boolean {
    return this.#counts.has(kaWriteLockKey);
  }
}

const SHARES_IN_PROGRESS = new WeakMap<Map<string, Promise<void>>, SharesInProgress>();

/**
 * The shares in progress of a lock domain. A share can wait for a minute before
 * it writes anything, and holds no lock that a publish of the same asset takes
 * while it waits, so the publish asks here.
 */
export function sharesInProgress(writeLocks: Map<string, Promise<void>>): SharesInProgress {
  let shares = SHARES_IN_PROGRESS.get(writeLocks);
  if (shares === undefined) {
    shares = new SharesInProgress();
    SHARES_IN_PROGRESS.set(writeLocks, shares);
  }
  return shares;
}
