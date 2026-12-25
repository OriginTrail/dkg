#!/usr/bin/env node
//
// Shares made before a graph is registered on the chain, on a running six-node
// devnet. Registering a public graph starts a new list of its author's shares,
// and what was shared before has to be on it, also after an edit: a node that
// holds those shares refuses a list without them, and then gets none of the
// author's later shares.
//
// Node 5, an Edge, creates a public graph without registering it, and node 6,
// the other Edge, follows it: a Core would have duties of its own for a public
// graph, and an Edge as the author leaves the earlier shares to the author's
// own list. Node 5 shares A, B and C, edits A and shares it again, registers
// the graph, publishes C at once and shares D. Node 7 is started only then. It
// has to hold the new A, B and D in shared memory and C as a published asset.
// Node 6 has to hold the same, and go on taking the author's lists.
//
// Nothing takes one share of an unregistered graph away: discard ends a draft,
// and the lifetime of shares is a setting of a whole node, which would end
// every older share of these nodes too. So B stays as it was shared: the share
// that nothing happened to.
//
// Node 7 and its folder are removed at the end; its log stays in
// .devnet/early-shares/.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, LIBP2P_PORT_BASE, DEVNET_OXIGRAPH_BASE, and
// ARRIVE_SEC (420), the longest wait for node 7: published assets come over the
// chain, and lists are asked for again every few minutes.
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { bare, checkRun, devnetFromEnv, until } from './lib/devnet-check-run.mjs';
import { shareOne } from './lib/devnet-publish-one.mjs';
import { brief } from './lib/member-sharing/devnet.mjs';

const AUTHOR = 5, FOLLOWER = 6, LATE = 7, CORES = [1, 2, 3, 4];
const ARRIVE = Number(process.env.ARRIVE_SEC || 420);
const SHARED = 'shared-working-memory', PUBLISHED = 'verifiable-memory';
const stamp = Date.now().toString(36);
const devnet = devnetFromEnv();
const { check, finish } = checkRun();
const home = devnet.nodeDir(LATE), MARK = '.early-shares';
let graph;

const asset = (key, value) => ({ key, value, name: `early-${key}-${stamp}`, subject: `urn:early-shares:${stamp}:${key}` });
const first = asset('A', 'A as first shared'), edited = asset('A', 'A after the edit');
const b = asset('B', 'B, never touched'), c = asset('C', 'C, published after the registration'), d = asset('D', 'D, shared after the registration');

/** What a node says about one asset in one view. The bounded route tells a refused read from an empty one. */
async function held(node, { subject }, view) {
  const answer = await devnet.api(node, 'POST', '/api/query/bounded', { version: 1, contextGraphId: graph, view,
    maxRows: 100, timeoutMs: 2000, sparql: `SELECT ?o WHERE { <${subject}> ?p ?o }` });
  const rows = answer.status === 200 ? answer.json?.result?.bindings : undefined;
  return Array.isArray(rows)
    ? { values: [...new Set(rows.map(row => bare(row.o).replace(/^"|"$/g, '')))].sort() }
    : { error: brief(answer) };
}

/** What a node does not show as expected: each asset with exactly its one value. */
async function lacking(node, expected) {
  const seen = await Promise.all(expected.map(async ([wanted, view]) => {
    const { values, error } = await held(node, wanted, view);
    return values?.length === 1 && values[0] === wanted.value ? null
      : `${wanted.key} in ${view}: ${error ?? `[${values.join('; ')}]`}`;
  }));
  return seen.filter(Boolean);
}

/** The newest version of one of the graph's lists that a node has applied since `offset`, -1 for none. */
function newestList(node, offset) {
  const applied = devnet.logSince(node, offset).split('\n').map(line => line.split(`RFC-64 catalog head applied cg=${graph} version=`)[1]);
  return Math.max(-1, ...applied.filter(Boolean).map(rest => Number.parseInt(rest, 10)));
}

