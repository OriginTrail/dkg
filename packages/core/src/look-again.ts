// SPDX-License-Identifier: Apache-2.0

/**
 * When a chain endpoint is asked again for something it does not show yet, in
 * milliseconds after its first answer. A node hears of a publish from the
 * network while its own endpoints can still be up to about two seconds behind.
 */
export const LOOK_AGAIN_AFTER_MS: readonly number[] = [500, 1_000, 2_000];
/** Above either limit a message is not looked up again here. */
export const LOOK_AGAIN_MAX_WAITING = 32;
export const LOOK_AGAIN_MAX_WAITING_BYTES = 16 * 1024 * 1024;

export interface LookAgainRequest<Answer> {
  /** Names the message: while it waits, the same one is not taken a second time. */
  readonly key: string;
  /** What the waiting message holds in memory. */
  readonly bytes: number;
  /** The answer of the first look, which has just come. */
  readonly answer: Answer;
  readonly notYet: (answer: Answer) => boolean;
  readonly look: () => Promise<Answer>;
}

/** Repeats a look a few times within two seconds. Between two looks it holds nothing but the message. */
export class LookAgain {
  readonly #waiting = new Map<string, { bytes: number; done: Promise<unknown> }>();
  readonly #wake = new Set<() => void>();
  #waitingBytes = 0;
  #closed = false;

  get size(): number {
    return this.#waiting.size;
  }

  has(key: string): boolean {
    return this.#waiting.has(key);
  }

  /** The first answer that is not "not yet", or else the last one. Without room it is the given answer. */
  async until<Answer>(request: LookAgainRequest<Answer>): Promise<Answer> {
    const { key, bytes, answer, notYet } = request;
    if (
      !notYet(answer)
      || this.#closed
      || this.#waiting.has(key)
      || this.#waiting.size >= LOOK_AGAIN_MAX_WAITING
      || this.#waitingBytes + bytes > LOOK_AGAIN_MAX_WAITING_BYTES
    ) return answer;
    const done = this.#repeat(request);
    this.#waiting.set(key, { bytes, done });
    this.#waitingBytes += bytes;
    try {
      return await done;
    } finally {
      this.#waiting.delete(key);
      this.#waitingBytes -= bytes;
    }
  }

  /** Ends every wait without another look; resolves once the looks that already run are done. */
  async close(): Promise<void> {
    this.#closed = true;
    for (const wake of this.#wake) wake();
    await Promise.allSettled([...this.#waiting.values()].map(({ done }) => done));
  }

  async #repeat<Answer>({ answer, notYet, look }: LookAgainRequest<Answer>): Promise<Answer> {
    const firstAnswerAt = Date.now();
    let latest = answer;
    for (const afterMs of LOOK_AGAIN_AFTER_MS) {
      await this.#pause(firstAnswerAt + afterMs - Date.now());
      if (this.#closed) break;
      latest = await look();
      if (this.#closed || !notYet(latest)) break;
    }
    return latest;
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
