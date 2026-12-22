// SPDX-License-Identifier: Apache-2.0
import type { CatchupSlots } from './catchup-straggler-settle.js';

export type WavePlan = {
  peers: string[];
  admission: 'wait' | 'refill' | 'prefix';
};

// Yield to the worker for a proof decision before admitting another authority.
// Initial and continuation waves must queue even when every slot is occupied.
export function* catchupWalkWaves(slots: CatchupSlots, peers: readonly string[],
  sizes: readonly number[], mode: 'initial' | 'retry' | 'continuation',
  isAuthority: (peerId: string) => boolean): Generator<WavePlan> {
  let cursor = 0;
  let end = 0;
  for (const size of sizes) {
    end += size;
    while (cursor < end) {
      if (mode === 'retry' && !slots.available) return;
      const candidates = peers.slice(cursor, end);
      const admission = mode !== 'retry' ? 'wait' : candidates.some(isAuthority) ? 'prefix' : 'refill';
      const batch = admission === 'prefix' ? candidates.slice(0, slots.available) : candidates;
      cursor += batch.length;
      yield { peers: batch, admission };
    }
  }
}
