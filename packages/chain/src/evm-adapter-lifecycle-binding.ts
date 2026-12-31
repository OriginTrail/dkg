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
  /** That handle's address, in one spelling. */
  address(): string | undefined;
  init(): Promise<void>;
  /** Read this one name from the Hub and bind it. Parallel callers share the read. */
  rebind(): Promise<unknown>;
  /** What was remembered of the handle's address is void. */
  forgetAddress(): void;
}

/**
 * Whether the adapter's `KnowledgeAssetsLifecycle` handle may be used, and how
 * it is replaced. Only the Hub's word retires it. A failed read does not, and
 * neither does another contract's rotation, so a caller neither waits for the
 * initialization that follows one nor fails with it.
 *
 * An endpoint can be behind the Hub event that made the adapter ask it. Then it
 * either does not know the contract, which an initialization tolerates and does
 * not ask again, or it still answers the old address, also after another one
 * answered the new. Hence the two reads here: one for a caller that finds no
 * contract, and one in the background until two answers in a row agree.
 */
export class LifecycleContractBinding {
  /** The Hub named the contract as changed or removed, or has none, and it was not bound since. */
  #retired = false;

  /** How often the Hub has named it: a read that was out meanwhile proves nothing. */
  #retirements = 0;

  /** The address bound last. */
  #address: string | undefined;

  /** On the monotonic clock: the system clock can be set back. */
  #missedAt: number | undefined;

  /** Set while a read in the background is still to come. */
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
    this.#cancelConfirmation();
  }

  /** The adapter bound what the Hub answered. */
  bound(): void {
    this.#missedAt = undefined;
    this.host.forgetAddress();
    const previous = this.#address;
    this.#address = this.host.address();
    const changed = previous !== undefined && previous !== this.#address;
    // One that is still to come starts over: it would get this answer from memory.
    if (!this.#retired && !changed && !this.#confirmation) return;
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
    this.#cancelConfirmation();
  }

  #usable(): Contract | undefined {
    return this.#retired ? undefined : this.host.handle();
  }

  async #askAgain(): Promise<void> {
    if (this.#missedAt !== undefined && performance.now() - this.#missedAt < MISS_REREAD_MS) throw notDeployed();
    try {
      await this.#rebind();
    } catch (error) {
      // The Hub or the bindings changed meanwhile: start over with them.
      if (error instanceof SingleFlightInvalidatedError && error.retryable) return;
      throw isHubBindingNotFoundError(error) ? notDeployed(error) : error;
    }
  }

  /** Read the name again. An answer that a further change of the contract outran is not used. */
  async #rebind(): Promise<void> {
    const retirements = this.#retirements;
    try {
      await this.host.rebind();
    } catch (error) {
      if (retirements !== this.#retirements) return;
      if (isHubBindingNotFoundError(error)) {
        // The Hub has none, so a handle that is still held is a removed contract's.
        this.#retired = true;
        this.#missedAt = performance.now();
        this.host.forgetAddress();
      }
      throw error;
    }
    if (retirements === this.#retirements) this.bound();
  }

  /** The address stands until the Hub has answered, so a read that fails is repeated. */
  #confirmLater(): void {
    this.#cancelConfirmation();
    if (this.#destroyed) return;
    this.#confirmation = setTimeout(() => {
      this.#confirmation = undefined;
      withDetachedRpcRequestContext('background', () => this.#rebind())
        .catch(() => { if (!this.#retired) this.#confirmLater(); });
    }, this.confirmAfterMs);
    this.#confirmation.unref?.();
  }

  #cancelConfirmation(): void {
    clearTimeout(this.#confirmation);
    this.#confirmation = undefined;
  }
}

function notDeployed(cause?: unknown): Error {
  return new Error(
    'KnowledgeAssetsLifecycle / KnowledgeAssetsLifecycle contract not deployed on this chain.',
    { cause },
  );
}
