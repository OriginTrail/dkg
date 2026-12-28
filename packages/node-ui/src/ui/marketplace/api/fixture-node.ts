// The fixture node with a memory: the sample answers of fixtures.ts, and on
// top of them what the pages' simulated actions changed since it started (a
// service added or paused, a plan changed, a key made). The fixture server
// (fixture-server.ts) keeps one for the dev server; a test makes its own.
// Nothing here reaches a node or a chain.
import { FIXTURE_SCENARIOS, fixtureAnswer, type FixtureAnswer, type FixtureRequest, type FixtureScenario } from './fixtures.js';
import { pendingAnswer, restartNode, type FixtureMemory, freshMemory } from './fixture-pending.js';
import { sampleWalletSend } from './fixture-buyer.js';
import { LOCAL_INTEGRATIONS } from './fixture-overlays.js';
import type { SampleWalletSend } from './pending-types.js';

export interface FixtureWrite { method: string; path: string; body: unknown }

export interface FixtureNode {
  readonly scenario: FixtureScenario;
  /** Answer as another scenario from now on; what was simulated is forgotten. */
  setScenario(scenario: FixtureScenario): void;
  /** Forget what was simulated. */
  reset(): void;
  /** The node's answer to one request under /api/marketplace, or null for any other path. */
  answer(req: FixtureRequest, nowMs?: number): FixtureAnswer | null;
  /** A transaction the sample browser wallet sends, carried out on the fixture's chain; null for an account it does not own. */
  walletSend(send: SampleWalletSend): { txHash: string; landed: boolean } | null;
  /** Restart, simulated: what writes saved to the node config applies, as a node reads its config when it starts. */
  restart(nowMs?: number): void;
  /** Every write it took, in order. */
  readonly writes: readonly FixtureWrite[];
}

export const isFixtureScenario = (s: unknown): s is FixtureScenario => (FIXTURE_SCENARIOS as readonly unknown[]).includes(s);

/**
 * A fixture node in `scenario`. With `extras`, as the dev server runs it, the running epoch also holds a
 * knowledge budget (a saved query), so the click-through shows one; tests start from the bare sample.
 */
export function createFixtureNode(scenario: FixtureScenario = 'active', { extras = false }: { extras?: boolean } = {}): FixtureNode {
  let current = scenario;
  let memory: FixtureMemory = freshMemory(extras);
  const writes: FixtureWrite[] = [];
  return {
    get scenario() { return current; },
    setScenario(s) { current = s; memory = freshMemory(extras); writes.length = 0; },
    reset() { memory = freshMemory(extras); writes.length = 0; },
    get writes() { return writes; },
    walletSend(send) { return sampleWalletSend(memory.buyer, send); },
    restart(nowMs = Date.now()) { restartNode(current, memory, nowMs); },
    answer(req, nowMs = Date.now()) {
      const url = new URL(req.url, 'http://fixture.localhost');
      if (!url.pathname.startsWith('/api/marketplace')) return null;
      const method = req.method.toUpperCase();
      if (method !== 'GET') writes.push({ method, path: url.pathname, body: req.body });
      return pendingAnswer(current, memory, req, nowMs) ?? fixtureAnswer(current, req, nowMs);
    },
  };
}

/** A `fetch` that answers /api/marketplace from `node`, for tests: the node keeps what each write changed. */
export function fixtureNodeFetch(node: FixtureNode, nowMs?: number): typeof fetch {
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    // The node's local agent integrations, as the dev server answers them.
    if (new URL(url, 'http://fixture.localhost').pathname === '/api/local-agent-integrations') {
      return new Response(JSON.stringify({ integrations: LOCAL_INTEGRATIONS }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    // The sample browser wallet's transactions, and a restart, as the dev server's /api/__fixture takes them.
    if (new URL(url, 'http://fixture.localhost').pathname === '/api/__fixture' && body?.walletSend) {
      return new Response(JSON.stringify({ walletSend: node.walletSend(body.walletSend as SampleWalletSend) }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    if (new URL(url, 'http://fixture.localhost').pathname === '/api/__fixture' && body?.restart === true) {
      node.restart(nowMs);
      return new Response(JSON.stringify({ restarted: true }), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    const answer = node.answer({ method: init?.method ?? 'GET', url, headers, body }, nowMs);
    if (!answer) return new Response(JSON.stringify({ error: 'Not found' }), { status: 404 });
    return new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json', ...answer.headers } });
  }) as typeof fetch;
}

/** A `fetch` that answers /api/marketplace from a fresh fixture node in `scenario`, for tests. */
export function fixtureFetch(scenario: FixtureScenario, nowMs?: number): typeof fetch {
  return fixtureNodeFetch(createFixtureNode(scenario), nowMs);
}
