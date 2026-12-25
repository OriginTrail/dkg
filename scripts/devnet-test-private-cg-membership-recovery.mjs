#!/usr/bin/env node
//
// Joining a private graph around restarts, on a running six-node devnet. The
// curator is node 5, the new member node 6.
//
//   1. The curator creates a private graph with itself as the only member, and
//      shares one asset in the graph and one in a sub-graph of it. It also
//      publishes another asset of the sub-graph. Then it is stopped.
//   2. Node 6 isn't a member: its subscription is refused (403), it doesn't
//      follow the graph and has nothing of it in its store.
//   3. The curator starts again, and node 6 connects to it. Node 6 asks to
//      join, the request reaches the curator, and the curator approves it.
//   4. Node 6 follows the graph and holds both assets, each in its place, and
//      the published one in the verifiable memory of the sub-graph.
//   5. The curator is stopped again and node 6 restarted: it still follows the
//      graph and holds both assets, now without anyone to ask.
//
// "Nothing" in step 2 counts because the same look finds all three assets in
// the store of the curator before it.
// Node 6 connects by the curator's address. A join request names only a peer
// ID, and that such an ID is found without a connection is not covered here:
// a local network can't look it up.
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, LIBP2P_PORT_BASE, HARDHAT_PORT, and JOIN_WAIT_SEC (240),
// the longest wait. A request that wasn't delivered is sent again after 5, 15,
// 30 and 60 s.
import { bare, checkRun, devnetFromEnv, everyStep, until } from './lib/devnet-check-run.mjs';
import { minedTransaction, publishShared, shareOne } from './lib/devnet-publish-one.mjs';
import { subscriptionState } from './lib/qa/context-graph-listing.mjs';
import { inScope, sharedMemoryScope } from './lib/qa/member-sharing.mjs';

const CURATOR = 5, MEMBER = 6;
const WAIT = Number(process.env.JOIN_WAIT_SEC || 240);
const stamp = Date.now().toString(36);
const predicate = `urn:private-join:${stamp}:says`;
const devnet = devnetFromEnv();
const { check, finish } = checkRun();
const assets = [{ name: `root-${stamp}` }, { name: `tools-${stamp}`, subGraphName: `tools-${stamp}` }]
  .map(asset => ({ ...asset, subject: `urn:private-join:${asset.name}` }));
