// SPDX-License-Identifier: Apache-2.0
import type { DKGPublisher } from '@origintrail-official/dkg-publisher';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import { DEFAULT_SWM_TTL_MS } from './dkg-agent-constants.js';
import { hasUnconfirmedPublish } from './late-publish-record.js';

export interface NamedShare {
  readonly publisher: Pick<DKGPublisher, 'releaseExpiredShare'>;
  readonly store: TripleStore;
  /** Has the node's time limit for shared memory; 0 means that nothing expires. */
  readonly config: { readonly sharedMemoryTtlMs?: number };
  readonly contextGraphId: string;
  readonly name: string;
  readonly agentAddress: string;
  readonly subGraphName?: string;
  /** Do not free it when the asset has private content only: sharing it again still works. */
  readonly keepPrivateOnly?: boolean;
  /** Only find out whether the share has expired, and change nothing. */
  readonly onlyTell?: boolean;
  /** Free it only if the asset has a published version to go back to. */
  readonly onlyIfPublished?: boolean;
}

/**
 * Free the name of a share that has left shared memory because its time was
 * up. The clean-up does not do this itself: other members keep the author's
 * lifecycle record and sync hands it back, so it is checked when the name is
 * used. Returns whether the name was freed.
 */
export async function releaseExpiredShare(share: NamedShare): Promise<boolean> {
  const ttl = share.config.sharedMemoryTtlMs ?? DEFAULT_SWM_TTL_MS;
  if (!(ttl > 0)) return false;
  return share.publisher.releaseExpiredShare(
    share.contextGraphId, share.name, share.agentAddress, new Date(Date.now() - ttl), share.subGraphName,
    {
      hasOpenTransaction: ual => hasUnconfirmedPublish(share.store, ual),
      keepPrivateOnly: share.keepPrivateOnly, onlyTell: share.onlyTell, onlyIfPublished: share.onlyIfPublished,
    },
  );
}

/**
 * Run an operation on a named asset. If it is refused because of an
 * unfinished share, and that share has in fact expired, free the name and go
 * on with `afterwards`, by default the same operation. Costs nothing otherwise.
 */
export async function withExpiredShareReleased<T>(
  share: NamedShare, operation: () => Promise<T>, afterwards: () => Promise<T> = operation,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code !== 'KA_PROMOTE_RECOVERY_REQUIRED'
      || !await releaseExpiredShare(share)) throw error;
    return afterwards();
  }
}
