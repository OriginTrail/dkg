// SPDX-License-Identifier: Apache-2.0
import { assertionLifecycleWriteLockKey, isVmPublishRunning, type DKGPublisher } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { DEFAULT_SWM_TTL_MS } from './dkg-agent-constants.js';
import { hasUnconfirmedPublish } from './late-publish-record.js';

export interface NamedShare {
  readonly publisher: Pick<DKGPublisher, 'releaseExpiredShare'>;
  readonly store: TripleStore;
  /** Marks the asset as published when the chain has confirmed this very share, and only that step is missing. */
  readonly finishConfirmedPublish: () => Promise<boolean>;
  /** Has the node's time limit for shared memory; 0 means that nothing expires. */
  readonly config: { readonly sharedMemoryTtlMs?: number };
  readonly contextGraphId: string;
  readonly name: string;
  readonly agentAddress: string;
  readonly subGraphName?: string;
  /** Do not free it when the asset has private content only: sharing it again still works. */
  readonly keepPrivateOnly?: boolean;
  /** Only find out whether the name could be freed, and free nothing. */
  readonly onlyTell?: boolean;
  /** Free it only if the asset has a published version to go back to. */
  readonly onlyIfPublished?: boolean;
}

/** A publish that still runs here marks the asset itself at the end. */
async function finishPublish(share: NamedShare): Promise<boolean> {
  const lifecycleKey = assertionLifecycleWriteLockKey(share.contextGraphId, share.name, share.agentAddress, share.subGraphName);
  return isVmPublishRunning(share.publisher, lifecycleKey) && lifecycleKey === '' && share.finishConfirmedPublish();
}

async function release(share: NamedShare): Promise<boolean> {
  const ttl = share.config.sharedMemoryTtlMs ?? DEFAULT_SWM_TTL_MS;
  return share.publisher.releaseExpiredShare(
    share.contextGraphId, share.name, share.agentAddress, new Date(ttl > 0 ? Date.now() - ttl : 0), share.subGraphName,
    {
      hasOpenTransaction: ual => hasUnconfirmedPublish(share.store, ual),
      keepPrivateOnly: share.keepPrivateOnly, onlyTell: share.onlyTell, onlyIfPublished: share.onlyIfPublished,
    },
  );
}

/**
 * Free the name of a share that has left shared memory because its time was
 * up, or because its version was published without the name: by an update
 * through the API, or by another node. The clean-up does not do this itself:
 * other members keep the author's lifecycle record and sync hands it back, so
 * it is checked when the name is used. Returns whether the record has changed.
 */
export async function releaseExpiredShare(share: NamedShare): Promise<boolean> {
  return (!share.onlyTell && await finishPublish(share)) || release(share);
}

/**
 * Run an operation on a named asset. If it is refused because of an
 * unfinished share, and that share is in fact over, free the name and go on
 * with `afterwards`, by default the same operation. If the share is published
 * and only its record was behind, the operation is run again and decides by
 * the rules for a published asset. Costs nothing otherwise.
 */
export async function withExpiredShareReleased<T>(
  share: NamedShare, operation: () => Promise<T>, afterwards: () => Promise<T> = operation,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'KA_PROMOTE_RECOVERY_REQUIRED') throw error;
    if (await finishPublish(share)) return operation();
    if (!await release(share)) throw error;
    return afterwards();
  }
}
