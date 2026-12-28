#!/usr/bin/env node
//
// Read graphs, as docs/use-dkg/read-graphs.md has a user switch them on, use
// them and switch them off again, on a running six-node devnet. Node 2 writes
// into a public graph, nodes 4 and 6 follow it, so that every kind of store
// takes part: the managed Oxigraph server, Blazegraph and an external Oxigraph.
//
//   1. With `build` the read graphs get ready and pass the full check, a merged
//      question is refused, and the other answers stay as they are. With `serve`
//      they stay ready over the restart, a merged answer has exactly the rows
//      calculated here, and one without `semantics` still joins inside an asset.
//   2. The answers follow the writes, on the node that writes and on the ones
//      that receive: new shares and publishes, a shared asset that is published,
//      updates, replaced shares, and a sub-graph. A statement of two assets
//      stays until the second one has lost it too.
//   3. After a restart the read graphs are still ready, without being built
//      again. A kill -9 while assets are being shared, first of the nodes that
//      receive and then of the one that writes, loses nothing.
//   4. The full check can fail: a statement put into a read graph, or taken out
//      of it, through the store's own HTTP address is a mismatch, the command
//      exits 1, and the read graph is built again and right.
//   5. A member of a private graph gets the same merged rows as its owner
//      (nodes 6 and 5).
//   6. With `off` a merged question is refused and the other answers stay. `off`
//      alone keeps the read graphs in the store, marked dirty; the `drop`
//      command removes them, and their statements with them.
//
// At the end the nodes have their usual settings, also when a step has failed,
// and on SIGINT or SIGTERM. A devnet without one of the three kinds of store
// fails: there would be nothing to say about that store.
//
// There is no operation that takes a share back: `wm/discard` drops a draft. So
// a statement leaves the shared view when its asset is replaced or published.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, LIBP2P_PORT_BASE, HARDHAT_PORT, and
// ASSET_WAIT_SEC (420), the longest wait for an asset on another node.
import { spawn, spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { minedTransaction, publishShared, shareOne } from './lib/devnet-publish-one.mjs';
import { checkRun, devnetFromEnv, everyStep, REPO_ROOT, until } from './lib/devnet-check-run.mjs';
import { pidAlive, readNodePidEntries, sigkillProcesses, verifiedNodeProcesses } from './lib/devnet-node-process-control.ts';
import { brief } from './lib/member-sharing/devnet.mjs';
import { parseObservation } from './lib/qa/query-observation.mjs';
import { checkVerdict, createScene, difference, LAYERS, line, made, markedWhileStopping, named, storeUpdateUrl, withQuery, withReadGraphs } from './lib/qa/read-graphs.mjs';

const WRITER = 2, RECEIVERS = [4, 6], SERVING = [WRITER, ...RECEIVERS], OWNER = 5, MEMBER = 6;
const STORES = { 2: 'oxigraph-server', 4: 'blazegraph', 6: 'sparql-http' };
const VM = 'verifiable-memory', SWM = 'shared-working-memory', PART = 'parts';
const ASSET_WAIT = Number(process.env.ASSET_WAIT_SEC || 420); // a node that asks too early asks again after a minute or more
const START_WAIT = 180; // a node that has just started loads its shared memory first
const BUILD_WAIT = 120; // the builder looks for work every 30 s
const rpcUrl = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`;
const stamp = Date.now().toString(36);
const devnet = devnetFromEnv();
const { check, finish } = checkRun();
const paths = { repoRoot: REPO_ROOT, devnetDir: devnet.dir };

/** Does the same on several nodes at once; throws with what went wrong on each. */
async function everyNode(nodes, work) {
  const failed = [];
  await Promise.all(nodes.map(async node => {
    try { await work(node); } catch (error) { failed.push(`node ${node}: ${error?.message ?? error}`); }
  }));
  if (failed.length > 0) throw new Error(failed.join(' | '));
}
/** A check without which the rest of its part makes no sense: when it fails, the part ends. */
async function needed(name, work) {
  if (!await check(name, work)) throw new Error(`it ended at the failed check "${name}"`);
}

// ── The graphs and what they hold ──────────────────────────────────────────

const [writerAgent, ownerAgent, memberAgent] = await Promise.all([WRITER, OWNER, MEMBER].map(node => devnet.ask(node, 'GET', '/api/agent/identity')));
const graphOf = (agent, name) => ({ id: `${agent.agentAddress}/${name}-${stamp}`, scene: createScene(`urn:${name}:${stamp}:`), parts: [undefined] });
const open = graphOf(writerAgent, 'read-graphs'), closed = graphOf(ownerAgent, 'read-graphs-private');
/** The assets shared while nodes are killed: a second scene in the open graph, as one of them may be cut off. */
const burst = { scene: createScene(`urn:read-graphs-burst:${stamp}:`), done: [], cut: [] };
/** The graphs a node has read graphs of. */
const graphsOf = node => [...SERVING.includes(node) ? [open] : [], ...closed.ready && [OWNER, MEMBER].includes(node) ? [closed] : []];

async function makeGraph(node, { id }, policy) {
  const answer = await devnet.settled(node, 'POST', '/api/context-graph/create', { id, name: id.split('/')[1], register: true, ...policy });
  if (answer.json?.created !== id || answer.json?.registered === false) throw new Error(`the graph was not created and registered: ${brief(answer)}`);
}
const follow = (node, { id }) => until(async () => {
  const answer = await devnet.api(node, 'POST', '/api/context-graph/subscribe', { contextGraphId: id, includeSharedMemory: true });
  return { ok: answer.status === 200, why: `node ${node} subscribes: ${brief(answer)}` };
}, 120, 3000);

const share = async (node, { id }, scene, name, facts, part) =>
  shareOne({ client: await devnet.client(node), name: `${name}-${stamp}`, contextGraphId: id, subGraphName: part, quads: scene.quads(facts) });
/** Shares an asset, and publishes it when it belongs to the verifiable memory. Only then the graph is expected to hold it. */
async function write(node, graph, name, layer, facts, part) {
  await share(node, graph, graph.scene, name, facts, part);
  if (layer === VM) await publish(node, graph, name, part);
  graph.scene.put(name, layer, facts, part);
}
/** As a client would, it asks again: a Core that has just started may still decline. */
const publish = (node, { id }, name, part) => until(async () => {
  try {
    await publishShared({ client: await devnet.client(node), name: `${name}-${stamp}`, contextGraphId: id, subGraphName: part,
      receipt: hash => minedTransaction(rpcUrl, hash) });
    return { ok: true };
  } catch (error) { return { ok: false, why: `publish of ${name}: ${error.message}` }; }
}, 90, 5000);
/** Gives an asset other content in its layer: its draft is opened from there, dropped, and written anew. */
async function rewrite(node, graph, name, layer, facts) {
  for (const [step, body] of [['pull-from', { layer: LAYERS[layer], onConflict: 'replace' }], ['discard', {}]]) {
    const answer = await devnet.settled(node, 'POST', `/api/knowledge-assets/${name}-${stamp}/wm/${step}`, { contextGraphId: graph.id, ...body });
    if (answer.status < 200 || answer.status > 299) throw new Error(`${step} of ${name}: ${brief(answer)}`);
  }
  await write(node, graph, name, layer, facts);
}

// ── What a node answers ────────────────────────────────────────────────────

/** The rows of one of the scene's questions, or { error, status, code }. Without `semantics` the node has to say per-asset. */
async function rowsOf(node, graph, layer, semantics, question, { part, scene = graph.scene } = {}) {
  const answer = await devnet.api(node, 'POST', '/api/query', { contextGraphId: graph.id, view: layer, sparql: scene.questions[question],
    ...(semantics ? { semantics } : {}), ...(part ? { subGraphName: part } : {}) });
  const read = parseObservation({ transportExit: answer.status === 0 ? 1 : 0, httpStatus: answer.status, body: answer.text, format: 'api', mode: 'bindings', binding: null });
  if (read.outcome !== 'PASS') return { error: brief(answer), status: answer.status, code: answer.json?.code, retryable: answer.json?.retryable };
  if (answer.json.semantics !== (semantics ?? 'per-asset')) return { error: `the answer names the semantics ${answer.json.semantics}`, status: 200 };
  return { rows: scene.read(question, read.rows) };
}

/**
 * Whether a node answers both questions with the calculated rows, in every
 * layer and sub-graph, merged and per asset. `wrong` marks an answer with other
 * rows, unlike one the node could not give yet.
 */
async function look(node, graph, wanted = ['merged', undefined]) {
  const seen = [];
  for (const part of graph.parts) for (const layer of Object.keys(LAYERS)) for (const semantics of wanted) for (const question of ['statements', 'joined']) {
    const { rows, error, status } = await rowsOf(node, graph, layer, semantics, question, { part });
    const why = error ?? difference(graph.scene.expected(layer, semantics ?? 'per-asset', part)[question], rows, { copies: semantics === 'merged' });
    if (why) seen.push({ wrong: !error || status === 200, why: `${semantics ?? 'per-asset'} ${question} of ${layer}${part ? ` in ${part}` : ''}: ${why}` });
  }
  return { ok: seen.length === 0, wrong: seen.some(({ wrong }) => wrong), why: seen.map(({ why }) => why).join(', ').slice(0, 900) };
}
/** Waits until what was written has arrived. */
const arrives = (node, graph, wanted) => until(() => look(node, graph, wanted), ASSET_WAIT);
/** Nothing is being written: the node may ask for time, but its first answer has to be right. */
const stillRight = (node, graph, wanted) => until(async () => {
  const seen = await look(node, graph, wanted);
  if (seen.wrong) throw new Error(seen.why);
  return seen;
}, START_WAIT);

/** A merged question is refused in both layers, with the code the page names. A node that has just started may ask for time first. */
async function refusesMerged(node, graph) {
  for (const layer of Object.keys(LAYERS)) {
    const { answer: { status, code, error, rows } } = await until(async () => {
      const answer = await rowsOf(node, graph, layer, 'merged', 'joined');
      return { ok: answer.retryable !== true, answer, why: answer.error };
    }, START_WAIT);
    if (status !== 400 || code !== 'SEMANTICS_UNSUPPORTED') throw new Error(`a merged question about ${layer} got ${error ?? `rows: [${rows}]`}`);
  }
}

// ── The read graphs of a node ──────────────────────────────────────────────

const statusOf = (node, { id }) => devnet.ask(node, 'GET', `/api/store/read-graphs?contextGraphId=${encodeURIComponent(id)}`);
/** The read graph of each layer and sub-graph as the node lists it, or undefined. */
async function listed(node, graph) {
  const { readGraphs } = await statusOf(node, graph);
  return graph.parts.flatMap(part => Object.values(LAYERS).map(layer => ({ name: `${layer}${part ? ` of ${part}` : ''}`,
    ...readGraphs.find(one => one.contextGraphId === graph.id && one.layer === layer && one.subGraphName === part) })));
}
/** Waits until every read graph of a graph is ready; answers with their list. */
const ready = async (node, graph) => (await until(async () => {
  const list = await listed(node, graph);
  return { ok: list.every(({ state }) => state === 'ready'), list, why: list.map(({ name, state }) => `${name} is ${state ?? 'not there'}`).join(', ') };
}, BUILD_WAIT)).list;
const built = (node, from, readGraph) => devnet.logSince(node, from).includes(`Built read graph ${readGraph} in `);
/** The node writes that line a moment after the read graph is ready. */
const wasBuilt = (node, from, readGraph) => until(() => ({ ok: built(node, from, readGraph), why: `the log doesn't say that ${readGraph} was built` }), 15, 500);

/** Runs `dkg store read-graphs …` for a node, as a user does. */
function dkg(node, ...args) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [join(REPO_ROOT, 'packages/cli/dist/cli.js'), 'store', 'read-graphs', ...args, '--json'],
      { env: { ...process.env, DKG_HOME: devnet.nodeDir(node) }, stdio: ['ignore', 'pipe', 'pipe'], timeout: 120_000 });
    let out = '', errors = '';
    child.stdout.on('data', data => { out += data; });
    child.stderr.on('data', data => { errors += data; });
    child.on('error', error => resolve({ status: null, json: null, why: error.message }));
    child.on('close', status => {
      let json = null;
      try { json = JSON.parse(out); } catch { /* said in `why` */ }
      resolve({ status, json, why: `exit ${status}: ${(errors || out).trim().slice(-300)}` });
    });
  });
}

