import { describe, expect, it, vi } from 'vitest';
import { DKGAgent } from '../src/dkg-agent.js';

const OWN = `0x${'11'.repeat(20)}`;
const OTHER = `0x${'22'.repeat(20)}`;

/** The agent's own methods over a publisher that only records what it is asked. */
function agentWithRecorder() {
  const publisher = {
    assertionReopenEmpty: vi.fn(async () => ({ outcome: 'reopened' })),
    assertionPullFrom: vi.fn(async () => ({ outcome: 'pulled' })),
    assertionDiscard: vi.fn(async () => undefined),
  };
  const agent = Object.create(DKGAgent.prototype) as DKGAgent;
  Object.assign(agent, { defaultAgentAddress: OWN, publisher });
  return { agent, publisher };
}

describe('the agent reopens, pulls and discards a draft for the right author', () => {
  it('reopens a published asset as an empty draft of its own agent', async () => {
    const { agent, publisher } = agentWithRecorder();
    await expect(agent.assertion.reopenEmpty('offers', 'offer-1')).resolves.toEqual({ outcome: 'reopened' });
    expect(publisher.assertionReopenEmpty).toHaveBeenCalledExactlyOnceWith('offers', 'offer-1', OWN);
  });

  it('pulls and discards for its own agent, or for the one it is given', async () => {
    const { agent, publisher } = agentWithRecorder();
    await agent.assertion.pullFrom('offers', 'offer-1', 'vm', { onConflict: 'replace' });
    await agent.assertion.pullFrom('offers', 'offer-1', 'swm', { agentAddress: OTHER });
    expect(publisher.assertionPullFrom.mock.calls).toEqual([
      ['offers', 'offer-1', OWN, 'vm', { onConflict: 'replace' }],
      ['offers', 'offer-1', OTHER, 'swm', {}],
    ]);
    await agent.assertion.discard('offers', 'offer-1');
    await agent.assertion.discard('offers', 'offer-1', { agentAddress: OTHER, subGraphName: 'old' });
    expect(publisher.assertionDiscard.mock.calls).toEqual([
      ['offers', 'offer-1', OWN, undefined],
      ['offers', 'offer-1', OTHER, 'old'],
    ]);
  });
});
