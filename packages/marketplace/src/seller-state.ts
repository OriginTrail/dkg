// SPDX-License-Identifier: Apache-2.0

/**
 * What the operator set of each of the seller's offerings (OT-RFC-27), which its offer job keeps beside the seller's
 * prices (`seller-offering-states.json`), so a restart keeps it:
 *   - paused: new calls are refused and quotes say it is unavailable, while its offer stays listed and the offer job
 *     keeps it as it keeps any other, extended before it ends;
 *   - withdrawn: as paused, and the offer job publishes its offer once more, marked withdrawn, and lists it no more,
 *     though the settings still name it.
 * Resuming an offering clears both. A file that is empty or not states, as a power loss during a write can leave it,
 * is moved aside and logged, and every offering serves; one it cannot read at all fails the load.
 */
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import { KeyedLock, setAside, writeDurably } from './journal.js';

/** What the operator set of one offering. */
export interface OfferingState {
  paused?: true;
  withdrawn?: true;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The states a file holds, by service id; `null` when it holds anything else. */
function statesFrom(text: string): Record<string, OfferingState> | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(parsed)) return null;
  for (const state of Object.values(parsed)) {
    if (!isRecord(state) || Object.entries(state).some(([k, v]) => !['paused', 'withdrawn'].includes(k) || v !== true)) return null;
  }
  return parsed as Record<string, OfferingState>;
}

export class OfferingStates {
  private states: Record<string, OfferingState> = {};
  private readonly lock = new KeyedLock();

  constructor(private readonly dir: string, private readonly log?: (message: string) => void) {}

  get file(): string {
    return join(this.dir, 'seller-offering-states.json');
  }

  /** Read the states kept. Call once before serving. */
  async load(): Promise<void> {
    let text: string;
    try {
      text = await readFile(this.file, 'utf8');
    } catch (err) {
      if ((err as { code?: string }).code !== 'ENOENT') throw err;
      return;
    }
    const states = statesFrom(text);
    if (states) {
      this.states = states;
      return;
    }
    const aside = await setAside(this.file);
    this.log?.(`[marketplace] the seller's offering states ${this.file} could not be read; it was moved to ${aside}, and every offering serves`);
  }

  /** What the operator set of the offering; nothing for one that serves as its settings say. */
  of(serviceId: string): OfferingState {
    return { ...this.states[serviceId.toLowerCase()] };
  }

  /** Whether the offering serves new calls: neither paused nor withdrawn. */
  serves(serviceId: string): boolean {
    const state = this.states[serviceId.toLowerCase()];
    return !state?.paused && !state?.withdrawn;
  }

  /** Whether the offering is withdrawn, which its offer says. */
  withdrawn(serviceId: string): boolean {
    return this.states[serviceId.toLowerCase()]?.withdrawn === true;
  }

  /** Keep what the operator set of the offering: written beside the file, synced, then renamed over it. */
  async set(serviceId: string, state: OfferingState): Promise<void> {
    await this.change(serviceId, () => state);
  }

  /**
   * Change what the operator set of the offering from what it is when its turn comes, as `set` keeps it: changes take
   * turns, so one never undoes another made meanwhile. Returns what it kept.
   */
  async change(serviceId: string, apply: (state: OfferingState) => OfferingState): Promise<OfferingState> {
    return this.lock.run('states', async () => {
      const id = serviceId.toLowerCase();
      const { [id]: before, ...others } = this.states;
      const state = apply({ ...before });
      const states = Object.keys(state).length > 0 ? { ...others, [id]: { ...state } } : others;
      await writeDurably(this.file, `${JSON.stringify(states, null, 2)}\n`);
      this.states = states;
      return { ...state };
    });
  }
}
