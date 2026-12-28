// SPDX-License-Identifier: Apache-2.0

/**
 * When a chain endpoint is asked again for something it does not show yet, in
 * milliseconds after its first answer. A node hears of a publish from the
 * network while its own endpoints can still be up to about two seconds behind.
 */
export const LOOK_AGAIN_AFTER_MS: readonly number[] = [500, 1_000, 2_000];
/** Above either limit a message is not looked up again here. */
export const LOOK_AGAIN_MAX_WAITING = 32;
/** Of these, the places one sender can take, so that it cannot keep the others out. */
export const LOOK_AGAIN_MAX_WAITING_PER_SENDER = 4;
export const LOOK_AGAIN_MAX_WAITING_BYTES = 16 * 1024 * 1024;

export interface LookAgainRequest<Answer> {
  /** Names the message: while it waits, the same one is not taken a second time. */
  readonly key: string;
  /** Who sent it. Messages without a sender share the places of one. */
  readonly sender: string | undefined;
  /** What the waiting message holds in memory. */
  readonly bytes: number;
  /** The answer of the first look, which has just come. */
  readonly answer: Answer;
  readonly notYet: (answer: Answer) => boolean;
  /** The signal ends a look that still waits for its answer when nobody needs it any more. */
  readonly look: (signal: AbortSignal) => Promise<Answer>;
}

/** Repeats a look a few times within two seconds. Between two looks it holds nothing but the message. */
export class LookAgain {
  readonly #waiting = new Map<string, { sender: string | undefined; bytes: number; done: Promise<unknown> }>();
  readonly #wake = new Set<() => void>();
  readonly #closing = new AbortController();
  #waitingBytes = 0;

  get size(): number {
    return this.#waiting.size;
  }

  has(key: string): boolean {
    return this.#waiting.has(key);
  }

  /** The first answer that is not "not yet", or else the last one. Without room it is the given answer. */
  async until<Answer>(request: LookAgainRequest<Answer>): Promise<Answer> {
    const { key, sender, bytes, answer, notYet } = request;
    if (
      !notYet(answer)
      || this.#closed
      || this.#waiting.has(key)
      || this.#waiting.size >= LOOK_AGAIN_MAX_WAITING
      || this.#waitingOf(sender) >= LOOK_AGAIN_MAX_WAITING_PER_SENDER
      || this.#waitingBytes + bytes > LOOK_AGAIN_MAX_WAITING_BYTES
    ) return answer;
    const done = this.#repeat(request);
    this.#waiting.set(key, { sender, bytes, done });
    this.#waitingBytes += bytes;
    try {
      return await done;
    } finally {
      this.#waiting.delete(key);
      this.#waitingBytes -= bytes;
    }
  }

  /** Ends every wait without another look and tells running looks to end; resolves once they have. */
  async close(): Promise<void> {
    this.#closing.abort(new Error('No longer looking again'));
    for (const wake of this.#wake) wake();
    await Promise.allSettled([...this.#waiting.values()].map(({ done }) => done));
  }

  async #repeat<Answer>({ answer, notYet, look }: LookAgainRequest<Answer>): Promise<Answer> {
    const firstAnswerAt = Date.now();
    let latest = answer;
    for (const afterMs of LOOK_AGAIN_AFTER_MS) {
      await this.#pause(firstAnswerAt + afterMs - Date.now());
      if (this.#closed) break;
      try {
        latest = await look(this.#closing.signal);
      } catch (error) {
        if (!this.#closed) throw error;
      }
      if (this.#closed || !notYet(latest)) break;
    }
    return latest;
  }

  get #closed(): boolean {
    return this.#closing.signal.aborted;
  }

  #waitingOf(sender: string | undefined): number {
    let count = 0;
    for (const waiting of this.#waiting.values()) if (waiting.sender === sender) count += 1;
    return count;
  }

  #pause(delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      const end = (): void => {
        clearTimeout(timer);
        this.#wake.delete(end);
        resolve();
      };
      const timer = setTimeout(end, Math.max(0, delayMs));
      timer.unref?.();
      this.#wake.add(end);
    });
  }
}
