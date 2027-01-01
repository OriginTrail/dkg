// SPDX-License-Identifier: Apache-2.0

import type { RpcRequestAdmissionPriority } from './rpc-request-transport.js';

interface Waiter {
  readonly admissionPriority?: RpcRequestAdmissionPriority;
  readonly enqueuedAtMs: number;
}

export class RpcFifoLanes<T extends Waiter> {
  protected readonly authority: T[] = [];
  protected readonly ordinary: T[] = [];
  get firstAuthority(): T | undefined { return this.authority[0]; }
  get firstOrdinary(): T | undefined { return this.ordinary[0]; }

  get length(): number { return this.authority.length + this.ordinary.length; }

  enqueue(waiter: T): void {
    (waiter.admissionPriority === 'authority' ? this.authority : this.ordinary).push(waiter);
  }

  remove(waiter: T): boolean {
    const lane = waiter.admissionPriority === 'authority' ? this.authority : this.ordinary;
    const index = lane.indexOf(waiter);
    if (index < 0) return false;
    lane.splice(index, 1);
    return true;
  }

}

/** Background selection, fairness and startup eligibility. */
export class BackgroundRpcQueue<T extends Waiter> extends RpcFifoLanes<T> {
  #authorityPasses = 0;

  constructor(private readonly notBeforeMs: number, private readonly graceMs: number,
    private readonly maxAuthorityPasses: number) { super(); }

  firstAwaited(): T | undefined {
    return this.ordinary.find(waiter => waiter.admissionPriority === 'awaited');
  }

  private agedOrdinary(now: number): T | undefined {
    const first = this.ordinary[0];
    return now >= this.notBeforeMs && first !== undefined && now - first.enqueuedAtMs >= this.graceMs
      ? first : undefined;
  }

  next(now: number): T | undefined {
    if (this.authority.length === 0) return now >= this.notBeforeMs ? this.ordinary[0] : undefined;
    return this.#authorityPasses >= this.maxAuthorityPasses
      ? this.agedOrdinary(now) ?? this.authority[0] : this.authority[0];
  }

  hasAged(now: number): boolean {
    const authority = this.authority[0];
    return (authority !== undefined && now - authority.enqueuedAtMs >= this.graceMs)
      || this.agedOrdinary(now) !== undefined;
  }

  admitted(authority: boolean, now: number): void {
    this.#authorityPasses = authority && this.agedOrdinary(now) !== undefined
      ? this.#authorityPasses + 1 : 0;
  }

  startupDelay(now: number): number {
    return this.authority.length > 0 ? 0 : this.notBeforeMs - now;
  }
}
