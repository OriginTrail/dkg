// SPDX-License-Identifier: Apache-2.0

import {
  SelectedSwmMetaTransferOwner,
  type SelectedSwmMetaFetcher,
} from './selected-swm-meta-fetcher.js';
import { sharedMemoryPeerDeliveriesFor, type SharedMemoryPeerDeliveries } from './shared-memory-peer-deliveries.js';

/** One run of a peer that has not settled yet. */
interface PendingTransfer {
  /** The Context Graphs it transfers; absent means every graph. */
  readonly contextGraphIds: ReadonlySet<string> | undefined;
  readonly settled: Promise<void>;
  /** The owner it runs on, once it starts. */
  owner?: SelectedSwmMetaTransferOwner;
}

/**
 * Agent-owned registry and shutdown boundary for per-peer metadata transfer owners.
 *
 * A run waits for the earlier runs of the same peer that share a Context Graph
 * with it, in the order they came, and for no others: one graph's transfer
 * that stalls on a peer does not hold the next graph's transfer to that peer.
 * Every owner keeps retained prefixes between runs. A run goes on the owner
 * kept for its peer and its exact set of graphs, when an earlier run beside the
 * peer's owner left one; otherwise on the peer's owner, unless that owner is
 * busy with other graphs. Then it runs beside it, on an owner kept for its
 * peer and graphs until that owner holds no prefix (its transfer completed or
 * the prefix expired) or the coordinator closes, so the next run of those
 * graphs resumes where this one stopped. A run that names no graphs waits for
 * every earlier run of its peer, and every later one waits for it.
 *
 * Given the agent's delivery registry, it counts a peer whose continuation of a
 * graph it keeps as one that delivered rows of it. A kept prefix holds rows not
 * verified yet, and a kept walk names snapshots not held yet. No fixed window
 * bounds either: a prefix's expiry moves on with every page that moves its
 * cursor, even one whose rows were all filtered out, and a walk's with every
 * round that resumes it.
 */
export class SelectedSwmMetaTransferCoordinator {
  readonly #owners = new Map<string, SelectedSwmMetaTransferOwner>();

  readonly #pending = new Map<string, PendingTransfer[]>();

  /** Owners beside the peers' owners, by peer and exact set of graphs. */
  readonly #sideOwners = new Map<string, SelectedSwmMetaTransferOwner>();

  readonly #now: () => number;

  #closed = false;

  readonly #stopCounting: (() => void) | undefined;

  constructor(options: {
    readonly now?: () => number;
    readonly deliveries?: SharedMemoryPeerDeliveries;
  } = {}) {
    this.#now = options.now ?? (() => Date.now());
    this.#stopCounting = options.deliveries?.countRetained(
      (remotePeerId, contextGraphId) => this.retains(remotePeerId, contextGraphId),
    );
  }

  /** Whether an owner of the peer keeps a continuation of the graph. */
  retains(remotePeerId: string, contextGraphId: string): boolean {
    if (this.#owners.get(remotePeerId)?.retains(contextGraphId)) return true;
    const sidePrefix = `${remotePeerId}\u0000`;
    for (const [key, owner] of this.#sideOwners) {
      if (key.startsWith(sidePrefix) && owner.retains(contextGraphId)) return true;
    }
    return false;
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
    };
    runs.push(entry);
    const execute = (async (): Promise<T> => {
      await Promise.all(earlier);
      if (this.#closed) throw this.#closedError();
      entry.owner = this.#ownerFor(remotePeerId, graphs, runs);
      return entry.owner.run(createFetcher, operation);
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
    this.#stopCounting?.();
    const owners = [...this.#owners.values(), ...this.#sideOwners.values()];
    await Promise.all(owners.map((owner) => owner.close()));
    this.#owners.clear();
    this.#sideOwners.clear();
  }

  /**
   * The owner for a run whose earlier runs sharing a graph with it have all
   * settled: no run of its graphs is running, so the owner kept for exactly
   * those graphs, which holds their prefixes, is free.
   */
  #ownerFor(
    remotePeerId: string,
    graphs: ReadonlySet<string> | undefined,
    runs: readonly PendingTransfer[],
  ): SelectedSwmMetaTransferOwner {
    const sideKey = graphs === undefined ? undefined : sideOwnerKey(remotePeerId, graphs);
    const kept = sideKey === undefined ? undefined : this.#sideOwners.get(sideKey);
    if (kept) return kept;
    const peerOwner = this.#peerOwner(remotePeerId);
    if (sideKey === undefined || !runs.some((run) => run.owner === peerOwner)) return peerOwner;
    let sideOwner: SelectedSwmMetaTransferOwner;
    sideOwner = new SelectedSwmMetaTransferOwner({
      now: this.#now,
      onIdle: () => {
        if (this.#sideOwners.get(sideKey) === sideOwner && sideOwner.isIdle()) {
          this.#sideOwners.delete(sideKey);
        }
      },
    });
    this.#sideOwners.set(sideKey, sideOwner);
    return sideOwner;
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

/** The coordinator an agent keeps, counting its kept continuations into that agent's delivery registry. */
export function createAgentSelectedSwmMetaTransfers(agent: object): SelectedSwmMetaTransferCoordinator {
  return new SelectedSwmMetaTransferCoordinator({ deliveries: sharedMemoryPeerDeliveriesFor(agent) });
}

function sideOwnerKey(remotePeerId: string, graphs: ReadonlySet<string>): string {
  return [remotePeerId, ...[...graphs].sort()].join('\u0000');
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
