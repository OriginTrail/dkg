// Whether these pages run on the fixture node (fixture-node/vite.config.ts),
// which answers every request from sample data. This build of the
// marketplace pages only simulates what would spend, sign, publish or
// change the node's settings: such a request is sent only to the fixture
// node, and refused here, before anything is sent, on any other node.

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

/** The error code of a write this build refused to send. */
export const SIMULATED_ONLY = 'SimulatedOnly';

/** The browser wallet the fixture node lets a page connect, which owns a sample account. Never a real wallet. */
export const SAMPLE_OWNER = `0x${'c7'.repeat(20)}`;
