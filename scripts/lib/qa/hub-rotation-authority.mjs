// SPDX-License-Identifier: Apache-2.0
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { readListing } from './context-graph-listing.mjs';
import { parseObservation } from './query-observation.mjs';

// The probe counts a variable that no solution binds, so every node answers with one row
// of 0 whatever its graphs hold. It keeps a triple pattern for two reasons. Where a node
// answers a read without running it, it makes up an aggregate's zero row only when the
// WHERE group needs stored data. And on Oxigraph, a constant group such as
// `{ FILTER(false) }` loses its zero row once the view holds verified data.
export const PROBE_PREDICATE = 'urn:dkg:hub-rotation-probe';
export const PROBE_SPARQL = `SELECT (COUNT(?unbound) AS ?n) WHERE { ?s <${PROBE_PREDICATE}> ?o }`;
const probe = contextGraphId => ({ version: 1, contextGraphId, view: 'verifiable-memory',
  mode: 'complete', maxRows: 1, sparql: PROBE_SPARQL });

function observation(reply, settling = false) {
  const result = parseObservation({ transportExit: 0, httpStatus: reply.status,
    body: JSON.stringify(reply.body), binding: 'n', settling });
  // This constant COUNT must be complete, typed, and exactly zero.
  if (result.outcome === 'PASS' && (reply.status !== 200 || reply.body?.result?.type !== 'bindings'
    || reply.body?.resultComplete !== true || result.value !== '0')) return { outcome: 'INCONCLUSIVE' };
  return result;
}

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

/** Pin the same registered, readable graphs before rotation; later disappearance is not success. */
export async function captureAuthorityTargets(request, nodes = [1, 2, 3, 4]) {
  return (await mapNodes(nodes, async node => {
    const targets = [];
    const reply = await request(node, '/api/context-graph/list');
    const listing = readListing(reply.status, JSON.stringify(reply.body));
    if (!listing.ok) throw new Error(`node ${node}: cannot establish registered graphs (${listing.reason})`);
    const ids = [...new Set(listing.graphs.filter(graph => /^[1-9][0-9]*$/.test(String(graph.onChainId ?? ''))
      && graph.nameKnown !== false).map(graph => graph.id))];
    for (const id of ids) {
      const read = await request(node, '/api/query/bounded', probe(id));
      if (read.status === 403 && read.body?.code === 'QUERY_ACCESS_DENIED') continue;
      if (observation(read).outcome !== 'PASS') throw new Error(`node ${node}: registered graph ${id} has no readable authority before rotation (HTTP ${read.status})`);
      targets.push({ node, id });
    }
    if (targets.length === 0) throw new Error(`node ${node}: no readable registered graph to verify`);
    return targets;
  })).flat();
}

/** Check through the delayed-failure window. Only a brief, typed authority wait may settle. */
export async function observeAuthorityTargets(targets, request, {
  now = () => performance.now(), sleep = wait, durationMs = 180_000, settleMs = 30_000, intervalMs = 5_000,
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
  for (;;) {
    const outcomes = (await mapNodes([...byNode.values()], async group => {
      const results = [];
      for (const { node, id } of group) {
        const reply = await request(node, '/api/query/bounded', probe(id));
        const result = observation(reply, true);
        if (result.outcome !== 'PASS' && (result.outcome !== 'SETTLING' || now() - start >= settleMs)) {
          throw new Error(`node ${node}: registered graph ${id} lost readable authority after rotation (HTTP ${reply.status})`);
        }
        results.push(result);
      }
      return results;
    })).flat();
    const healthy = outcomes.every(result => result.outcome === 'PASS');
    if (now() - start >= durationMs) {
      if (!healthy) throw new Error('Authority never settled before the observation deadline');
      return;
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
    await observeAuthorityTargets(targets, request);
    console.log(`Registered authority remained readable for ${targets.length} graph/node pairs through 180 seconds`);
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(error => { console.error(error.message); process.exitCode = 1; });
}