/** Node 6 shows these in shared memory and has applied a list newer than `before`, which is then at rest. */
async function followed(assets, offset, before) {
  let list = -1, since = Date.now();
  await until(async () => {
    const missing = await lacking(FOLLOWER, assets.map(one => [one, SHARED]));
    const now = newestList(FOLLOWER, offset);
    if (now !== list) { list = now; since = Date.now(); }
    if (list <= before) missing.push(`no list of the author newer than version ${before}, the newest is ${list}`);
    // A list that is still on its way would pass for one of a later step.
    return { ok: missing.length === 0 && Date.now() - since >= 5000, why: missing.join(', ') || `the list is still new: ${list}` };
  }, 180, 1000);
  return list;
}

const share = async ({ name, subject, value }) => shareOne({ client: await devnet.client(AUTHOR), name, contextGraphId: graph,
  quads: [{ subject, predicate: 'http://schema.org/name', object: JSON.stringify(value), graph: '' }] });

/** A POST on the author that has to answer with HTTP 200; a retryable refusal is asked again. */
async function post(path, body) {
  const answer = await devnet.settled(AUTHOR, 'POST', path, body);
  if (answer.status !== 200) throw new Error(`node ${AUTHOR} ${path}: ${brief(answer)}`);
  return answer.json;
}

async function follow(node) {
  await devnet.connect(node, AUTHOR, 180);
  await until(async () => {
    const answer = await devnet.api(node, 'POST', '/api/context-graph/subscribe', { contextGraphId: graph, includeSharedMemory: true });
    return { ok: answer.status === 200, why: `node ${node} can't follow the graph: ${brief(answer)}` };
  }, 180, 5000);
}

// A node dials its Cores only when it starts, and they may have been started again since.
const connectCores = node => Promise.all(CORES.map(core => devnet.connect(node, core, 180)));

/** Removes node 7 if this run added it; its log is kept. */
function remove() {
  let mark;
  try { mark = readFileSync(join(home, MARK), 'utf8').trim(); } catch { return; }
  if (mark !== stamp) return;
  devnet.devnetShSync(['stop-node', String(LATE)]);
  const open = devnet.nodePorts(LATE).filter(port => devnet.listening(port));
  if (open.length > 0) throw new Error(`node ${LATE} still listens on ${open} after stop-node, so its folder stays`);
  const kept = join(devnet.dir, 'early-shares');
  mkdirSync(kept, { recursive: true });
  if (existsSync(join(home, 'daemon.log'))) copyFileSync(join(home, 'daemon.log'), join(kept, `node${LATE}-${stamp}.log`));
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
}

