// SPDX-License-Identifier: Apache-2.0
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { setTimeout as wait } from 'node:timers/promises';
import { readListing } from './context-graph-listing.mjs';
import { parseObservation } from './query-observation.mjs';

const probe = contextGraphId => ({ version: 1, contextGraphId, view: 'verifiable-memory',
  mode: 'complete', maxRows: 1,
  sparql: 'SELECT (COUNT(*) AS ?n) WHERE { FILTER(false) }' });

function observation(reply, settling = false) {
  const result = parseObservation({ transportExit: 0, httpStatus: reply.status,
    body: JSON.stringify(reply.body), binding: 'n', settling });
  // This constant COUNT must be complete, typed, and exactly zero.
  if (result.outcome === 'PASS' && (reply.status !== 200 || reply.body?.result?.type !== 'bindings'
    || reply.body?.resultComplete !== true || result.value !== '0')) return { outcome: 'INCONCLUSIVE' };
  return result;
}

/** Pin the same registered, readable graphs before rotation; later disappearance is not success. */
export async function captureAuthorityTargets(request, nodes = [1, 2, 3, 4]) {
  const targets = [];
  for (const node of nodes) {
    const reply = await request(node, '/api/context-graph/list');
    const listing = readListing(reply.status, JSON.stringify(reply.body));
    if (!listing.ok) throw new Error(`node ${node}: cannot establish registered graphs (${listing.reason})`);
    const ids = [...new Set(listing.graphs.filter(graph => /^[1-9][0-9]*$/.test(String(graph.onChainId ?? ''))
      && graph.nameKnown !== false).map(graph => graph.id))];
    const before = targets.length;
    for (const id of ids) {
      const read = await request(node, '/api/query/bounded', probe(id));
      if (read.status === 403 && read.body?.code === 'QUERY_ACCESS_DENIED') continue;
      if (observation(read).outcome !== 'PASS') throw new Error(`node ${node}: registered graph ${id} has no readable authority before rotation (HTTP ${read.status})`);
      targets.push({ node, id });
    }
    if (targets.length === before) throw new Error(`node ${node}: no readable registered graph to verify`);
  }
  return targets;
}

/** Check through the delayed-failure window. Only a brief, typed authority wait may settle. */
export async function observeAuthorityTargets(targets, request, {
  now = () => performance.now(), sleep = wait, durationMs = 180_000, settleMs = 30_000, intervalMs = 5_000,
} = {}) {
  if (!Array.isArray(targets) || targets.length === 0
    || targets.some(target => !Number.isInteger(target.node) || target.node < 1 || typeof target.id !== 'string')) {
    throw new Error('Missing or invalid pre-rotation authority targets');
  }
  const start = now();
  for (;;) {
    let healthy = true;
    for (const { node, id } of targets) {
      const reply = await request(node, '/api/query/bounded', probe(id));
      const result = observation(reply, true);
      if (result.outcome === 'PASS') continue;
      healthy = false;
      if (result.outcome !== 'SETTLING' || now() - start >= settleMs) throw new Error(`node ${node}: registered graph ${id} lost readable authority after rotation (HTTP ${reply.status})`);
    }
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
