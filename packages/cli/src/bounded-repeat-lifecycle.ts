// SPDX-License-Identifier: Apache-2.0
export interface RepeatTimers {
  set(callback: () => void, delayMs: number): unknown;
  clear(handle: unknown): void;
}

export function createUnrefRepeatTimers(): RepeatTimers {
  return {
    set(callback, delayMs) { const timer = setTimeout(callback, delayMs); timer.unref?.(); return timer; },
    clear(handle) { clearTimeout(handle as ReturnType<typeof setTimeout>); },
  };
}

/** Timer, attempt bound and retirement shared by readiness schedulers; policy stays with callers. */
export class BoundedRepeatLifecycle {
  readonly #startedAt = Date.now();
  #timer: unknown;
  #dueAt = 0;
  #ended = false;
  #attempts = 0;
  constructor(private readonly delays: readonly number[], private readonly timers: RepeatTimers,
    private readonly onEnd: () => void, private readonly windowMs = Infinity) {}
  get ended(): boolean { return this.#ended; }
  get attempts(): number { return this.#attempts; }
  get armed(): boolean { return this.#timer !== undefined; }
  beginAttempt(): boolean {
    if (this.#ended) return false;
    this.#attempts += 1;
    return true;
  }
  arm(callback: () => void, immediate = false): boolean {
    const delay = this.delays[this.#attempts];
    if (this.#ended || delay === undefined || Date.now() - this.#startedAt + delay > this.windowMs) return false;
    this.takeArmed();
    this.#set(callback, immediate ? 0 : delay);
    return true;
  }
  /** Arm again what `takeArmed` took, for the time it had left, and at least `minDelayMs`. */
  rearm(callback: () => void, minDelayMs: number): boolean {
    if (this.#ended) return false;
    this.takeArmed();
    this.#set(callback, Math.max(minDelayMs, this.#dueAt - Date.now()));
    return true;
  }
  #set(callback: () => void, delayMs: number): void {
    this.#dueAt = Date.now() + delayMs;
    this.#timer = this.timers.set(() => {
      this.#timer = undefined;
      if (!this.#ended) callback();
    }, delayMs);
  }
  takeArmed(): boolean {
    if (this.#ended || this.#timer === undefined) return false;
    this.timers.clear(this.#timer);
    this.#timer = undefined;
    return true;
  }
  cancel(): void {
    if (this.#ended) return;
    this.takeArmed();
    this.#ended = true;
    this.onEnd();
  }
}
