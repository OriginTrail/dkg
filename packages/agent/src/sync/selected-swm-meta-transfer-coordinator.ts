// SPDX-License-Identifier: Apache-2.0

import {
  SelectedSwmMetaTransferOwner,
  type SelectedSwmMetaFetcher,
} from './selected-swm-meta-fetcher.js';

/** One run of a peer that has not settled yet. */
interface PendingTransfer {
  /** The Context Graphs it transfers; absent means every graph. */
  readonly contextGraphIds: ReadonlySet<string> | undefined;
  readonly settled: Promise<void>;
  /** It runs on the peer's owner, which keeps prefixes between runs. */
  onPeerOwner: boolean;
}

/**
 * Agent-owned registry and shutdown boundary for per-peer metadata transfer owners.
 *
 * A run waits for the earlier runs of the same peer that share a Context Graph
 * with it, in the order they came, and for no others: one graph's transfer
 * that stalls on a peer does not hold the next graph's transfer to that peer.
 * A run goes on the peer's owner, which keeps retained prefixes between runs,
 * unless that owner is busy with other graphs; then it runs beside it on an
 * owner of its own, closed when the run settles. A run that names no graphs
 * waits for every earlier run of its peer, and every later one waits for it.
 */
export class SelectedSwmMetaTransferCoordinator {
  readonly #owners = new Map<string, SelectedSwmMetaTransferOwner>();

  readonly #pending = new Map<string, PendingTransfer[]>();

  readonly #sideOwners = new Set<SelectedSwmMetaTransferOwner>();

  readonly #now: () => number;

  #closed = false;

  constructor(options: { readonly now?: () => number } = {}) {
    this.#now = options.now ?? (() => Date.now());
  }

  run<T>(
    remotePeerId: string,
    createFetcher: () => SelectedSwmMetaFetcher,
    operation: (fetcher: SelectedSwmMetaFetcher) => Promise<T>,
    contextGraphIds?: readonly string[],
  ): Promise<T> {
    if (this.#closed) return Promise.reject(this.#closedError());
    const graphs = contextGraphIds === undefined ? undefined : new Set(contextGraphIds);
    let peerRuns = this.#pending.get(remotePeerId);
    if (!peerRuns) {
      peerRuns = [];
      this.#pending.set(remotePeerId, peerRuns);
    }
    const runs = peerRuns;
    const earlier = runs
      .filter((run) => sharesContextGraph(run.contextGraphIds, graphs))
      .map((run) => run.settled);
    let markSettled!: () => void;
    const entry: PendingTransfer = {
      contextGraphIds: graphs,
      settled: new Promise<void>((resolve) => { markSettled = resolve; }),
      onPeerOwner: false,
    };
    runs.push(entry);
    const execute = (async (): Promise<T> => {
      await Promise.all(earlier);
      if (this.#closed) throw this.#closedError();
      if (!runs.some((run) => run.onPeerOwner)) {
        entry.onPeerOwner = true;
        return this.#peerOwner(remotePeerId).run(createFetcher, operation);
      }
      const side = new SelectedSwmMetaTransferOwner({ now: this.#now });
      this.#sideOwners.add(side);
      try {
        return await side.run(createFetcher, operation);
      } finally {
        this.#sideOwners.delete(side);
        await side.close();
      }
    })();
    const settle = (): void => {
      runs.splice(runs.indexOf(entry), 1);
      if (runs.length === 0 && this.#pending.get(remotePeerId) === runs) {
        this.#pending.delete(remotePeerId);
      }
      markSettled();
    };
    void execute.then(settle, settle);
    return execute;
  }

  async close(): Promise<void> {
    this.#closed = true;
    const owners = [...this.#owners.values(), ...this.#sideOwners];
    await Promise.all(owners.map((owner) => owner.close()));
    this.#owners.clear();
  }

  #peerOwner(remotePeerId: string): SelectedSwmMetaTransferOwner {
    let owner = this.#owners.get(remotePeerId);
    if (!owner) {
      let registeredOwner: SelectedSwmMetaTransferOwner;
      registeredOwner = new SelectedSwmMetaTransferOwner({
        now: this.#now,
        onIdle: () => {
          if (
            this.#owners.get(remotePeerId) === registeredOwner
            && registeredOwner.isIdle()
          ) {
            this.#owners.delete(remotePeerId);
          }
        },
      });
      owner = registeredOwner;
      this.#owners.set(remotePeerId, owner);
    }
    return owner;
  }

  #closedError(): Error {
    const error = new Error('Selected SWM metadata transfer coordinator is closed');
    error.name = 'AbortError';
    return error;
  }
}

/** Absent graph sets stand for every graph. */
function sharesContextGraph(
  a: ReadonlySet<string> | undefined,
  b: ReadonlySet<string> | undefined,
): boolean {
  if (a === undefined || b === undefined) return true;
  for (const contextGraphId of a) {
    if (b.has(contextGraphId)) return true;
  }
  return false;
}
