// SPDX-License-Identifier: Apache-2.0
import { drainsWithin } from './keyed-persist-scheduler.js';

type RetirementDomain = 'graph' | 'membership' | 'subscription';
const domains: readonly RetirementDomain[] = ['graph', 'membership', 'subscription'];

/** Owns physical retirement and timeout quarantine, not producer scheduling.
 * Producers close admission synchronously in their existing dependency order.
 * A timed-out instance remains quarantined until a later stop successfully
 * drains that domain, even if its physical promise has meanwhile settled.
 */
export class BackgroundWorkRetirement {
  private readonly retirements = new Map<RetirementDomain, Promise<void>>();
  private readonly quarantines = new Map<RetirementDomain, () => Error>();

  pending(domain: RetirementDomain): Promise<void> | undefined {
    return this.retirements.get(domain);
  }

  status(domain: RetirementDomain): { pending: boolean; quarantined: boolean } {
    return { pending: this.retirements.has(domain), quarantined: this.quarantines.has(domain) };
  }

  /** Join a prior attempt before releasing resources captured by this attempt. */
  retire(domain: RetirementDomain, drains: readonly Promise<unknown>[], afterDrain: () => Promise<void>): Promise<void> {
    const prior = this.retirements.get(domain);
    let retirement!: Promise<void>;
    retirement = Promise.allSettled(prior ? [...drains, prior] : drains).then(async () => {
      await afterDrain();
      if (this.retirements.get(domain) === retirement) this.retirements.delete(domain);
    });
    this.retirements.set(domain, retirement);
    return retirement;
  }

  async drainWithTimeout(domain: RetirementDomain, drain: Promise<unknown>, timeoutMs: number,
    timeoutError: () => Error, onTimeout: () => void): Promise<void> {
    if (!await drainsWithin(drain, timeoutMs)) {
      this.quarantines.set(domain, timeoutError);
      onTimeout();
      throw timeoutError();
    }
    this.quarantines.delete(domain);
  }

  /** Successful retry retirement is required before a same-object restart. */
  assertCanReopen(): void {
    for (const domain of domains) {
      const error = this.quarantines.get(domain);
      if (error) throw error();
    }
  }
}

const owners = new WeakMap<object, BackgroundWorkRetirement>();
export function backgroundWorkRetirementOf(owner: object): BackgroundWorkRetirement {
  let retirement = owners.get(owner);
  if (!retirement) { retirement = new BackgroundWorkRetirement(); owners.set(owner, retirement); }
  return retirement;
}
