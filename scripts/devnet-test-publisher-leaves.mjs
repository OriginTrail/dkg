#!/usr/bin/env node
//
// An asset outlives its publisher, on a running six-node devnet.
//
// A temporary Edge (node 7) shares an asset into a public graph, publishes it
// and is killed right after. An author takes a published asset off its shared
// list, and the Cores follow that list: the copy a Core signed for has to stay
// until the published asset is in place, as nobody else may have it by then.
// So every Core must still come to hold exactly the published triples in
// verifiable memory, and so must Edges 5 and 6 if they follow the graph. Then
// the same once more with an update: the new version has to arrive.
//
// Node 7 and its folder are removed at the end; its log stays in
// .devnet/publisher-leaves/.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, LIBP2P_PORT_BASE, HARDHAT_PORT,
// DEVNET_OXIGRAPH_BASE, and ASSET_WAIT_SEC (420), the longest wait for the
// published asset on a node.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { sigkillProcesses, verifiedNodeProcesses, waitForPidsGone } from './lib/devnet-node-process-control.ts';
import { bare, checkRun, devnetFromEnv, REPO_ROOT, until } from './lib/devnet-check-run.mjs';
import { minedTransaction, publishShared, shareOne } from './lib/devnet-publish-one.mjs';
import { waitFor } from './lib/member-sharing/devnet.mjs';
import { subscriptionState } from './lib/qa/context-graph-listing.mjs';

