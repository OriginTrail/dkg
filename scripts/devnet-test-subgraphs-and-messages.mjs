#!/usr/bin/env node
//
// Two promises between nodes, on a running six-node devnet:
//
//   1. What is written into a sub-graph is in that sub-graph on the other nodes
//      too. Node 1 shares one asset in each of two new sub-graphs and one
//      outside of them. Node 3 (a Core on Blazegraph) and node 6 (an Edge on
//      Oxigraph) must hold each in its own place and in no other, first in
//      shared memory, then, once the two are published, in verifiable memory.
//      A read without a sub-graph covers them all by design, so the place is
//      read from the names of the graphs the asset lies in.
//   2. A message to a node that is off arrives, once, after the node is back.
//      Node 6 is stopped and restarted for it.
//
// "Not there" counts only after the same read has found what must be there.
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, LIBP2P_PORT_BASE, HARDHAT_PORT, and
// SUBGRAPH_WAIT_SEC (180) and MESSAGE_WAIT_SEC (300), the longest waits.
import { minedTransaction, publishShared, shareOne } from './lib/devnet-publish-one.mjs';
import { bare, checkRun, devnetFromEnv, until } from './lib/devnet-check-run.mjs';
import { inScope, sharedMemoryScope } from './lib/qa/member-sharing.mjs';

