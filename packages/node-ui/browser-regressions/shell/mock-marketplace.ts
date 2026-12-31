import type { Page } from '@playwright/test';
import { onlyReads } from '../../src/ui/marketplace/api/fixture-mode.js';
import { fixtureNodeFetch, type FixtureNode } from '../../src/ui/marketplace/api/fixture-node.js';
import { mockQuietNode } from './mock-node.js';

/**
 * The quiet node with a marketplace: `node`, the sample node the marketplace's own tests use,
 * answers every `/api/marketplace` call and keeps what each write changed, also across a reload
 * of the page. The page itself isn't told that the node is a sample, so it sends only what it
 * sends to a real one.
 */
export async function mockMarketplaceNode(page: Page, node: FixtureNode): Promise<void> {
  await mockQuietNode(page);
  const answer = fixtureNodeFetch(node);
  // Added last, so it answers the marketplace's calls before the quiet node does.
  await page.route((url) => url.pathname.startsWith('/api/marketplace'), async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const res = await answer(`${url.pathname}${url.search}`, {
      method: request.method(), headers: request.headers(), body: request.postData() ?? undefined,
    });
    await route.fulfill({ status: res.status, contentType: 'application/json', body: await res.text() });
  });
  // The mock's `**/api/**` would also answer the UI's own modules under marketplace/api/.
  await page.route((url) => url.pathname.startsWith('/ui/'), (route) => route.continue());
}

/** The writes the node took that change something, as `POST /api/...`, in order: dry runs are left out. */
export function changesSentTo(node: FixtureNode): string[] {
  return node.writes.filter((w) => !onlyReads(w.method, w.path)).map((w) => `${w.method} ${w.path}`);
}
