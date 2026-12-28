/**
 * Extended inter-node connection soak, and the participants of a private graph.
 */
import { test, expect } from '../../fixtures/base.js';
import {
  devnetApiFetch,
  waitForDevnetStatus,
  requireDevnetNode,
} from '../../helpers/devnet.js';
import { addParticipant, nodeAsSeenBy, registerAgent } from '../../helpers/devnet-publish.js';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await requireDevnetNode(test, 1);
  await waitForDevnetStatus(1);
});

test.describe('Prolonged inter-node messaging soak', () => {
  test('node1 lists node2 as connected in every read for 30 s', async () => {
    // A wait of up to 60 s, then the 30 s of reads.
    test.setTimeout(150_000);
    await requireDevnetNode(test, 2);
    await expect.poll(() => nodeAsSeenBy(1, 2), {
      message: 'node2 in the agent list of node1', timeout: 60_000, intervals: [1000, 2000],
    }).toBe('connected');
    const seen: string[] = [];
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 2000));
      seen.push(await nodeAsSeenBy(1, 2));
    }
    expect(seen).toEqual(Array.from({ length: 15 }, () => 'connected'));
  });

  test('status endpoint stays healthy across nodes during soak', async () => {
    for (const nodeNum of [1, 2]) {
      await requireDevnetNode(test, nodeNum);
      const res = await devnetApiFetch('/api/status', { nodeNum });
      expect(res.ok).toBe(true);
    }
  });
});

test.describe('Participants of a private graph (API)', () => {
  test('its owner can add an agent, see it in the list, and remove it again', async () => {
    // More than the waits below add up to, so a slow run fails at the step it stopped at.
    test.setTimeout(180_000);
    await requireDevnetNode(test, 2);
    // A node tells the others about its main agent only, so node 1 knows the key of this one.
    const identity = await devnetApiFetch('/api/agent/identity', { nodeNum: 2 });
    expect(identity.status).toBe(200);
    const agent = (await identity.json()) as { agentAddress: string };
    expect(agent.agentAddress).toMatch(/^0x[a-fA-F0-9]{40}$/);

    const id = `participants-${Date.now()}`;
    const created = await devnetApiFetch('/api/context-graph/create', {
      method: 'POST',
      body: JSON.stringify({ id, name: id, accessPolicy: 1 }),
    });
    expect(created.ok, `create failed: ${created.status}`).toBe(true);

    const participants = async () => {
      const res = await devnetApiFetch(`/api/context-graph/${encodeURIComponent(id)}/participants`);
      expect(res.status).toBe(200);
      const { allowedAgents } = (await res.json()) as { allowedAgents: string[] };
      return allowedAgents.map((address) => address.toLowerCase());
    };
    const address = agent.agentAddress.toLowerCase();
    expect(await participants()).not.toContain(address);

    // Nobody can encrypt for an agent whose key node 1 doesn't have, so that one is refused.
    const second = await registerAgent(2, 'participant');
    expect(second.agentAddress).toMatch(/^0x[a-fA-F0-9]{40}$/);
    expect(second.authToken.length).toBeGreaterThan(0);
    const refused = await addParticipant(id, second.agentAddress);
    expect(refused.status).toBe(400);
    expect(await refused.text()).toContain('PRIVATE_RECIPIENT_NOT_READY');
    expect(await participants()).not.toContain(second.agentAddress.toLowerCase());

    // Right after the network's start node 2's announcement may still be on its way.
    await expect.poll(async () => {
      const added = await addParticipant(id, agent.agentAddress);
      return added.ok ? 'added' : `${added.status} ${await added.text()}`;
    }, { timeout: 90_000 }).toBe('added');
    await expect.poll(participants, { timeout: 15_000 }).toContain(address);

    const removed = await devnetApiFetch(`/api/context-graph/${encodeURIComponent(id)}/remove-participant`, {
      method: 'POST',
      body: JSON.stringify({ agentAddress: agent.agentAddress }),
    });
    expect(removed.ok, `remove failed: ${removed.status} ${await removed.clone().text()}`).toBe(true);
    await expect.poll(participants, { timeout: 15_000 }).not.toContain(address);
  });
});