/** The full check says `consistent` for every read graph of the node. One mismatch ends the wait. */
async function passesCheck(node) {
  const wanted = [];
  for (const graph of graphsOf(node)) wanted.push(...(await ready(node, graph)).map(({ readGraph }) => readGraph));
  await until(async () => {
    const answer = await dkg(node, 'check', '--full');
    const verdict = checkVerdict(answer, wanted);
    if (verdict.mismatches.length > 0) throw new Error(`the full check found ${JSON.stringify(verdict.mismatches)}`);
    return { ok: verdict.ok, why: answer.json ? verdict.why : answer.why };
  }, 60);
}

/** Where each node's log was when it began to serve. */
const servedFrom = {};
/** The mismatches that checks have found since, those in the background too: none, when every write keeps the read graphs right itself. */
const mismatches = (node, from) => devnet.logSince(node, from).split('\n').filter(text => text.includes('does not equal the union of its member graphs'));

// ── Settings and restarts ──────────────────────────────────────────────────

/** The `query` section each changed node had before. A node stays in here until it is as it was. */
const usual = new Map();
/** Every node this run has restarted. */
const restarted = new Set();
/** Ends a running devnet.sh when a signal stops this script. */
const halt = new AbortController();
const configOf = node => {
  const config = devnet.nodeConfig(node);
  if (!config) throw new Error(`the config.json of node ${node} can't be read`);
  return config;
};
const configure = (node, config) => writeFileSync(join(devnet.nodeDir(node), 'config.json'), JSON.stringify(config, null, 2));
const setUsual = node => configure(node, withQuery(configOf(node), usual.get(node)));

