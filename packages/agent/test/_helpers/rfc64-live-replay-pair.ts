// SPDX-License-Identifier: Apache-2.0
import { multiaddr } from '@multiformats/multiaddr';
import { expect, onTestFinished, vi } from 'vitest';
import type { DKGAgent } from '../../src/index.js';
import { createRfc64RolloutAgentHarness, rfc64RolloutActivation } from './rfc64-rollout-agent-harness.js';

export async function liveReplayPair({
  responderActivation = rfc64RolloutActivation('catalog'),
  requesterActivation = rfc64RolloutActivation('catalog'),
  beforeRestart,
}: {
  responderActivation?: ReturnType<typeof rfc64RolloutActivation>;
  requesterActivation?: ReturnType<typeof rfc64RolloutActivation>;
  beforeRestart?: (previous: DKGAgent, requester: DKGAgent) => void;
} = {}) {
  const { startAgent, stopAgent, cleanup } = createRfc64RolloutAgentHarness();
  const nodes: DKGAgent['node']['libp2p'][] = [];
  onTestFinished(async () => {
    try {
      await cleanup();
      for (const node of nodes) expect(node.status).toBe('stopped');
    } finally { vi.restoreAllMocks(); }
  });
  const requester = await startAgent({ name: 'replay-requester', activation: requesterActivation });
  if (beforeRestart) {
    const previous = await startAgent({ name: 'previous-responder', activation: responderActivation });
    beforeRestart(previous, requester);
    await stopAgent(previous);
  }
  const responder = await startAgent({ name: 'replay-responder', activation: responderActivation });
  for (const agent of [responder, requester]) {
    nodes.push(agent.node.libp2p);
    vi.spyOn(agent.networkAdmissionCoordinator, 'isAcceptedPeer').mockReturnValue(true);
    vi.spyOn(agent.networkAdmissionCoordinator, 'isRejectedPeer').mockReturnValue(false);
  }
  // Keep the first connection under the scenario's control.
  async function connect() {
    const address = responder.multiaddrs.find(value => value.includes('/tcp/'));
    if (!address) throw new Error('missing loopback address');
    await requester.node.libp2p.dial(multiaddr(address));
  }
  return { requester, responder, connect };
}
