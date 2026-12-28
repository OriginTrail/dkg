// The fixture node behind the dev server (fixture-node/vite.config.ts): it
// answers every request under /api, so the node UI runs with no node at all.
// The shell gets a quiet, connected node (as browser-regressions/shell's mock
// node gives it), the marketplace gets the fixture node with its memory, and
// /api/__fixture switches the scenario or forgets what was simulated. No
// request is passed on: nothing here reaches a node, a chain or the network.
import { FIXTURE_SCENARIOS } from './fixtures.js';
import { isFixtureScenario, type FixtureNode } from './fixture-node.js';
import { LOCAL_INTEGRATIONS } from './fixture-overlays.js';

/** The parts of Node's request and response this uses. */
export interface ServerRequest {
  method?: string;
  url?: string;
  headers: Record<string, string | string[] | undefined>;
  on(event: 'data', listener: (chunk: Uint8Array) => void): unknown;
  on(event: 'end', listener: () => void): unknown;
}
export interface ServerResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}

const SHELL_EMPTY = { contextGraphs: [], events: [], agents: [], notifications: [], peers: [], items: [], badgeCount: 0 };

function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  for (const [k, v] of Object.entries(headers)) res.setHeader(k, v);
  res.end(JSON.stringify(body));
}

function readBody(req: ServerRequest): Promise<unknown> {
  return new Promise((resolve) => {
    const chunks: Uint8Array[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const size = chunks.reduce((n, c) => n + c.length, 0);
      const all = new Uint8Array(size);
      let at = 0;
      for (const c of chunks) { all.set(c, at); at += c.length; }
      const text = new TextDecoder().decode(all);
      try { resolve(text ? JSON.parse(text) : undefined); } catch { resolve(undefined); }
    });
  });
}

/** What the shell reads besides the marketplace, answered as a quiet node that is connected. */
function shellAnswer(path: string, node: FixtureNode): unknown {
  const edge = node.scenario === 'edge';
  if (path === '/api/status') {
    return {
      name: edge ? 'fixture-edge-1' : 'fixture-core-1', peerId: 'fixture-node', networkName: 'testnet', nodeRole: edge ? 'edge' : 'core',
      uptimeMs: 3_600_000, connectedPeers: 14, connections: { direct: 14, relayed: 0 },
    };
  }
  if (path === '/api/agent/identity') {
    return { agentAddress: '0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0', agentDid: 'did:dkg:agent:0xa0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0a0', name: 'Fixture agent', peerId: 'fixture-node', nodeIdentityId: edge ? undefined : '12' };
  }
  if (path === '/api/local-agent-integrations') return { integrations: LOCAL_INTEGRATIONS };
  return SHELL_EMPTY;
}

/** The dev server's middleware: every /api request is answered here and never passed on. */
export function fixtureApi(node: FixtureNode, log: (line: string) => void = () => undefined) {
  return (req: ServerRequest, res: ServerResponse, next: () => void): void => {
    const url = new URL(req.url ?? '/', 'http://fixture.localhost');
    const path = url.pathname;
    if (!path.startsWith('/api/')) { next(); return; }
    const method = (req.method ?? 'GET').toUpperCase();
    const accept = String(req.headers.accept ?? '');
    if (path.endsWith('/events') || accept.includes('text/event-stream')) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/event-stream');
      res.end('');
      return;
    }
    void readBody(req).then((body) => {
      if (path === '/api/__fixture') {
        const asked = (body ?? {}) as { scenario?: unknown; reset?: unknown; restart?: unknown; walletSend?: { accountId?: unknown; purpose?: unknown } };
        const tx = asked.walletSend;
        if (method === 'POST' && tx && typeof tx.accountId === 'string' && (tx.purpose === 'service-spending' || tx.purpose === 'add-buyer')) {
          const sent = node.walletSend({ accountId: tx.accountId, purpose: tx.purpose });
          log(`[fixture node] sample wallet sent ${tx.purpose} for account ${tx.accountId} → ${sent?.landed ? 'landed' : 'refused'}`);
          send(res, 200, { walletSend: sent });
          return;
        }
        if (method === 'POST' && asked.restart === true) { node.restart(); log('[fixture node] restarted: saved settings applied'); }
        if (method === 'POST' && isFixtureScenario(asked.scenario)) { node.setScenario(asked.scenario); log(`[fixture node] scenario ${asked.scenario}`); }
        if (method === 'POST' && asked.reset === true) { node.reset(); log('[fixture node] forgot what was simulated'); }
        send(res, 200, { scenario: node.scenario, scenarios: FIXTURE_SCENARIOS, writes: node.writes.length });
        return;
      }
      if (path.startsWith('/api/marketplace')) {
        const headers: Record<string, string> = {};
        for (const [k, v] of Object.entries(req.headers)) if (typeof v === 'string') headers[k] = v;
        const answer = node.answer({ method, url: `${path}${url.search}`, headers, body });
        if (method !== 'GET') log(`[fixture node] simulated ${method} ${path} → ${answer?.status ?? 404}`);
        if (!answer) { send(res, 404, { error: 'Not found' }); return; }
        send(res, answer.status, answer.body, answer.headers);
        return;
      }
      if (method !== 'GET') { send(res, 404, { error: 'Not found' }); return; }
      send(res, 200, shellAnswer(path, node));
    });
  };
}
