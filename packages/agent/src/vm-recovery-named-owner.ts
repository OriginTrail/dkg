// SPDX-License-Identifier: Apache-2.0

import { rememberBounded } from './bounded-map.js';
import { runBoundedOperation } from './bounded-operation.js';

/** A fetch waits at most this long for the connection to the owner's node: another member may have the assets. */
export const NAMED_OWNER_CONNECT_WAIT_MS = 3_000;
/** From the start of one dial to the next, whatever came of the first. */
export const NAMED_OWNER_DIAL_PAUSE_MS = 60_000;
const MAX_DIALS = 256;

/** Per node: the last dial to each owner's node made here. Shares and searches for the owner keep their own memory. */
const dialsOf = new WeakMap<object, Map<string, { readonly at: number; readonly dial: Promise<void> }>>();

/**
 * Whether the owner's node that a private graph's metadata names is connected. When it isn't, it is dialled once,
 * before any asset, and not again for a minute: as a candidate that is out of reach, every asset would dial it in a
 * turn of its own. The owner's other graphs wait for the same dial. A dial that takes longer than the wait goes on;
 * `connectedLate` tells of it when it ends without an error.
 */
export async function connectNamedOwner(options: {
  readonly agent: object;
  readonly peerId: string;
  readonly isConnected: () => boolean;
  readonly connect: () => Promise<void>;
  readonly connectedLate: () => void;
  readonly signal?: AbortSignal;
}): Promise<boolean> {
  const { agent, peerId, isConnected, signal } = options;
  if (isConnected()) return true;
  const dials = dialsOf.get(agent) ?? new Map<string, { readonly at: number; readonly dial: Promise<void> }>();
  dialsOf.set(agent, dials);
  let last = dials.get(peerId);
  // An entry from the future is one from before the clock was set back.
  if (last === undefined || last.at > Date.now() || Date.now() - last.at >= NAMED_OWNER_DIAL_PAUSE_MS) {
    last = { at: Date.now(), dial: options.connect() };
    last.dial.catch(() => undefined); // Also when nobody waits for it below.
    rememberBounded(dials, peerId, last, MAX_DIALS);
  }
  const timeoutMs = last.at + NAMED_OWNER_CONNECT_WAIT_MS - Date.now();
  if (timeoutMs <= 0) return false;
  let gaveUp = false;
  const ended = last.dial.then(() => {
    if (gaveUp && !signal?.aborted && isConnected()) options.connectedLate();
  }).catch(() => undefined);
  await runBoundedOperation(() => ended, { timeoutMs, label: 'Connection to the owner', signal }).catch(() => undefined);
  if (isConnected()) return true;
  gaveUp = true;
  return false;
}
