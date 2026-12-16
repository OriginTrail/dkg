// SPDX-License-Identifier: Apache-2.0
import { BoundedOperationTimeoutError, runBoundedOperation, throwIfOperationAborted, untilOperationAborted } from '../../bounded-operation.js';
import type { SyncPageResult } from './page-fetch.js';
import type { PageFetchLifetime } from './sync-page-fetch-options.js';

type MetaRequest =
  | { readonly kind: 'fresh'; readonly signal?: AbortSignal }
  | { readonly kind: 'recovery'; readonly signal?: AbortSignal; readonly deadline: number };

/** Per agent: the last fetch's turn for each `<peer>\0<graph>`; it settles when that fetch does. */
const metaFetchTurns = new WeakMap<object, Map<string, Promise<void>>>();

/**
 * Own one responder session per agent, peer and graph. The uncontended
 * start stays synchronous so a curator refresh becomes visible immediately.
 * The transport registers physical completion separately from its waiter.
 * Fresh callers give admission back on cancellation. Recovery waits for
 * drain, and neither path can start the next session during that drain.
 */
export function fetchDurableMeta(
  owner: object, peerId: string, contextGraphId: string,
  request: MetaRequest,
  start: (lifetime: PageFetchLifetime) => Promise<SyncPageResult>,
): Promise<SyncPageResult> {
  const { signal } = request;
  const deadline = request.kind === 'recovery' ? request.deadline : undefined;
  const key = `${peerId}\0${contextGraphId}`;
  const turns = metaFetchTurns.get(owner) ?? new Map<string, Promise<void>>();
  metaFetchTurns.set(owner, turns);
  const previous = turns.get(key);
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  // A waiter may expire before its predecessor. Its successor still waits
  // for the physical fetch, even when the cancelled turn was the tail.
  const turn = previous ? previous.then(() => released) : released;
  turns.set(key, turn);
  void turn.then(() => { if (turns.get(key) === turn) turns.delete(key); });
  const run = async (): Promise<SyncPageResult> => {
    let drained: Promise<void> | undefined;
    try {
      throwIfOperationAborted(signal);
      if (previous) {
        // Ordinary recovery already has an absolute fetch deadline. Fresh
        // lookups determine theirs on admission and cancel via signal.
        const remaining = (deadline ?? Infinity) - Date.now();
        const label = 'Durable metadata session wait';
        if (remaining <= 0) throw new BoundedOperationTimeoutError(label, 0);
        if (remaining <= 2_147_483_647) {
          await runBoundedOperation(() => previous, { label, timeoutMs: remaining, signal });
        } else {
          await untilOperationAborted(previous, signal);
        }
        throwIfOperationAborted(signal);
        if (deadline !== undefined && Date.now() >= deadline) {
          throw new BoundedOperationTimeoutError(label, remaining);
        }
      }
      const result = await start({
        trackPhysicalFetch(completion) {
          // The waiter propagates the outcome. Either outcome ends the session.
          drained = completion.then(() => undefined, () => undefined);
        },
      });
      throwIfOperationAborted(signal);
      return result;
    } finally {
      if (drained) await drained;
      release();
    }
  };
  const session = run();
  return request.kind === 'fresh' ? untilOperationAborted(session, signal) : session;
}