const published = { ...assets[1], name: `published-${stamp}`, subject: `urn:private-join:published-${stamp}` };
const rpcUrl = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`;
let graph;
/** The nodes that this run has stopped and not yet seen running again. */
const down = new Set();
const route = action => `/api/context-graph/${encodeURIComponent(graph)}/${action}`;

/** The names of the graphs in which a node holds each asset; a member's read, or an empty one. */
async function holdings(node) {
  const { rows, error } = await devnet.rows(node, { contextGraphId: graph, includeContextGraphPartitions: true,
    sparql: `SELECT DISTINCT ?g ?s WHERE { GRAPH ?g { ?s <${predicate}> ?v } }` });
  return error ? { error } : { held: assets.map(asset => rows.filter(row => bare(row.s) === asset.subject).map(row => bare(row.g))) };
}
/** Waits until a node holds both assets; each must be in its own shared memory and nowhere else. */
async function holdsBoth(node, seconds) {
  const { held } = await until(async () => {
    const { held: now, error } = await holdings(node);
    const missing = now ? assets.filter((_, i) => now[i].length === 0) : [];
    return { ok: Boolean(now) && missing.length === 0, held: now,
      why: error ?? `without the asset of ${missing.map(asset => (asset.subGraphName ? 'the sub-graph' : 'the graph itself')).join(' and of ')}` };
  }, seconds);
  assets.forEach((asset, i) => {
    const wrong = held[i].filter(name => !inScope(name, sharedMemoryScope(graph, asset.subGraphName)));
    if (wrong.length > 0) throw new Error(`${asset.name} lies in ${wrong.join(', ')}`);
  });
}
/** How many of this run's statements a node has in its store, whatever graph they are in. */
const inStore = node => devnet.stored(node, `?s <${predicate}> ?v`);
async function follows(node) {
  const answer = await devnet.api(node, 'GET', '/api/context-graph/list');
  const { state, reason } = subscriptionState(answer.status, answer.text, graph);
  if (state === 'unknown') throw new Error(`node ${node}: ${reason}`);
  return state === 'following';
}

async function devnetSh(...args) {
  const { status, output } = await devnet.devnetSh(args);
  if (status !== 0) throw new Error(`devnet.sh ${args.join(' ')}: ${output.slice(-300)}`);
}
async function stopCurator() {
  down.add(CURATOR);
  await devnetSh('stop-node', String(CURATOR));
  await until(() => {
    const open = devnet.nodePorts(CURATOR).filter(port => devnet.listening(port));
    return { ok: open.length === 0, why: `node ${CURATOR} still listens on ${open}` };
  }, 60);
}
async function restart(node) {
  down.add(node);
  await devnetSh('restart-node', String(node));
  const { status } = await devnet.api(node, 'GET', '/api/status');
  if (status !== 200) throw new Error(`node ${node} does not answer after its restart (HTTP ${status})`);
  down.delete(node);
}

async function join() {
  const [curator, member] = await Promise.all([CURATOR, MEMBER].map(node => devnet.ask(node, 'GET', '/api/agent/identity')));
  const prepared = await check(`node ${CURATOR} creates a private graph and shares an asset in it and two in its sub-graph, one of them published`, async () => {
    const id = `${curator.agentAddress}/private-join-${stamp}`;
    const made = await devnet.ask(CURATOR, 'POST', '/api/context-graph/create', { id, name: `private join ${stamp}`,
      accessPolicy: 1, publishPolicy: 0, allowedAgents: [curator.agentAddress], register: true });
    if (made.created !== id || !made.onChainId) throw new Error(`the graph was not created and registered: ${JSON.stringify(made).slice(0, 300)}`);
    graph = id;
    await devnet.ask(CURATOR, 'POST', '/api/sub-graph/create', { contextGraphId: graph, subGraphName: assets[1].subGraphName });
    const client = await devnet.client(CURATOR);
    for (const asset of [...assets, published]) {
      await shareOne({ client, contextGraphId: graph, ...asset, quads: [{ subject: asset.subject, predicate, object: JSON.stringify(asset.name), graph: '' }] });
    }
    await publishShared({ client, contextGraphId: graph, ...published, receipt: hash => minedTransaction(rpcUrl, hash) });
    await holdsBoth(CURATOR, 30);
    const own = await inStore(CURATOR);
    if (own < 3) throw new Error(`its store has ${own} statements about the three assets, so the look shows nothing`);
    for (const [id, exists] of [[graph, true], [`${graph}-none`, false]]) {
      const answer = await devnet.ask(CURATOR, 'GET', `/api/context-graph/exists?${new URLSearchParams({ id })}`);
      if (answer.exists !== exists) throw new Error(`the node says ${JSON.stringify(answer)}`);
    }
  });
  if (!prepared) throw new Error('without the graph there is nothing to join');

  await stopCurator();
  await check(`node ${MEMBER}, not a member, is refused and has nothing of the graph in its store`, async () => {
    const subscribe = { contextGraphId: graph, includeSharedMemory: true };
    const { answer } = await until(async () => {
      const now = await devnet.api(MEMBER, 'POST', '/api/context-graph/subscribe', subscribe);
      // The node may first have to read the member list from the chain.
      return { ok: now.status !== 503 && now.status !== 0, answer: now, why: `HTTP ${now.status} ${now.text.slice(0, 200)}` };
    }, 120);
    if (answer.status !== 403) throw new Error(`the subscription was not refused: HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    if (await follows(MEMBER)) throw new Error('it follows the graph after the refusal');
    const held = await inStore(MEMBER);
    if (held > 0) throw new Error(`its store has ${held} statements about the assets`);
  });
  await restart(CURATOR);

  const approved = await check(`the join request of node ${MEMBER} reaches the restarted curator, which approves it`, async () => {
    // The two Edges had no connection before, and a restart would have ended it.
    await devnet.connect(MEMBER, CURATOR);
    const signed = await devnet.ask(MEMBER, 'POST', route('sign-join'), {});
    const request = { delegation: signed.delegation, curatorPeerId: curator.peerId, agentName: 'private-join' };
    await until(async () => {
      const sent = await devnet.api(MEMBER, 'POST', route('request-join'), request);
      return { ok: sent.status === 200, why: `HTTP ${sent.status} ${sent.text.slice(0, 200)}` };
    }, 120, 5000);
    await until(async () => {
      const list = await devnet.api(CURATOR, 'GET', route('join-requests'));
      const listed = list.json?.requests?.some(({ agentAddress }) => agentAddress?.toLowerCase() === member.agentAddress.toLowerCase());
      return { ok: listed === true, why: `the curator's list: HTTP ${list.status} ${list.text.slice(0, 200)}` };
    }, WAIT);
    const answer = await devnet.ask(CURATOR, 'POST', route('approve-join'), { agentAddress: member.agentAddress });
    if (answer.status !== 'approved') throw new Error(JSON.stringify(answer).slice(0, 300));
  });
  if (!approved) throw new Error('without the approval there is nothing more to check');

  const both = `node ${MEMBER} follows the graph and holds both assets`;
  const joined = await check(both, async () => {
    await holdsBoth(MEMBER, WAIT);
    if (!await follows(MEMBER)) throw new Error('it holds them, but does not follow the graph');
  });
  if (!joined) throw new Error('nothing that could outlast a restart');
  await check(`node ${MEMBER} gets what was published in the sub-graph before it joined`, () => until(async () => {
    const { rows, error } = await devnet.rows(MEMBER, { contextGraphId: graph, subGraphName: published.subGraphName, view: 'verifiable-memory',
      sparql: `SELECT DISTINCT ?s WHERE { ?s <${predicate}> ?v }` });
    return { ok: rows?.some(row => bare(row.s) === published.subject) ?? false, why: error ?? `[${rows.map(row => bare(row.s))}]` };
  }, WAIT).then(() => {}));
  await stopCurator();
  await check(`${both} after its restart, while the curator is off`, async () => {
    await restart(MEMBER);
    await holdsBoth(MEMBER, WAIT);
    if (!await follows(MEMBER)) throw new Error('it holds them, but does not follow the graph');
  });
}

await check('the run got to its end', join);
if (down.size > 0) await check(`the nodes that are off (${[...down].join(', ')}) run again`, () => everyStep([...down].map(node => () => restart(node))));
process.exitCode = finish();
