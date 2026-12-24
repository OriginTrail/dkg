// SPDX-License-Identifier: Apache-2.0

import type { Contract } from 'ethers';
import { isHubBindingNotFoundError } from './hub-contract-not-found-error.js';
import { SingleFlightInvalidatedError } from './keyed-ttl-single-flight-cache.js';
import { withDetachedRpcRequestContext } from './rpc-request-transport.js';

/** How long the Hub's answer that it has no such contract stands before it is asked again. */
const MISS_REREAD_MS = 5_000;

export interface LifecycleContractBindingHost {
  /** The handle the adapter holds, whether or not the Hub has replaced its contract. */
  handle(): Contract | undefined;
  init(): Promise<void>;
  /** Read this one name from the Hub and bind it. Parallel callers share the read. */
  rebind(): Promise<unknown>;
  /** A handle was bound: what was remembered of the one before is void. */
  onBound(): void;
}

/**
 * Whether the adapter's `KnowledgeAssetsLifecycle` handle may be used, and how
 * it is replaced. Only the Hub's word retires it. A failed read does not, and
 * neither does another contract's rotation, so a caller neither waits for the
 * initialization that follows one nor fails with it.
 *
 * An endpoint can be behind the Hub event that made the adapter ask it. Then it
 * either does not know the contract, which an initialization tolerates and does
 * not ask again, or it still answers the old address. Hence the two reads here.
 */
export class LifecycleContractBinding {
  /** The Hub named the contract as changed or removed, and it was not bound since. */
  #retired = false;

  /** How often the Hub has named it: a read that was out meanwhile proves nothing. */
  #retirements = 0;

  #missedAt: number | undefined;

  #confirmation: ReturnType<typeof setTimeout> | undefined;

  #destroyed = false;

  /**
   * @param confirmAfterMs longer than a resolved address is remembered, or the
   *   confirming read would not reach the Hub.
   */
  constructor(
    private readonly host: LifecycleContractBindingHost,
    private readonly confirmAfterMs: number,
  ) {}

  /** The Hub changed, set or removed the contract. */
  retire(): void {
    this.#retired = true;
    this.#retirements += 1;
    this.#missedAt = undefined;
    clearTimeout(this.#confirmation);
  }

  /** The adapter bound what the Hub answered. */
  bound(): void {
    this.#missedAt = undefined;
    this.host.onBound();
    if (!this.#retired) return;
    this.#retired = false;
    this.#confirmLater();
  }

  isCurrent(handle: Contract): boolean {
    return this.#usable() === handle;
  }

  /** The handle to use now. Reads the Hub only if there is none, or a retired one. */
  async current(): Promise<Contract> {
    for (;;) {
      if (!this.#usable()) await this.host.init();
      const handle = this.#usable();
      if (handle) return handle;
      // That initialization did not find it, and none follows on its account.
      await this.#askAgain();
    }
  }

  destroy(): void {
    this.#destroyed = true;
    clearTimeout(this.#confirmation);
  }

  #usable(): Contract | undefined {
    return this.#retired ? undefined : this.host.handle();
  }

  async #askAgain(): Promise<void> {
    if (this.#missedAt !== undefined && Date.now() - this.#missedAt < MISS_REREAD_MS) throw notDeployed();
    try {
      await this.#rebind();
    } catch (error) {
      // The Hub or the bindings changed meanwhile: start over with them.
      if (error instanceof SingleFlightInvalidatedError && error.retryable) return;
      if (!isHubBindingNotFoundError(error)) throw error;
      this.#missedAt = Date.now();
      throw notDeployed(error);
    }
  }

  async #rebind(): Promise<void> {
    const retirements = this.#retirements;
    await this.host.rebind();
    if (retirements === this.#retirements) this.bound();
  }

  /** The address stands until this read is answered, so one that fails is repeated. */
  #confirmLater(): void {
    clearTimeout(this.#confirmation);
    if (this.#destroyed) return;
    this.#confirmation = setTimeout(() => {
      withDetachedRpcRequestContext('background', () => this.#rebind())
        .catch(() => { if (!this.#retired) this.#confirmLater(); });
    }, this.confirmAfterMs);
    this.#confirmation.unref?.();
  }
}

function notDeployed(cause?: unknown): Error {
  return new Error(
    'KnowledgeAssetsLifecycle / KnowledgeAssetsLifecycle contract not deployed on this chain.',
    { cause },
  );
}
