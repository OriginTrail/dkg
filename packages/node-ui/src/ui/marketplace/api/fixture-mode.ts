// Whether these pages run on the fixture node (fixture-node/vite.config.ts),
// which answers every request from sample data and takes every write. On a
// node, the client sends what the node takes today (client.ts): reads, dry
// runs, writes to the routes it has and the gateway's calls; a write to a
// route it does not have yet waits for the PR that adds that route.

declare global {
  interface Window {
    /** Set by the fixture node's page, never by a node. */
    __DKG_MARKETPLACE_FIXTURE__?: boolean;
  }
}

export function onFixtureNode(): boolean {
  try {
    return typeof window !== 'undefined' && window.__DKG_MARKETPLACE_FIXTURE__ === true;
  } catch {
    return false;
  }
}

/** A request that only reads: every GET, and a dry run, which the node answers without sending anything. */
export function onlyReads(method: string, path: string): boolean {
  return method.toUpperCase() === 'GET' || (path.split('?')[0] ?? '').endsWith('/preview');
}

/** The browser wallet the fixture node lets a page connect, which owns a sample account. Never a real wallet. */
export const SAMPLE_OWNER = `0x${'c7'.repeat(20)}`;
