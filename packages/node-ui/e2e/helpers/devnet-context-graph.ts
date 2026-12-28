import { expect } from '@playwright/test';
import { devnetApiFetch } from './devnet.js';
import { listContextGraphs } from './devnet-publish.js';

/** Local OPEN graph, owned by the devnet agent and visible through the browser's listing.
 * No chain registration. Unique callers isolate fixtures; devnet teardown removes them
 * because there is no context-graph definition deletion endpoint.
 */
export async function createVisibleDevnetContextGraph(id: string, name: string, nodeNum = 1): Promise<{ id: string; name: string }> {
  const createRes = await devnetApiFetch('/api/context-graph/create', {
    method: 'POST',
    nodeNum,
    body: JSON.stringify({ id, name, accessPolicy: 0 }),
  });
  if (!createRes.ok) {
    const body = await createRes.text().catch(() => '');
    throw new Error(`dedicated CG create failed: ${createRes.status} ${body}`);
  }

  // The daemon lists a CG only once it is persisted AND passes the caller-scoped
  // visibility filter (curator === this node's agent ⇒ `callerInvolved`). Poll
  // the SAME listing the browser reads so the first `shell.goto()` can't race
  // the create; if it never lists, fail HERE with a clear message instead of
  // surfacing later as a confusing `openProjectTab` timeout.
  //
  // CLEANUP: intentionally none. There is no CG-definition delete/drop route
  // (only `/api/context-graph/subscriptions` DELETE tears down subscriptions),
  // so an afterAll would have nothing to call. It's safe to leave the CG: it's
  // unique per run so it can't contaminate the shared seeded CG, and CI tears
  // the whole devnet down after the run.
  await expect(async () => {
    const list = await listContextGraphs(nodeNum);
    expect(
      list.some((c) => c.id === id),
      `dedicated CG ${id} not yet visible in the node's context-graph list`,
    ).toBe(true);
  }).toPass({ timeout: 30_000, intervals: [500, 1000, 2000] });

  return { id, name };
}
