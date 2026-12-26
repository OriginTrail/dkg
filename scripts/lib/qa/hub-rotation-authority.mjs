// SPDX-License-Identifier: Apache-2.0
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { readListing } from './context-graph-listing.mjs';
import { parseObservation } from './query-observation.mjs';

export const HUB_PROBE_PREDICATE = 'urn:dkg:hub-rotation-probe:absent';

// The answer is always one row with 0. A node that holds no verified data for a registered graph
// answers without running the query, and it can make up that zero row only when the WHERE group needs
// stored data: a constant group such as `{ FILTER(false) }` gets an answer without rows there.
// The count is over a variable the pattern never binds, so a graph that does hold a matching triple
// answers 0 as well.
const probe = contextGraphId => ({ version: 1, contextGraphId, view: 'verifiable-memory',
  mode: 'complete', maxRows: 1,
  sparql: `SELECT (COUNT(?unbound) AS ?n) WHERE { ?s <${HUB_PROBE_PREDICATE}> ?o }` });

function observation(reply, settling = false) {
  const result = parseObservation({ transportExit: 0, httpStatus: reply.status,
    body: JSON.stringify(reply.body), binding: 'n', settling });
  // This constant COUNT must be complete, typed, and exactly zero.
  if (result.outcome === 'PASS' && (reply.status !== 200 || reply.body?.result?.type !== 'bindings'
    || reply.body?.resultComplete !== true || result.value !== '0')) return { outcome: 'INCONCLUSIVE' };
  return result;
}

// The route answers within two seconds or says that it ran out of time. Finding out who may read a graph can
// need chain requests, and those wait in the node's own request limit, which other work shares. So on a busy
// network a question can run out of time although nothing is wrong with the graph's authority.
const ranOutOfTime = reply => reply.status === 503 && reply.body?.code === 'QUERY_DEADLINE_EXCEEDED' && reply.body.retryable === true;

/** Why an answer asks for another try: only these two reasons, and only while it says so itself. */
const asksAgain = reply => (ranOutOfTime(reply) ? 'time'
  : observation(reply, true).outcome === 'SETTLING' ? 'pause' : undefined);

/** What a node answered, for the message of a failed check. */
const answered = reply => `HTTP ${reply.status}${typeof reply.body?.code === 'string' ? ` ${reply.body.code}` : ''}`;

/** A node owns its serial requests; up to four independent nodes progress together. */
async function mapNodes(nodes, check) {
  const results = [];
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(4, nodes.length) }, async () => {
    for (;;) {
      const index = next++;
      if (index >= nodes.length) return;
      results[index] = await check(nodes[index]);
    }
  }));
  return results;
}

// After a failed authority read the node pauses further reads and answers 503 until the
// pause ends: 60 s, plus or minus 20%, so up to 72 s (rpcCircuitBaseBackoffMs and
// rpcCircuitJitterRatio in packages/agent/src/rfc64/catalog-authority-config-v1.ts).
// The probe waits that long and a margin, for each node from its first answer that asks for
// another try: a pause can begin at any moment, not only with the probe's first question.
// A question that ran out of its time has a window of its own: it says nothing about a pause,
// so it may not use up the time for one.
const SETTLE_MS = 90_000;

/** Pin the same registered, readable graphs before rotation; later disappearance is not success. */
export async function captureAuthorityTargets(request, nodes = [1, 2, 3, 4], {
  now = () => performance.now(), sleep = wait, settleMs = SETTLE_MS, intervalMs = 5_000,
} = {}) {
  return (await mapNodes(nodes, async node => {
    const targets = [];
    const askedAgainSince = new Map();
    const reply = await request(node, '/api/context-graph/list');
    const listing = readListing(reply.status, JSON.stringify(reply.body));
    if (!listing.ok) throw new Error(`node ${node}: cannot establish registered graphs (${listing.reason})`);
    const ids = [...new Set(listing.graphs.filter(graph => /^[1-9][0-9]*$/.test(String(graph.onChainId ?? ''))
      && graph.nameKnown !== false).map(graph => graph.id))];
    for (const id of ids) {
      let read = await request(node, '/api/query/bounded', probe(id));
      // A network that other suites used just before can still be in such a pause.
      for (let why = asksAgain(read); why; why = asksAgain(read)) {
        if (!askedAgainSince.has(why)) askedAgainSince.set(why, now());
        if (now() - askedAgainSince.get(why) >= settleMs) break;
        await sleep(intervalMs);
        read = await request(node, '/api/query/bounded', probe(id));
      }
      if (read.status === 403 && read.body?.code === 'QUERY_ACCESS_DENIED') continue;
      if (observation(read).outcome !== 'PASS') throw new Error(`node ${node}: registered graph ${id} has no readable authority before rotation (${answered(read)})`);
      targets.push({ node, id });
    }
    if (targets.length === 0) throw new Error(`node ${node}: no readable registered graph to verify`);
    return targets;
  })).flat();
}

