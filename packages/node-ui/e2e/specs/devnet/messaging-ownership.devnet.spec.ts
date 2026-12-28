import { test, expect } from '../../fixtures/base.js';
import { devnetApiFetch, waitForDevnetStatus, requireDevnetNode } from '../../helpers/devnet.js';
import { nodeAsSeenBy } from '../../helpers/devnet-publish.js';
import { PRIMARY_CG } from '../../helpers/real-node.js';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await requireDevnetNode(test, 1);
  await waitForDevnetStatus(1);
});

test.describe('Inter-node messaging (devnet API)', () => {
  test('node2 answers its status', async () => {
    await requireDevnetNode(test, 2);
    await waitForDevnetStatus(2);
    const res = await devnetApiFetch('/api/status', { nodeNum: 2 });
    expect(res.ok).toBe(true);
  });

  test('agents endpoint of node1 lists node2 as connected', async () => {
    await requireDevnetNode(test, 2);
    // The list always holds node1 itself, so only the other node says anything about the mesh.
    await expect.poll(() => nodeAsSeenBy(1, 2), {
      message: 'node2 in the agent list of node1', timeout: 60_000, intervals: [1000, 2000],
    }).toBe('connected');
  });

  test('memory sessions endpoint responds (messaging persistence surface)', async () => {
    const res = await devnetApiFetch('/api/memory/sessions?limit=5');
    expect(res.status).toBe(200);
    const json = (await res.json()) as { sessions?: unknown };
    expect(Array.isArray(json.sessions), 'the answer has a list of sessions').toBe(true);
  });
});

test.describe('Participants (devnet API)', () => {
  test('participants list of the devnet graph is readable', async () => {
    const res = await devnetApiFetch(`/api/context-graph/${encodeURIComponent(PRIMARY_CG)}/participants`);
    expect(res.status).toBe(200);
    const json = (await res.json()) as { contextGraphId?: string; allowedAgents?: unknown };
    expect(json.contextGraphId).toBe(PRIMARY_CG);
    expect(Array.isArray(json.allowedAgents), 'the answer has a list of agents').toBe(true);
  });
});
