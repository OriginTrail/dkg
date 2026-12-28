import { vi } from 'vitest';
import type { DKGAgent } from '../../src/index.js';
import type { SyncOnConnectTestAgent } from './sync-on-connect-test-fixture.js';

type Transfer = OmitThisParameter<DKGAgent['trySelectedSwmRetryFromPeer']>;

/** Replace only the transfer prepared at the scheduler boundary. */
export function stubSelectedSwmRetry(agent: SyncOnConnectTestAgent | DKGAgent) {
  const transfer = vi.fn<Transfer>();
  Reflect.set(agent, 'prepareSelectedSwmRetry', (...args: Parameters<Transfer>) => ({
    targets: args[3]?.targets ?? [{ contextGraphId: 'selected-cg', lane: 'selected-public' }],
    execute: () => transfer(...args),
  }));
  return transfer;
}