const answers = node => until(async () => {
  const answer = await devnet.api(node, 'GET', '/api/status', undefined, { timeoutMs: 5000 });
  return { ok: answer.status === 200, why: brief(answer) };
}, 120);
async function restart(node) {
  restarted.add(node);
  const { status, output } = await devnet.devnetSh(['restart-node', String(node)], {}, 300_000, { signal: halt.signal });
  if (status !== 0) throw new Error(`it did not start: ${output.slice(-300)}`);
  await answers(node);
}
/** Nodes that were away don't all look for each other by themselves. */
const connectAll = nodes => everyNode(nodes, async node => {
  for (const other of devnet.nodeNumbers()) if (other !== node) await devnet.connect(node, other);
});
async function restartAll(nodes) {
  await everyNode(nodes, restart);
  await connectAll(nodes);
}
async function switchTo(mode, nodes) {
  for (const node of nodes) {
    const config = configOf(node);
    if (!usual.has(node)) usual.set(node, config.query);
    configure(node, withReadGraphs(config, graphsOf(node).map(({ id }) => id), mode));
  }
  await restartAll(nodes);
}

/** Removes the read graphs this run made on a node that no longer keeps any. */
async function drop(node) {
  for (const graph of graphsOf(node)) {
    const { status, json, why } = await dkg(node, 'drop', '-c', graph.id, '--yes');
    if (status !== 0 || !json?.removed) throw new Error(`drop: ${why}`);
    const { readGraphs } = await statusOf(node, graph);
    if (readGraphs.length > 0) throw new Error(`${readGraphs.length} read graphs are left`);
  }
}

