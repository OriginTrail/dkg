// SPDX-License-Identifier: Apache-2.0

import { runBoundedOperation } from './bounded-operation.js';
import type { GraphOwnerPeers } from './swm/relay-only-share-routes.js';

/** A fetch waits at most this long for the connection to the owner's node: another member may have the assets. */
export const NAMED_OWNER_CONNECT_WAIT_MS = 3_000;

/**
 * Whether the owner's node that a private graph's metadata names is connected. When it isn't, it is dialled once,
 * before any asset, and after a failure not again for a minute: as a candidate that is out of reach, every asset
 * would dial it in a turn of its own. A dial that takes longer than the wait goes on; `connectedLate` tells of it.
 */
export async function connectNamedOwner(options: {
  readonly peerId: string;
  readonly owners: Pick<GraphOwnerPeers, 'mayConnect' | 'connectFailed' | 'connectSucceeded'>;
  readonly isConnected: () => boolean;
  readonly connect: () => Promise<void>;
  readonly connectedLate: () => void;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const { peerId, owners, isConnected, signal } = options;
  if (isConnected()) return true;
  if (!owners.mayConnect(peerId)) return false;
  let gaveUp = false;
  const dial = options.connect().catch(() => undefined).then(() => {
    if (signal?.aborted || !isConnected()) return;
    owners.connectSucceeded(peerId);
    if (gaveUp) options.connectedLate();
  });
  await runBoundedOperation(() => dial, { timeoutMs: NAMED_OWNER_CONNECT_WAIT_MS, label: 'Connection to the owner', signal })
    .catch(() => undefined);
  if (isConnected()) return true;
  gaveUp = true;
  if (!signal?.aborted) owners.connectFailed(peerId);
  return false;
}
