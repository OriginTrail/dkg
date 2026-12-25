// SPDX-License-Identifier: Apache-2.0

/**
 * Pulling a private graph whose owner's peer this node does not know yet.
 *
 * Shares made before a member joined were never addressed to it: only a pull
 * from the graph's owner brings them. The pull accepts a peer only when the
 * local `agents` phonebook names it for the owner's wallet, and an Edge keeps no
 * phonebook. When shared-memory planning skips a graph for that reason, the
 * graph waits here: its owner is looked up through the on-demand phonebook, and
 * once the phonebook names a peer the graph gets an ordinary catch-up. Planning
 * itself does not wait, and the catch-up passes every check it passes elsewhere.
 *
 * All waiting graphs share one lookup. How often the phonebook is fetched is up
 * to the fetcher (`on-demand-agents-phonebook.ts`, `pull-owner-pacing.ts`); a
 * look in between only reads the local store.
 */

/** Pause between two looks while a graph waits for its owner's peer. */
export const PRIVATE_GRAPH_OWNER_LOOK_MS = 30_000;
/** Looks before a graph stops waiting; planning that skips it again starts over. */
export const PRIVATE_GRAPH_OWNER_MAX_LOOKS = 80;
/**
 * Pulls per wait. An owner that is known but offline is pulled from when it
 * connects, which is ordinary sync on connect.
 */
export const PRIVATE_GRAPH_OWNER_MAX_PULLS = 3;
/** Graphs that may wait at a time. */
export const PRIVATE_GRAPH_OWNER_MAX_WAITING = 1_024;

export interface PrivateGraphOwnerPullDeps {
  /** The node runs, may fetch the phonebook on demand and follows the graph. */
  isWanted(contextGraphId: string): boolean;
  /** Fetch the phonebook for these owner wallets, if the fetcher's pauses allow it. */
  fetchOwners(wallets: readonly string[]): Promise<unknown>;
  /** The peers the local phonebook names for the wallet, as planning reads them. */
  ownerPeers(wallet: string): Promise<readonly string[]>;
  /** One catch-up of the graph; resolves with the peers whose shared memory was read completely. */
  pull(contextGraphId: string): Promise<readonly string[]>;
  logInfo(message: string): void;
}

export class PrivateGraphOwnerPulls {
  readonly #deps: PrivateGraphOwnerPullDeps;
  readonly #lookMs: number;
  readonly #waiting = new Map<string, { readonly wallet: string; looks: number; pulls: number }>();
  #running: Promise<void> | undefined;
  #timer: ReturnType<typeof setTimeout> | undefined;

  constructor(deps: PrivateGraphOwnerPullDeps, options: { readonly lookMs?: number } = {}) {
    this.#deps = deps;
    this.#lookMs = options.lookMs ?? PRIVATE_GRAPH_OWNER_LOOK_MS;
  }

  /** Planning skipped `contextGraphId` because no peer of `ownerWallet` is known. Synchronous. */
  request(contextGraphId: string, ownerWallet: string): void {
    if (this.#waiting.has(contextGraphId) || this.#waiting.size >= PRIVATE_GRAPH_OWNER_MAX_WAITING) return;
    if (!this.#deps.isWanted(contextGraphId)) return;
    this.#waiting.set(contextGraphId, { wallet: ownerWallet.toLowerCase(), looks: 0, pulls: 0 });
    this.#start();
  }

  /** Resolves once no look is running. */
  async whenIdle(): Promise<void> {
    while (this.#running !== undefined) await this.#running;
  }

  #start(): void {
    if (this.#running !== undefined) return;
    if (this.#timer !== undefined) clearTimeout(this.#timer);
    this.#timer = undefined;
    // On a later turn: the caller is in the middle of planning.
    const running = Promise.resolve()
      .then(() => this.#look())
      .catch(() => undefined)
      .finally(() => {
        this.#running = undefined;
        if (this.#waiting.size === 0) return;
        // A graph that arrived during this look has not been asked for yet.
        if ([...this.#waiting.values()].some(({ looks }) => looks === 0)) {
          this.#start();
          return;
        }
        this.#timer = setTimeout(() => this.#start(), this.#lookMs);
        this.#timer.unref?.();
      });
    this.#running = running;
  }

  async #look(): Promise<void> {
    const graphs = [...this.#waiting];
    for (const [, wait] of graphs) wait.looks += 1;
    const stillWanted = graphs.filter(([contextGraphId]) => this.#keepIfWanted(contextGraphId));
    if (stillWanted.length === 0) return;
    await this.#deps.fetchOwners([...new Set(stillWanted.map(([, { wallet }]) => wallet))]).catch(() => undefined);
    for (const [contextGraphId, wait] of stillWanted) {
      if (!this.#keepIfWanted(contextGraphId)) continue;
      const peers = await this.#deps.ownerPeers(wait.wallet).catch((): readonly string[] => []);
      if (peers.length === 0) {
        if (wait.looks >= PRIVATE_GRAPH_OWNER_MAX_LOOKS) this.#waiting.delete(contextGraphId);
        continue;
      }
      wait.pulls += 1;
      const read = await this.#deps.pull(contextGraphId).catch((): readonly string[] => []);
      const fromOwner = read.some((peerId) => peers.includes(peerId));
      this.#deps.logInfo(
        `Pull of private graph "${contextGraphId}" after its owner's peer was looked up: `
          + (fromOwner ? "read the owner's shared memory" : `no complete answer from the owner (pull ${wait.pulls})`),
      );
      if (fromOwner || wait.pulls >= PRIVATE_GRAPH_OWNER_MAX_PULLS) this.#waiting.delete(contextGraphId);
    }
  }

  #keepIfWanted(contextGraphId: string): boolean {
    if (this.#deps.isWanted(contextGraphId)) return true;
    this.#waiting.delete(contextGraphId);
    return false;
  }
}

/** One per agent-like host, created on first use, as the phonebook fetcher is. */
const pullsByHost = new WeakMap<object, PrivateGraphOwnerPulls>();

export function privateGraphOwnerPullsFor(
  host: object,
  create: () => PrivateGraphOwnerPulls,
): PrivateGraphOwnerPulls {
  let pulls = pullsByHost.get(host);
  if (pulls === undefined) {
    pulls = create();
    pullsByHost.set(host, pulls);
  }
  return pulls;
}