/** Kills the working process of a node, and waits until its supervisor has started another one that answers. `atKill` runs right before. */
async function kill(node, atKill = () => {}) {
  restarted.add(node);
  const workerPid = () => readNodePidEntries(paths, node).find(({ file }) => file === 'daemon.pid')?.pid;
  const pid = workerPid(), processes = verifiedNodeProcesses(paths, node);
  const worker = processes.find(one => one.pid === pid), supervisor = processes.find(one => one.pid !== pid);
  if (!worker || !supervisor) throw new Error(`worker ${worker?.pid ?? 'not found'}, supervisor ${supervisor?.pid ?? 'not found'}`);
  atKill();
  if (sigkillProcesses([worker]).length !== 1) throw new Error(`worker ${pid} was gone before the kill`);
  await until(async () => {
    if (!pidAlive(supervisor.pid)) throw new Error(`its supervisor ${supervisor.pid} has ended`);
    if (workerPid() === pid) return { ok: false, why: `daemon.pid still names the killed process ${pid}` };
    const answer = await devnet.api(node, 'GET', '/api/status', undefined, { timeoutMs: 3000 });
    return { ok: answer.status === 200, why: brief(answer) };
  }, 180, 1000);
}

/**
 * After a signal: every changed node gets its usual settings, starts, and drops
 * its read graphs. Synchronous, so that nothing else goes on meanwhile. All
 * settings come first, so that they are right even when a start is cut short.
 * The runner allows 300 s.
 */
function putBack() {
  const step = (what, work) => {
    try { work(); console.log(`  ${what}`); } catch (error) { console.log(`  not done: ${what}: ${error?.message ?? error}`); }
  };
  const nodes = [...usual.keys()];
  for (const node of nodes) step(`node ${node} has its usual settings`, () => setUsual(node));
  for (const node of nodes) {
    step(`node ${node} is started`, () => {
      const { status, output } = devnet.devnetShSync(['restart-node', String(node)], 60_000);
      if (status !== 0) throw new Error(`exit ${status}: ${output.slice(-300)}`);
    });
    for (const { id } of graphsOf(node)) {
      step(`node ${node} drops its read graphs`, () => {
        const { status, stderr } = spawnSync(process.execPath, [join(REPO_ROOT, 'packages/cli/dist/cli.js'), 'store', 'read-graphs', 'drop', '-c', id, '--yes'],
          { encoding: 'utf8', timeout: 10_000, env: { ...process.env, DKG_HOME: devnet.nodeDir(node) } });
        if (status !== 0) throw new Error(`exit ${status}: ${stderr?.slice(-300)}`);
      });
    }
  }
}
// `on` and not `once`: a second signal must not end the script while it puts the nodes back.
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    console.log(`stopped by ${signal}`);
    halt.abort();
    putBack();
    process.exit(code);
  });
}

// ── The parts ──────────────────────────────────────────────────────────────