/**
 * Check through the delayed-failure window. Only a typed "ask again" may settle, in one window for
 * each node and reason: it has to begin in the first `settleMs` and ends `settleMs` later. So a node
 * that never answers again fails after `settleMs`, or after twice that at most when it answered at
 * first or when the reason changed.
 * Returns how long after the first question the last such answer came, in milliseconds (0: none did).
 */
export async function observeAuthorityTargets(targets, request, {
  now = () => performance.now(), sleep = wait, durationMs = 180_000, settleMs = SETTLE_MS, intervalMs = 5_000,
} = {}) {
  if (!Array.isArray(targets) || targets.length === 0
    || targets.some(target => !Number.isInteger(target.node) || target.node < 1 || typeof target.id !== 'string')) {
    throw new Error('Missing or invalid pre-rotation authority targets');
  }
  const byNode = new Map();
  for (const target of targets) {
    const group = byNode.get(target.node) ?? [];
    group.push(target); byNode.set(target.node, group);
  }
  const start = now();
  const askedAgainSince = new Map();
  let lastAskedAgainAt = 0;
  for (;;) {
    const outcomes = (await mapNodes([...byNode.values()], async group => {
      const results = [];
      for (const { node, id } of group) {
        const reply = await request(node, '/api/query/bounded', probe(id));
        const why = asksAgain(reply);
        const window = `${node} ${why}`;
        const result = why ? { outcome: 'SETTLING' } : observation(reply, true);
        if (why) {
          lastAskedAgainAt = Math.max(lastAskedAgainAt, now() - start, 1);
          if (!askedAgainSince.has(window) && now() - start < settleMs) askedAgainSince.set(window, now());
        }
        const settling = why && askedAgainSince.has(window) && now() - askedAgainSince.get(window) < settleMs;
        if (result.outcome !== 'PASS' && !settling) {
          throw new Error(`node ${node}: registered graph ${id} lost readable authority after rotation (${answered(reply)}, ${Math.round((now() - start) / 1000)} s after the first question)`);
        }
        results.push(result);
      }
      return results;
    })).flat();
    const healthy = outcomes.every(result => result.outcome === 'PASS');
    if (now() - start >= durationMs) {
      if (!healthy) throw new Error('Authority never settled before the observation deadline');
      return lastAskedAgainAt;
    }
    await sleep(Math.min(intervalMs, durationMs - (now() - start)));
  }
}

async function main() {
  const [mode, dataDir, portText, statePath] = process.argv.slice(2);
  const port = Number(portText);
  if (!['capture', 'observe'].includes(mode) || !dataDir || !statePath
    || !Number.isInteger(port) || port < 1 || port > 65531) throw new Error('Expected capture|observe, devnet directory, API base port and state file');
  const request = async (node, route, body) => {
    const token = (await readFile(join(dataDir, `node${node}`, 'auth.token'), 'utf8'))
      .split(/\r?\n/).map(line => line.trim()).find(line => line && !line.startsWith('#'));
    if (!token) throw new Error(`node ${node}: missing authentication token`);
    const response = await fetch(`http://127.0.0.1:${port + node - 1}${route}`, {
      method: body ? 'POST' : 'GET', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body ? { body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(15_000),
    });
    return { status: response.status, body: await response.json() };
  };
  if (mode === 'capture') {
    const targets = await captureAuthorityTargets(request);
    await writeFile(statePath, JSON.stringify(targets), { mode: 0o600 });
    console.log(`Captured ${targets.length} readable registered graph/node pairs before rotation`);
  } else {
    const targets = JSON.parse(await readFile(statePath, 'utf8'));
    const lastAskedAgainAt = await observeAuthorityTargets(targets, request);
    console.log(lastAskedAgainAt === 0
      ? `Registered authority remained readable for ${targets.length} graph/node pairs through 180 seconds`
      : `Registered authority is readable for ${targets.length} graph/node pairs at the end of 180 seconds`
        + ` (a node last asked for another try ${Math.round(lastAskedAgainAt / 1000)} s after the first question)`);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
