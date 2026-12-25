/**
 * Context graphs on the devnet's core nodes: listed on each of them, writable, and shown by the UI.
 */
import { test, expect } from '../../fixtures/base.js';
import { waitForDevnetStatus, devnetApiFetch, requireDevnetNode } from '../../helpers/devnet.js';
import { buildTestQuads, createWmAssertion, waitForContextGraph } from '../../helpers/devnet-publish.js';
import { PRIMARY_CG } from '../../helpers/real-node.js';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await requireDevnetNode(test, 1);
  await waitForDevnetStatus(1);
});

async function nodeRole(nodeNum: number): Promise<string> {
  const res = await devnetApiFetch('/api/status', { nodeNum });
  const json = (await res.json()) as { nodeRole?: string };
  return json.nodeRole ?? 'unknown';
}

test.describe('CG variants — core nodes', () => {
  test('node1 and node2 both list the devnet graph', async () => {
    // node2 is part of every multi-node devnet, so a node2 that is down fails here. The system
    // graphs are always listed, so only a graph of the devnet's own says anything.
    await requireDevnetNode(test, 2);
    await waitForDevnetStatus(2);
    await waitForContextGraph(PRIMARY_CG, 1, 30_000);
    await waitForContextGraph(PRIMARY_CG, 2, 60_000);
  });

  test('core node (node1) can create WM assertion', async () => {
    const stamp = Date.now();
    const res = await createWmAssertion({
      contextGraphId: PRIMARY_CG,
      name: `e2e-core-wm-${stamp}`,
      quads: buildTestQuads(PRIMARY_CG, stamp, `Core WM ${stamp}`),
      nodeNum: 1,
    });
    expect(res.ok, `WM create failed: ${res.status} ${res.body}`).toBe(true);
  });

  test('node1 reports that it is a core node', async () => {
    // scripts/devnet.sh always starts node1 as a core node.
    expect(await nodeRole(1)).toBe('core');
  });
});

test.describe('CG variants — UI visibility across nodes', () => {
  test('UI pointed at node1 lists the devnet graph', async ({ shell, leftPanel }) => {
    await shell.goto();
    await expect.poll(() => leftPanel.getProjectNames(), {
      message: 'context graphs in the left panel', timeout: 20_000,
    }).toContainEqual(expect.stringContaining(PRIMARY_CG));
  });
});