async function prepare() {
  await needed('the devnet has every kind of store, and no node keeps read graphs', () => everyNode([...SERVING, OWNER], async node => {
    const { store, query } = configOf(node);
    if (STORES[node] && store?.backend !== STORES[node]) throw new Error(`NOT RUN on ${STORES[node]}: it has the store ${store?.backend} (is Docker up?)`);
    if (query?.readGraphs !== undefined) throw new Error('its settings already have query.readGraphs');
  }));
  await needed('the nodes hold the first assets of a public graph, and join only inside an asset', async () => {
    await makeGraph(WRITER, open, { accessPolicy: 0, publishPolicy: 1 });
    await everyNode(RECEIVERS, node => follow(node, open));
    await write(WRITER, open, 'makers', VM, [named('ada', 'Ada'), named('bell', 'Bell')]);
    await write(WRITER, open, 'products', VM, [made('p1', 'ada'), made('p2', 'bell')]);
    // One asset that has a product and its maker, and a statement which another asset has too.
    await write(WRITER, open, 'kit', VM, [made('p3', 'cole'), named('cole', 'Cole'), made('p1', 'ada')]);
    await write(WRITER, open, 'shared-makers', SWM, [named('dora', 'Dora')]);
    // Ada is published only, so no view of the shared memory joins p5.
    await write(WRITER, open, 'shared-products', SWM, [made('p4', 'dora'), made('p5', 'ada')]);
    await write(WRITER, open, 'shared-kit', SWM, [made('p6', 'egon'), named('egon', 'Egon'), made('p4', 'dora')]);
    await everyNode(SERVING, node => arrives(node, open, [undefined]));
  });
}

async function preparePrivate() {
  await makeGraph(OWNER, closed, { accessPolicy: 1, publishPolicy: 0, allowedAgents: [ownerAgent.agentAddress, memberAgent.agentAddress] });
  await devnet.connect(MEMBER, OWNER);
  const route = `/api/context-graph/${encodeURIComponent(closed.id)}`;
  const { delegation } = await devnet.ask(MEMBER, 'POST', `${route}/sign-join`, {});
  await until(async () => {
    const answer = await devnet.api(MEMBER, 'POST', `${route}/request-join`, { delegation, curatorPeerId: ownerAgent.peerId });
    return { ok: answer.status === 200 && answer.json?.alreadyMember === true, why: `the request to join: ${brief(answer)}` };
  }, 120, 10_000);
  await until(async () => {
    const answer = await devnet.api(MEMBER, 'GET', `${route}/participants`);
    return { ok: answer.json?.allowedAgents?.some(agent => agent.toLowerCase() === memberAgent.agentAddress.toLowerCase()) === true, why: `the members: ${brief(answer)}` };
  }, 120);
  await follow(MEMBER, closed);
  await write(OWNER, closed, 'closed-makers', VM, [named('fay', 'Fay')]);
  await write(OWNER, closed, 'closed-products', VM, [made('q1', 'fay')]);
  await write(OWNER, closed, 'closed-shared-makers', SWM, [named('gus', 'Gus')]);
  await write(OWNER, closed, 'closed-shared-products', SWM, [made('q2', 'gus')]);
  await everyNode([OWNER, MEMBER], node => arrives(node, closed, [undefined]));
  closed.ready = true;
}

async function switchOn() {
  const before = Object.fromEntries(SERVING.map(node => [node, devnet.logSize(node)]));
  await needed('with build, every read graph gets ready', async () => {
    await switchTo('build', SERVING);
    await everyNode(SERVING, async node => {
      for (const graph of graphsOf(node)) for (const { readGraph } of await ready(node, graph)) await wasBuilt(node, before[node], readGraph);
    });
  });
  await needed('the full check finds them consistent, and the command exits 0', () => everyNode(SERVING, passesCheck));
  await check('a merged question is refused, and the other answers are the same as before', () => everyNode(SERVING, async node => {
    await refusesMerged(node, open);
    await stillRight(node, open, [undefined]);
  }));
  await needed('with serve, the read graphs stay ready over the restart, a merged answer has exactly the calculated rows, and one without semantics joins as before', async () => {
    for (const node of SERVING) servedFrom[node] = devnet.logSize(node);
    await switchTo('serve', closed.ready ? [...SERVING, OWNER] : SERVING);
    await everyNode(SERVING, node => stayedReady(node, servedFrom[node]));
  });
}
/**
 * The read graphs are ready and right, and none was built since. The same look
 * found that line when they were built. One build is right, on node 2 only: its
 * store is a process of its own that ends with it. When the store is gone first,
 * the node no longer trusts its read graphs and marks them dirty, and its log
 * has to say so for the stop in question. That mark doesn't always lead to a
 * build, so the output says what happened.
 */