const GRAPH = 'devnet-test', CORES = [1, 2, 3, 4], EDGES = [5, 6], TEMP = 7, OWNER = 1;
const ASSET_WAIT = Number(process.env.ASSET_WAIT_SEC || 420);
const rpcUrl = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`;
const stamp = Date.now().toString(36);
const name = `publisher-leaves-${stamp}`, subject = `urn:publisher-leaves:${stamp}`;
const devnet = devnetFromEnv();
const { check, finish } = checkRun();
const home = devnet.nodeDir(TEMP), MARK = '.publisher-leaves';
const peerIds = {};

const valuesOf = version => [['http://schema.org/name', `asset, version ${version}`],
  ['http://schema.org/description', `the publisher of version ${version} leaves`],
  ['http://schema.org/version', `${version}`]];
const quadsOf = version => valuesOf(version).map(([predicate, value]) => ({ subject, predicate, object: JSON.stringify(value), graph: '' }));
const linesOf = version => valuesOf(version).map(([predicate, value]) => `${predicate} ${value}`).sort();

/** What a node shows about the asset in one view: sorted "predicate value" lines, or { error }. */
async function held(node, view) {
  const { rows, error } = await devnet.rows(node, { contextGraphId: GRAPH, view, sparql: `SELECT DISTINCT ?p ?o WHERE { <${subject}> ?p ?o }` });
  return error ? { error } : { lines: rows.map(row => `${bare(row.p)} ${bare(row.o).replace(/^"|"$/g, '')}`).sort() };
}
const exactly = (seen, version) => seen.lines?.join('\n') === linesOf(version).join('\n');
const holdsAll = (seen, version) => linesOf(version).every(line => seen.lines?.includes(line));
const shown = seen => seen.error ?? `[${seen.lines.join('; ')}]`;

/**
 * The newest version of a shared list that a Core has applied since `offset`,
 * -1 for none. Node 7's list reaches a Core from node 7 itself or passed on by
 * the node that owns the graph.
 */
function newestList(core, offset) {
  const from = [TEMP, OWNER].map(node => peerIds[node].slice(-8));
  const applied = devnet.logSince(core, offset).matchAll(new RegExp(`RFC-64 catalog head applied cg=${GRAPH} version=(\\d+) from=(\\S+)`, 'g'));
  return Math.max(-1, ...[...applied].filter(match => from.includes(match[2])).map(match => Number(match[1])));
}

async function devnetSh(...args) {
  const { status, output } = await devnet.devnetSh(args, args[0] === 'addnode' ? {
    DEVNET_ADDNODE_MARK_NAME: MARK, DEVNET_ADDNODE_MARK_TEXT: stamp,
    // A store that keeps what it has when the node is killed: the update needs the published asset.
    DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify({ store: { backend: 'oxigraph-server',
      options: { port: Number(process.env.DEVNET_OXIGRAPH_BASE || 7900) + TEMP } } }),
  } : {}, 660_000);
  if (status !== 0) throw new Error(`devnet.sh ${args.join(' ')}: ${output.slice(-300)}`);
}

/** Node 7, started, connected to every Core and knowing the graph's id on the chain, without which it can't publish. */
async function start(...args) {
  await devnetSh(...args);
  await Promise.all(CORES.map(core => devnet.connect(TEMP, core, 180)));
  await until(async () => {
    const answer = await devnet.api(TEMP, 'GET', '/api/context-graph/list');
    return { ok: Boolean(answer.json?.contextGraphs?.find(graph => graph.id === GRAPH)?.onChainId),
      why: `node ${TEMP} knows no id on the chain for ${GRAPH}, HTTP ${answer.status}` };
  }, 180);
}

/** SIGKILL, so that nothing is handed over on the way out; the supervisor first, or it starts a new worker. */
async function kill() {
  const signalled = sigkillProcesses(verifiedNodeProcesses({ repoRoot: REPO_ROOT, devnetDir: devnet.dir }, TEMP).reverse());
  if (signalled.length === 0) throw new Error(`no running process of node ${TEMP} was found`);
  if (!await waitForPidsGone(`node ${TEMP} killed`, signalled, 15_000)) throw new Error(`node ${TEMP} still runs after SIGKILL`);
  // Only its store is left to stop.
  await devnetSh('stop-node', String(TEMP));
  await isOff();
}
async function isOff() {
  const { status } = await devnet.api(TEMP, 'GET', '/api/status', undefined, { timeoutMs: 5000 });
  if (status !== 0) throw new Error(`node ${TEMP} answers, HTTP ${status}`);
}

/** Removes node 7 if this run added it; its log is kept. */
function remove() {
  let mark;
  try { mark = readFileSync(join(home, MARK), 'utf8').trim(); } catch { return; }
  if (mark !== stamp) return;
  devnet.devnetShSync(['stop-node', String(TEMP)]);
  const open = devnet.nodePorts(TEMP).filter(port => devnet.listening(port));
  if (open.length > 0) throw new Error(`node ${TEMP} still listens on ${open} after stop-node, so its folder stays`);
  const kept = join(devnet.dir, 'publisher-leaves');
  mkdirSync(kept, { recursive: true });
  if (existsSync(join(home, 'daemon.log'))) copyFileSync(join(home, 'daemon.log'), join(kept, `node${TEMP}-${stamp}.log`));
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

/** One version: shared by `write`, published, its publisher killed, and then held by every reader. */
async function round(version, readers, write) {
  const offsets = CORES.map(core => devnet.logSize(core));
  const lists = () => CORES.map((core, i) => newestList(core, offsets[i]));
  // Without this the Cores have no copy that a list could take away, and the rest would prove nothing.
  const shared = await check(`version ${version}: the four Cores show it in shared memory and have applied the author's list`, async () => {
    await write();
    let before = '', since = Date.now();
    await until(async () => {
      const seen = await Promise.all(CORES.map(core => held(core, 'shared-working-memory')));
      const versions = lists();
      if (versions.join() !== before) { before = versions.join(); since = Date.now(); }
      const lacking = CORES.flatMap((core, i) => [
        ...(holdsAll(seen[i], version) ? [] : [`node ${core} shows ${shown(seen[i])}`]),
        ...(versions[i] < 0 ? [`node ${core} has applied no list of node ${TEMP}`] : [])]);
      // The list has to be at rest, or a late one would pass for the one that ends the asset.
      return { ok: lacking.length === 0 && Date.now() - since >= 5000, why: lacking.join(', ') || `the lists still change: ${before}` };
    }, 180, 1000);
    return `list versions ${lists().join(', ')}`;
  });
  if (!shared) return false;

  const brought = lists();
  const published = await check(`version ${version}: node ${TEMP} publishes it, confirmed`, async () => {
    const done = await publishShared({ client: await devnet.client(TEMP), name, contextGraphId: GRAPH, receipt: hash => minedTransaction(rpcUrl, hash) });
    return done.txHash;
  });
  if (!published) return false;

  // A copy is at stake when a Core takes the asset off its list. Wait for that, or for the published asset, before the kill.
  const began = Date.now(), signs = {};
  await waitFor(async () => {
    const versions = lists();
    await Promise.all(CORES.map(async (core, i) => {
      if (signs[core]) return;
      const taken = versions[i] > brought[i], inPlace = exactly(await held(core, 'verifiable-memory'), version);
      if (!taken && !inPlace) return;
      signs[core] = `after ${Math.round((Date.now() - began) / 1000)}s: newer list ${taken ? 'applied' : 'not yet applied'}, `
        + `published asset ${inPlace ? 'there' : 'not yet there'}`;
    }));
    return { ok: Object.keys(signs).length === CORES.length };
  }, 20_000, 500);
  for (const core of CORES) console.log(`  node ${core} ${signs[core] ?? 'after 20s: neither a newer list nor the published asset, going on'}`);

  if (!await check(`node ${TEMP} is killed and is off`, kill)) return false;
  const killed = Date.now();
  const arrived = await Promise.all(readers.map(node => check(
    `version ${version}: node ${node} holds exactly the published triples in verifiable memory`, async () => {
      await until(async () => {
        const seen = await held(node, 'verifiable-memory');
        return { ok: exactly(seen, version), why: `node ${node} shows ${shown(seen)}` };
      }, ASSET_WAIT);
      return `${Math.round((Date.now() - killed) / 1000)}s after the kill`;
    })));
  const stayed = await check(`node ${TEMP} stayed off meanwhile`, isOff);
  return stayed && arrived.every(Boolean);
}

