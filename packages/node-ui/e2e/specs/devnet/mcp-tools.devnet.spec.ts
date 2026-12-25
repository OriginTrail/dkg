import { test, expect } from '../../fixtures/base.js';
import { devnetApiFetch, waitForDevnetStatus, requireDevnetNode } from '../../helpers/devnet.js';
import { listContextGraphs, VM_SEED_SUBJECT_PREFIX } from '../../helpers/devnet-publish.js';
import { PRIMARY_CG } from '../../helpers/real-node.js';

test.describe.configure({ mode: 'serial' });

test.beforeAll(async () => {
  await requireDevnetNode(test, 1);
  await waitForDevnetStatus(1);
});

// The HTTP routes that tools and agents build on. No MCP server is started here.
test.describe('Node API routes used by tools (devnet smoke)', () => {
  test('daemon status endpoint is healthy', async () => {
    const res = await devnetApiFetch('/api/status');
    expect(res.ok).toBe(true);
    const json = (await res.json()) as { version?: string; identityId?: string };
    expect(json.version).toBeTruthy();
  });

  test('agent identity endpoint returns address', async () => {
    const res = await devnetApiFetch('/api/agent/identity');
    expect(res.ok).toBe(true);
    const json = (await res.json()) as { agentAddress?: string };
    expect(json.agentAddress).toMatch(/^0x[a-fA-F0-9]{40}$/);
  });

  test('Context Graph list contains the devnet graph', async () => {
    expect((await listContextGraphs(1)).map((cg) => cg.id)).toContain(PRIMARY_CG);
  });

  test('SPARQL query endpoint finds the seeded entity in the devnet graph', async () => {
    // global-setup publishes one entity under this prefix into the graph.
    const res = await devnetApiFetch('/api/query', {
      method: 'POST',
      body: JSON.stringify({
        sparql: `SELECT ?s ?o WHERE { GRAPH ?g { ?s <http://www.w3.org/2000/01/rdf-schema#label> ?o } FILTER(STRSTARTS(STR(?s), "${VM_SEED_SUBJECT_PREFIX}")) } LIMIT 5`,
        contextGraphId: PRIMARY_CG,
      }),
    });
    expect(res.ok, `query failed: ${res.status}`).toBe(true);
    const json = (await res.json()) as { result?: { bindings?: Array<{ s?: unknown }> } };
    expect(json.result?.bindings?.length ?? 0, 'bindings of the seeded entity').toBeGreaterThan(0);
    expect(JSON.stringify(json.result!.bindings![0]!.s)).toContain(VM_SEED_SUBJECT_PREFIX);
  });

  test('node log endpoint returns lines of the daemon log', async () => {
    const res = await devnetApiFetch('/api/node-log?lines=5');
    expect(res.status).toBe(200);
    const json = (await res.json()) as { lines?: string[] };
    expect((json.lines ?? []).filter((line) => line.trim()).length, 'log lines').toBeGreaterThan(0);
  });
});