async function stayedReady(node, from) {
  const list = await ready(node, open);
  await stillRight(node, open);
  const log = devnet.logSince(node, from);
  for (const { name, readGraph } of list) {
    const again = built(node, from, readGraph), marked = node === WRITER && markedWhileStopping(log, readGraph);
    if (again && !marked) throw new Error(`${readGraph} was built again`);
    if (node === WRITER) console.log(`  node ${node}, ${name}: ${again ? 'rebuilt it, after the mark that its store had ended first' : `kept its read graph${marked ? ', although it was marked because its store had ended first' : ''}`}`);
  }
}

async function followWrites() {
  const from = Object.fromEntries(SERVING.map(node => [node, devnet.logSize(node)]));
  const step = (name, work) => needed(name, async () => {
    await work();
    await everyNode(SERVING, node => arrives(node, open));
  });
  await step('new shares, one from every kind of store, and a new publish', async () => {
    for (const [at, node] of SERVING.entries()) await write(node, open, `new-share-${node}`, SWM, [made(`p${7 + at}`, 'dora')]);
    await write(WRITER, open, 'new-publish', VM, [made('p10', 'bell')]);
  });
  await step('a shared asset that is published leaves the shared view and comes into the published one', async () => {
    await publish(WRITER, open, 'shared-products');
    open.scene.put('shared-products', VM, [made('p4', 'dora'), made('p5', 'ada')]);
  });
  await step('updates and replaced shares: old names are gone, and a statement that a second asset has stays', async () => {
    await rewrite(WRITER, open, 'makers', VM, [named('ada', 'Ada the Second'), named('bell', 'Bell')]);
    // The new name shows that this version has arrived: the statement it loses is still there from the other asset.
    await rewrite(WRITER, open, 'kit', VM, [made('p3', 'cole'), named('cole', 'Cole the Second')]);
    await rewrite(WRITER, open, 'shared-makers', SWM, [named('dora', 'Dora the Second')]);
  });
  await step('that statement is gone when the second asset has lost it too, and so is one of a replaced share', async () => {
    await rewrite(WRITER, open, 'products', VM, [made('p2', 'bell')]);
    await rewrite(WRITER, open, 'shared-kit', SWM, [made('p6', 'egon'), named('egon', 'Egon')]);
  });
  // Before the sub-graph: with that one, the read graphs of the whole graph are rightly built again.
  await check('the writes themselves kept the read graphs up to date: none was built again', () => everyNode(SERVING, async node => {
    for (const graph of graphsOf(node)) for (const { readGraph } of await ready(node, graph)) if (built(node, from[node], readGraph)) throw new Error(`${readGraph} was built again`);
  }));
  await step('a sub-graph has read graphs of its own, and the whole graph shows its assets too', async () => {
    const answer = await devnet.settled(WRITER, 'POST', '/api/sub-graph/create', { contextGraphId: open.id, subGraphName: PART });
    if (answer.json?.created !== PART) throw new Error(`the sub-graph was not created: ${brief(answer)}`);
    open.parts.push(PART);
    await write(WRITER, open, 'part-makers', SWM, [named('sol', 'Sol')], PART);
    await write(WRITER, open, 'part-products', SWM, [made('p11', 'sol'), made('p12', 'dora')], PART);
    await write(WRITER, open, 'part-published', VM, [made('p13', 'bell')], PART);
  });
  await check('the full check still finds every read graph consistent', () => everyNode(SERVING, passesCheck));
}

/** Shares one asset after another while `run.going`. A share that fails ends it, unless a kill was meant to cut one off: that asset may arrive or not. */
async function shareBurst(node, run) {
  while (run.going) {
    const name = `b${burst.done.length + burst.cut.length + 1}`;
    try {
      await share(node, open, burst.scene, `burst-${name}`, [made(name, 'burst')]);
      burst.done.push(name);
    } catch (error) {
      if (!run.cutting) throw error;
      burst.cut.push(name);
    }
  }
}
/** Has node 2 share assets while `work` runs. `more` waits until so many more are shared, and `cut` lets the one in progress fail. */
async function whileSharing(work) {
  const run = { going: true, cutting: false, failed: undefined };
  const sharing = shareBurst(WRITER, run).catch(error => { run.failed = error; });
  const more = count => {
    const goal = burst.done.length + count;
    return until(() => {
      if (run.failed) throw run.failed;
      return { ok: burst.done.length >= goal, why: `${burst.done.length} of ${goal} assets are shared` };
    }, ASSET_WAIT, 20);
  };
  const cut = () => { run.cutting = true; run.going = false; };
  try { await work(more, cut); } finally { run.going = false; await sharing; }
  if (run.failed) throw run.failed;
}