async function publisherLeaves() {
  const readers = [...CORES];
  for (const edge of EDGES) {
    const answer = await devnet.api(edge, 'GET', '/api/context-graph/list');
    const { state, reason } = subscriptionState(answer.status, answer.text, GRAPH);
    if (state === 'unknown') throw new Error(`whether node ${edge} follows ${GRAPH} can't be told: ${reason}`);
    if (state === 'following') readers.push(edge);
    else console.log(`  NOT RUN: node ${edge} does not follow ${GRAPH}`);
  }
  const joined = await check(`node ${TEMP}, a temporary Edge, joins the network`, async () => {
    if (existsSync(home)) throw new Error(`${home} exists already`);
    await start('addnode', String(TEMP), 'edge');
    for (const node of [...CORES, TEMP]) ({ peerId: peerIds[node] } = await devnet.ask(node, 'GET', '/api/agent/identity'));
  });
  if (!joined) return;

  const first = await round(1, readers, async () => shareOne({ client: await devnet.client(TEMP), name, contextGraphId: GRAPH, quads: quadsOf(1) }));
  if (!first) {
    console.log('  NOT RUN: the update, as the first version did not get through');
    return;
  }
  await round(2, readers, async () => {
    await start('start-node', String(TEMP));
    // pull-from opens the published asset; discard drops the copied triples, so the new draft holds the new ones only.
    for (const [verb, options] of [['pull-from', { layer: 'vm', onConflict: 'replace' }], ['discard', {}]]) {
      const answer = await devnet.settled(TEMP, 'POST', `/api/knowledge-assets/${name}/wm/${verb}`, { contextGraphId: GRAPH, ...options });
      if (answer.status !== 200) throw new Error(`node ${TEMP} ${verb}: HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    }
    await shareOne({ client: await devnet.client(TEMP), name, contextGraphId: GRAPH, quads: quadsOf(2) });
  });
}

// A run that is stopped from outside removes its node too.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    try { remove(); } finally { process.exit(1); }
  });
}
console.log('=== An asset whose publisher leaves ===');
try {
  await check('the part ran to its end', publisherLeaves);
} finally {
  await check(`no node ${TEMP} of this run is left`, remove);
}
process.exitCode = finish();