async function earlyShares() {
  const began = devnet.logSize(AUTHOR), followerBegan = devnet.logSize(FOLLOWER);
  const made = await check(`node ${AUTHOR} creates a public graph that is not registered, and node ${FOLLOWER} follows it`, async () => {
    const { agentAddress } = await devnet.ask(AUTHOR, 'GET', '/api/agent/identity');
    graph = `${agentAddress}/early-shares-${stamp}`;
    const answer = await post('/api/context-graph/create', { id: graph, name: `early shares ${stamp}`, accessPolicy: 0, publishPolicy: 1 });
    if (answer.created !== graph || answer.registered === true || answer.onChainId) {
      throw new Error(`not an unregistered graph ${graph}: ${JSON.stringify(answer).slice(0, 300)}`);
    }
    await connectCores(AUTHOR);
    await follow(FOLLOWER);
  });
  if (!made) return;

  let list;
  const shared = await check(`node ${FOLLOWER} shows A, B and C in shared memory and has applied the author's list`, async () => {
    for (const one of [first, b, c]) await share(one);
    list = await followed([first, b, c], followerBegan, -1);
    return `list version ${list}`;
  });
  if (!shared) return;

  const changed = await check(`node ${FOLLOWER} shows the new content of A, from a newer list`, async () => {
    // pull-from opens the shared asset; discard drops the copied triples, so the new draft holds the new one only.
    await post(`/api/knowledge-assets/${first.name}/wm/pull-from`, { contextGraphId: graph, layer: 'swm', onConflict: 'replace' });
    await post(`/api/knowledge-assets/${first.name}/wm/discard`, { contextGraphId: graph });
    await share(edited);
    return `list version ${await followed([edited, b, c], followerBegan, list)}`;
  });
  if (!changed) return;

  let beforeD;
  const published = await check(`node ${AUTHOR} registers the graph, publishes C at once and shares D`, async () => {
    await post('/api/context-graph/register', { id: graph });
    const answer = await post(`/api/knowledge-assets/${c.name}/vm/publish`, { contextGraphId: graph });
    if (answer.status !== 'confirmed') throw new Error(`the publish of C was not confirmed: ${JSON.stringify(answer).slice(0, 300)}`);
    beforeD = devnet.logSize(FOLLOWER);
    await share(d);
  });
  if (!published) return;

  const expected = [[edited, SHARED], [b, SHARED], [d, SHARED], [c, PUBLISHED]];
  let since = Date.now();
  const joined = await check(`node ${LATE}, a temporary Edge, starts only now and follows the graph`, async () => {
    if (existsSync(home)) throw new Error(`${home} exists already`);
    const { status, output } = await devnet.devnetSh(['addnode', String(LATE), 'edge'],
      { DEVNET_ADDNODE_MARK_NAME: MARK, DEVNET_ADDNODE_MARK_TEXT: stamp, DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify({
        store: { backend: 'oxigraph-server', options: { port: Number(process.env.DEVNET_OXIGRAPH_BASE || 7900) + LATE } } }) }, 660_000);
    if (status !== 0) throw new Error(`devnet.sh addnode ${LATE}: ${output.slice(-300)}`);
    await connectCores(LATE);
    await follow(LATE);
    since = Date.now();
  });
  const arrives = (node, listed) => async () => {
    await until(async () => {
      const missing = await lacking(node, expected);
      if (listed && newestList(node, beforeD) < 0) missing.push('it has applied no list of the author since the publish of C');
      return { ok: missing.length === 0, why: `node ${node}: ${missing.join(', ')}` };
    }, ARRIVE);
    return `after ${Math.round((Date.now() - since) / 1000)}s`;
  };
  await Promise.all([
    joined && check(`node ${LATE} holds the new A, B and D in shared memory and C as published`, arrives(LATE, false)),
    // Node 6 had each share when it was made, and D can reach it by itself: a new list that it takes is what
    // shows that nothing from before the registration keeps the author's lists out.
    check(`node ${FOLLOWER}, which followed from the start, holds the same and still takes the author's lists`, arrives(FOLLOWER, true)),
  ]);

  await check(`node ${AUTHOR} did not keep failing to put the earlier shares on the new list`, () => {
    const lines = devnet.logSince(AUTHOR, began).split('\n');
    // Without a line about this graph, this would not be the log to look in.
    if (!lines.some(line => line.includes(graph))) throw new Error(`the log of node ${AUTHOR} says nothing about ${graph}`);
    const refused = lines.filter(line => line.includes('requires an additions-only'));
    if (refused.length > 0) throw new Error(`${refused.length} line(s), the last: ${refused.at(-1).slice(-300)}`);
    const warned = {};
    for (const line of lines.filter(one => one.includes(`"${graph}" before its registration are not on the author's new list yet`) && one.includes('[WARN]'))) {
      const reason = line.split('new list yet: ')[1].split('. Trying again')[0];
      warned[reason] = (warned[reason] ?? 0) + 1;
    }
    const repeated = Object.entries(warned).filter(([, times]) => times > 1);
    if (repeated.length > 0) throw new Error(`the same warning more than once: ${repeated.map(([reason, times]) => `${times} times "${reason}"`).join(', ')}`);
  });
}

// A run that is stopped from outside removes its node too.
for (const signal of ['SIGINT', 'SIGTERM']) {
  process.once(signal, () => {
    try { remove(); } finally { process.exit(1); }
  });
}
console.log('=== Shares made before the registration of a graph ===');
try {
  await check('the part ran to its end', earlyShares);
} finally {
  await check(`no node ${LATE} of this run is left`, remove);
}
process.exitCode = finish();