/** Every asset of the burst whose share was confirmed is there, joined with its maker in the merged answer only. */
const burstArrives = node => until(async () => {
  const [plain, merged, joined, inside] = await Promise.all([[undefined, 'statements'], ['merged', 'statements'], ['merged', 'joined'], [undefined, 'joined']]
    .map(([semantics, question]) => rowsOf(node, open, SWM, semantics, question, { scene: burst.scene })));
  const error = [plain, merged, joined, inside].find(answer => answer.error)?.error;
  if (error) return { ok: false, why: error };
  const cut = burst.cut.filter(name => plain.rows.includes(line(made(name, 'burst')))), there = [...burst.done, ...cut];
  const statements = [line(named('burst', 'Burst')), ...there.map(name => line(made(name, 'burst')))];
  const why = [['per-asset', statements, plain.rows], ['merged', statements, merged.rows, { copies: true }],
    ['merged join', there.map(name => `${name} from Burst`), joined.rows, { copies: true }], ['per-asset join', [], inside.rows]]
    .map(([what, ...rows]) => [what, difference(...rows)]).filter(([, differs]) => differs).map(entry => entry.join(': ')).join(', ');
  return { ok: why === '', why: why.slice(0, 900) };
}, ASSET_WAIT);

async function surviveRestarts() {
  await needed('after a restart the read graphs are ready without being built again, and right', async () => {
    const from = Object.fromEntries(SERVING.map(node => [node, devnet.logSize(node)]));
    await restartAll(SERVING);
    await everyNode(SERVING, node => stayedReady(node, from[node]));
  });
  await needed(`nodes ${RECEIVERS.join(' and ')} are killed while node ${WRITER} shares assets, and come back`, async () => {
    await share(WRITER, open, burst.scene, 'burst-maker', [named('burst', 'Burst')]);
    await whileSharing(async more => {
      await more(2);
      const before = burst.done.length;
      await everyNode(RECEIVERS, node => kill(node));
      if (burst.done.length === before) throw new Error('NOT RUN: nothing was shared while they were away');
    });
    return `${burst.done.length} assets shared`;
  });
  await needed(`node ${WRITER} is killed in the middle of a share of its own, and comes back`, async () => {
    for (let attempt = 1; burst.cut.length === 0; attempt += 1) {
      if (attempt > 3) throw new Error('NOT RUN: in three attempts the kill never met a share');
      await whileSharing(async (more, cut) => {
        await more(1);
        await kill(WRITER, cut);
      });
    }
    return `${burst.done.length} assets confirmed, ${burst.cut.length} cut off`;
  });
  await connectAll(SERVING);
  await needed('nothing that was confirmed is lost, and the read graphs are ready and right', () => everyNode(SERVING, async node => {
    await ready(node, open);
    await burstArrives(node);
    await arrives(node, open);
  }));
  await check('the full check finds them consistent, and no check found a mismatch since they were switched on', () => everyNode(SERVING, async node => {
    await passesCheck(node);
    const found = mismatches(node, servedFrom[node]);
    if (found.length > 0) throw new Error(`${found.length} mismatches in its log, the first: ${found[0].slice(0, 400)}`);
  }));
}

/** Changes the store of a node past the node. */
async function changeStore(node, update) {
  const answer = await fetch(storeUpdateUrl(configOf(node).store), { method: 'POST', signal: AbortSignal.timeout(30_000),
    headers: { 'content-type': 'application/sparql-update; charset=utf-8' }, body: update });
  if (!answer.ok) throw new Error(`the store answered HTTP ${answer.status} ${(await answer.text()).slice(0, 200)}`);
}

/**
 * Damages the read graph of the published layer, sees the damage in the merged
 * answer only, and has the full check find it. The node's own sampled check may
 * come first, once a minute: then the damage is done once more.
 */
async function findsDamage(node, direction, attempt = 1) {
  const { scene } = open;
  const healthy = (await ready(node, open)).find(({ layer, subGraphName }) => layer === 'vm' && subGraphName === undefined);
  const fact = direction === 'unheld' ? made('foreign', 'nobody') : made('p2', 'bell');
  const right = scene.expected(VM, 'merged').statements;
  const damaged = direction === 'unheld' ? [...right, line(fact)] : right.filter(row => row !== line(fact));
  if (damaged.length === right.length) throw new Error(`${line(fact)} is not in the published layer`);
  const from = devnet.logSize(node);
  await changeStore(node, `${direction === 'unheld' ? 'INSERT' : 'DELETE'} DATA { GRAPH <${healthy.readGraph}> { ${scene.triple(fact)} } }`);
  const [merged, plain] = [await rowsOf(node, open, VM, 'merged', 'statements'), await rowsOf(node, open, VM, undefined, 'statements')];
  const answer = await dkg(node, 'check', '--full');
  const found = checkVerdict(answer, []).mismatches;
  const met = found.length === 1 && found[0].readGraph === healthy.readGraph && found[0].direction === direction;
  if (!met || merged.error) {
    const early = mismatches(node, from).some(text => text.includes(`<${healthy.readGraph}>`) && text.includes('(sampled check)'));
    if (early && attempt < 3) return findsDamage(node, direction, attempt + 1);
    throw new Error(merged.error ? `no merged answer: ${merged.error}` : `the check found ${JSON.stringify(found)}, ${answer.why}`);
  }
  // The look for mismatches in the log finds this one, so it means something when it finds none.
  await until(() => ({ ok: mismatches(node, from).some(text => text.includes(`<${healthy.readGraph}>`) && text.includes('(full check)')),
    why: 'the log does not name the mismatch of the full check' }), 15, 500);
  const unseen = difference(damaged, merged.rows, { copies: true });
  if (unseen) throw new Error(`the merged answer doesn't show the damage: ${unseen}`);
  const other = plain.error ?? difference(right, plain.rows);
  if (other) throw new Error(`the per-asset answer changed: ${other}`);
  const again = (await ready(node, open)).find(({ readGraph }) => readGraph === healthy.readGraph);
  if (again.generation <= healthy.generation) throw new Error('the read graph never left service');
  await wasBuilt(node, from, healthy.readGraph);
  await stillRight(node, open);
  await passesCheck(node);
}