const GRAPH = 'devnet-test', WRITER = 1, READERS = [3, 6], RECIPIENT = 6;
const SUBGRAPH_WAIT = Number(process.env.SUBGRAPH_WAIT_SEC || 180);
// A waiting message is tried again after 5, 15, 30 and 60 s.
const MESSAGE_WAIT = Number(process.env.MESSAGE_WAIT_SEC || 300);
const rpcUrl = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`;
const stamp = Date.now().toString(36);
const predicate = `urn:subgraphs:${stamp}:says`;
const devnet = devnetFromEnv();
const { check, finish } = checkRun();

const notes = { name: `notes-${stamp}`, subGraphName: `notes-${stamp}` };
const plans = { name: `plans-${stamp}`, subGraphName: `plans-${stamp}` };
const root = { name: `root-${stamp}` };
const assets = [notes, plans, root];
for (const asset of assets) asset.subject = `urn:subgraphs:${asset.name}`;
const placeOf = asset => (asset.subGraphName ? `sub-graph ${asset.subGraphName}` : 'the graph itself');

/** The subjects of this run that a view of one sub-graph shows. */
async function shown(node, view, subGraphName) {
  const { rows, error } = await devnet.rows(node, { contextGraphId: GRAPH, view, subGraphName, sparql: `SELECT DISTINCT ?s WHERE { ?s <${predicate}> ?v }` });
  return error ? { error } : { subjects: rows.map(row => bare(row.s)).sort() };
}

/** Waits until each sub-graph's view shows its own asset, and then neither may show anything else. */
async function onlyTheirOwn(node, view) {
  const both = () => until(async () => {
    const views = await Promise.all([notes, plans].map(asset => shown(node, view, asset.subGraphName)));
    return { ok: [notes, plans].every((asset, i) => views[i].subjects?.includes(asset.subject)), views,
      why: views.map(({ subjects, error }) => error ?? `[${subjects}]`).join(' and ') };
  }, SUBGRAPH_WAIT);
  await both();
  // Only a read from after both had arrived can show the one in the view of the other.
  const { views } = await both();
  [notes, plans].forEach((asset, i) => {
    if (views[i].subjects.length !== 1) throw new Error(`${asset.subGraphName} shows ${views[i].subjects.join(', ')}, and only ${asset.subject} belongs there`);
  });
}

async function subGraphs() {
  const client = await devnet.client(WRITER);
  let graphId = null;
  const written = await check('node 1 shares one asset in each of two sub-graphs and one outside of them', async () => {
    for (const asset of assets) {
      if (asset.subGraphName) {
        ({ contextGraphId: graphId } = await devnet.ask(WRITER, 'POST', '/api/sub-graph/create', { contextGraphId: GRAPH, subGraphName: asset.subGraphName }));
      }
      await shareOne({ client, contextGraphId: GRAPH, ...asset,
        quads: [{ subject: asset.subject, predicate, object: JSON.stringify(asset.name), graph: '' }] });
    }
  });
  if (!written) throw new Error('nothing to look for on the other nodes');

  for (const node of READERS) {
    // First every asset has to be there; from then on each one's place counts.
    await check(`node ${node} holds each asset in the shared memory it was written to, and nowhere else`, async () => {
      const { places } = await until(async () => {
        const { rows, error } = await devnet.rows(node, { contextGraphId: GRAPH, includeContextGraphPartitions: true,
          sparql: `SELECT DISTINCT ?g ?s WHERE { GRAPH ?g { ?s <${predicate}> ?v } }` });
        if (error) return { ok: false, why: error };
        const missing = assets.filter(asset => !rows.some(row => bare(row.s) === asset.subject));
        return { ok: missing.length === 0, places: rows, why: `without ${missing.map(placeOf).join(' and ')}` };
      }, SUBGRAPH_WAIT);
      for (const asset of assets) {
        const wrong = places.filter(row => bare(row.s) === asset.subject && !inScope(row.g, sharedMemoryScope(graphId, asset.subGraphName)));
        if (wrong.length > 0) throw new Error(`the asset of ${placeOf(asset)} lies in ${wrong.map(row => bare(row.g)).join(', ')}`);
      }
      return `${places.length} graphs`;
    });
    await check(`node ${node}: the shared memory of each sub-graph shows its own asset only`, () => onlyTheirOwn(node, 'shared-working-memory'));
  }

  const published = await check('node 1 publishes the assets of the two sub-graphs', async () => {
    for (const asset of [notes, plans]) {
      await publishShared({ client, contextGraphId: GRAPH, ...asset, receipt: hash => minedTransaction(rpcUrl, hash) });
    }
  });
  if (!published) throw new Error('nothing to look for in verifiable memory');
  for (const node of READERS) {
    await check(`node ${node}: the verifiable memory of each sub-graph shows its own asset only`, () => onlyTheirOwn(node, 'verifiable-memory'));
  }
}

async function messages() {
  const [sender, recipient] = await Promise.all([WRITER, RECIPIENT].map(async node => (await devnet.ask(node, 'GET', '/api/agent/identity')).peerId));
  const send = text => devnet.ask(WRITER, 'POST', '/api/chat', { to: recipient, text });
  const count = async text => {
    const { status, json } = await devnet.api(RECIPIENT, 'GET', `/api/messages?peer=${sender}&direction=in&limit=200`);
    return status === 200 && Array.isArray(json?.messages) ? json.messages.filter(message => message.text === text).length : null;
  };
  const arrived = (text, seconds) => until(async () => {
    const times = await count(text);
    return { ok: times >= 1, why: times === null ? 'no list of messages' : 'the message is not in the list' };
  }, seconds);
  const [before, during, after] = ['before', 'during', 'after'].map(when => `message ${stamp} ${when} the stop`);

  const direct = await check(`a message reaches node ${RECIPIENT} while it is on`, async () => {
    const answer = await send(before);
    if (answer.delivered !== true) throw new Error(`the sender's answer: ${JSON.stringify(answer)}`);
    await arrived(before, 30);
  });
  if (!direct) throw new Error('without that, a message to the stopped node shows nothing');

  let off = true;
  try {
    await check(`node 1 keeps a message for node ${RECIPIENT}, which is off`, async () => {
      const stopped = await devnet.devnetSh(['stop-node', String(RECIPIENT)]);
      const open = devnet.nodePorts(RECIPIENT).filter(port => devnet.listening(port));
      if (stopped.status !== 0 || open.length > 0) throw new Error(`the node did not stop (exit ${stopped.status}, open ports: ${open})`);
      const answer = await send(during);
      if (answer.delivered !== false || answer.queued !== true) throw new Error(`the sender's answer: ${JSON.stringify(answer)}`);
    });
    await check(`the message arrives after the restart of node ${RECIPIENT}, once`, async () => {
      const started = await devnet.devnetSh(['restart-node', String(RECIPIENT)]);
      if (started.status !== 0) throw new Error(`the node did not start: ${started.output.slice(-300)}`);
      off = false;
      const back = Date.now();
      await arrived(during, MESSAGE_WAIT);
      const waited = Math.round((Date.now() - back) / 1000);
      // A later message has to arrive as well; by then a second copy of the first would show.
      await send(after);
      await arrived(after, MESSAGE_WAIT);
      for (const text of [before, during, after]) {
        const times = await count(text);
        if (times !== 1) throw new Error(`"${text}" is in the list ${times} times`);
      }
      return `${waited}s after the restart`;
    });
  } finally {
    if (off) await devnet.devnetSh(['restart-node', String(RECIPIENT)]);
  }
}

console.log('=== Sub-graphs on other nodes ===');
await check('the part ran to its end', subGraphs);
console.log('=== A message to a node that is off ===');
await check('the part ran to its end', messages);
process.exitCode = finish();