async function checkCanFail() {
  await check('a foreign statement in a read graph is a mismatch, the command exits 1, and the read graph is built again and right',
    () => everyNode(SERVING, node => findsDamage(node, 'unheld')));
  await check('so is a statement that a read graph lacks', () => everyNode(SERVING, node => findsDamage(node, 'missing')));
}

async function memberIsServed() {
  if (!closed.ready) throw new Error('NOT RUN: there is no private graph with a member');
  const nodes = [OWNER, MEMBER];
  await needed('the owner and the member have ready read graphs and the same merged rows, the calculated ones', () => everyNode(nodes, async node => {
    await ready(node, closed);
    await stillRight(node, closed);
  }));
  await check('both follow what the owner shares and publishes', async () => {
    await write(OWNER, closed, 'closed-new-share', SWM, [made('q3', 'gus')]);
    await write(OWNER, closed, 'closed-new-publish', VM, [made('q4', 'fay')]);
    await everyNode(nodes, node => arrives(node, closed));
    await everyNode(nodes, passesCheck);
  });
}

async function switchOff() {
  const nodes = [...usual.keys()];
  await needed('with off, a merged question is refused, and the other answers are the same as before', async () => {
    await switchTo('off', nodes);
    await everyNode(nodes, async node => {
      for (const graph of graphsOf(node)) {
        await stillRight(node, graph, [undefined]);
        await refusesMerged(node, graph);
      }
    });
  });
  await needed('off marks the read graphs dirty, and drop removes them and their statements', () => everyNode(nodes, async node => {
    // A statement that one asset has: its graph and the read graph hold it, and afterwards one graph less.
    const [graph] = graphsOf(node), pattern = graph.scene.triple(graph === open ? made('p2', 'bell') : made('q1', 'fay'));
    const states = (await listed(node, graph)).map(({ name, state }) => `${name} ${state}`);
    if (!states.every(text => text.endsWith(' dirty'))) throw new Error(`before the drop: ${states.join(', ')}`);
    const before = devnet.stored(node, pattern);
    await drop(node);
    const after = devnet.stored(node, pattern);
    if (before < 2 || after !== before - 1) throw new Error(`${before} graphs of the store had the statement before the drop, and ${after} after it`);
    for (const one of graphsOf(node)) await stillRight(node, one, [undefined]);
    setUsual(node);
    usual.delete(node);
  }));
}

/** Every node as it was: its settings, no read graphs of this run, running and connected. */
async function backToUsual() {
  const nodes = [...usual.keys()];
  await everyStep([
    ...nodes.map(node => () => setUsual(node)),
    () => everyNode(nodes, async node => {
      await restart(node);
      await drop(node);
      usual.delete(node);
    }),
    () => everyNode(devnet.nodeNumbers(), answers),
    () => connectAll([...restarted]),
  ]);
}

let usable = false;
console.log('=== The first assets ===');
if (await check('the part ran to its end', prepare)) {
  await check(`node ${MEMBER} is a member of a private graph of node ${OWNER} and holds its assets`, preparePrivate);
  console.log('=== Read graphs are switched on ===');
  usable = await check('the part ran to its end', switchOn);
}
if (usable) {
  for (const [title, part] of [['The answers follow the writes', followWrites], ['Restarts and kills', surviveRestarts],
    ['The check can fail', checkCanFail], ['A member of a private graph', memberIsServed], ['Read graphs are switched off', switchOff]]) {
    console.log(`=== ${title} ===`);
    await check('the part ran to its end', part);
  }
}
console.log('=== Back to the usual settings ===');
await check('every node has its usual settings, runs, and is connected to the others', backToUsual);
process.exitCode = finish();
