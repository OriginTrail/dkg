#!/usr/bin/env node
//
// A node gets another address while the others keep running, as a server does
// that moves to a new port or IP address. On a running six-node devnet:
//
//   1. Core 4 stops and starts on another P2P port. The other Cores are
//      connected to it again and know the new address, and no longer the old one.
//   2. Edge 6, which knew the Core under its old address, finds it by its peer
//      ID alone, and a message from there arrives.
//   3. The moved Core works: while Core 3 is off, a publish through Core 2 needs
//      the confirmation of Core 4 for its three. The transaction names Core 4,
//      and Core 4 then holds what was published.
//   4. Edge 5 moves too. The Cores know its new address, Edge 6 finds it, and
//      what Edge 6 shares reaches it. As Edge 5 starts with a list that still
//      names the old address of Core 4, it has to find that one as well.
//   5. Both nodes go back to their usual ports, also when a step has failed.
//
// How the others find a node here: over the relay (node 1) on which every
// node of a devnet holds a place. The one that looks still knows the relay
// address, from the last time the two were connected or from the profile in the
// `agents` graph, gets through to the node over it, and learns the new address
// there (libp2p's identify). A lookup in the DHT is not covered: that leaves out
// private addresses, and so do the profiles, and a devnet has no others.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, LIBP2P_PORT_BASE, HARDHAT_PORT, and
// MOVE_WAIT_SEC (120) and ASSET_WAIT_SEC (180), the longest waits for a
// connection and for an asset or a message.
import { readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { minedTransaction, publishOne, shareOne } from './lib/devnet-publish-one.mjs';
import { bare, checkRun, devnetFromEnv, everyStep, REPO_ROOT, until } from './lib/devnet-check-run.mjs';
import { brief } from './lib/member-sharing/devnet.mjs';

const { ethers } = createRequire(join(REPO_ROOT, 'packages/evm-module/package.json'))('ethers');
const GRAPH = 'devnet-test', NODES = [1, 2, 3, 4, 5, 6], CORES = [1, 2, 3, 4];
const CORE = 4, EDGE = 5, SEEKER = 6, PUBLISHER = 2, ABSENT = 3;
const MOVE_WAIT = Number(process.env.MOVE_WAIT_SEC || 120);
const ASSET_WAIT = Number(process.env.ASSET_WAIT_SEC || 180);
const rpcUrl = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`;
const provider = new ethers.JsonRpcProvider(rpcUrl, { chainId: 31337, name: 'localhost' }, { staticNetwork: true, cacheTimeout: -1 });
const lifecycle = new ethers.Interface(readFileSync(join(REPO_ROOT, 'packages/evm-module/abi/KnowledgeAssetsLifecycle.json'), 'utf8'));
const stamp = Date.now().toString(36);
const devnet = devnetFromEnv();
const { check, finish } = checkRun();

const usualPort = node => devnet.nodePorts(node)[1];
const portOf = node => devnet.nodeConfig(node)?.listenPort;
const without = (list, ...nodes) => list.filter(node => !nodes.includes(node));
/** The ports of the addresses that lead to a node itself, not over a relay. */
const directPorts = addresses => [...new Set(addresses.filter(address => !address.includes('/p2p-circuit'))
  .map(address => Number(/\/tcp\/(\d+)/.exec(address)?.[1])))];

// Peer ID and identity of every node; both stay the same when it moves.
const ids = Object.fromEntries(await Promise.all(NODES.map(async node => {
  const { peerId, identityId } = await devnet.ask(node, 'GET', '/api/status');
  if (portOf(node) !== usualPort(node)) throw new Error(`node ${node} is set to port ${portOf(node)}, not to its usual ${usualPort(node)}`);
  return [node, { peerId, identityId }];
})));

/** What a node knows about another one: whether they are connected, and under which ports it would dial it. */
async function view(node, other) {
  const answer = await devnet.api(node, 'GET', `/api/peer-info?peerId=${ids[other].peerId}`);
  if (answer.status !== 200) return { ports: [], why: `node ${node}: ${brief(answer)}` };
  const { connected, peerStore } = answer.json;
  const ports = directPorts(peerStore?.multiaddrs ?? []);
  return { connected, ports, why: `node ${node} is ${connected ? '' : 'not '}connected to node ${other} and knows it under the ports [${ports}]` };
}

/** Waits until a node is connected to another one and knows its present port, and no longer the port `gone`. */
const knowsPresentPort = (node, other, gone) => until(async () => {
  const { connected, ports, why } = await view(node, other);
  return { ok: connected === true && ports.includes(portOf(other)) && !ports.includes(gone), why: `${why}; it listens on ${portOf(other)}` };
}, MOVE_WAIT);

/** Has a node connect to another one of which it gets nothing but the peer ID. */
const connectByPeerId = (node, other) => until(async () => {
  const answer = await devnet.api(node, 'POST', '/api/connect', { peerId: ids[other].peerId });
  return { ok: answer.status === 200 && answer.json?.connected === true, why: `node ${node} to node ${other}: ${brief(answer)}` };
}, MOVE_WAIT);

async function stop(node) {
  const ports = [devnet.nodePorts(node)[0], portOf(node)];
  const { status, output } = await devnet.devnetSh(['stop-node', String(node)]);
  const open = ports.filter(port => devnet.listening(port));
  if (status !== 0 || open.length > 0) throw new Error(`node ${node} did not stop (exit ${status}, open ports: [${open}]): ${output.slice(-300)}`);
}

/** Throws unless a node announces the port of its config.json, and not the port `other`. */
async function announces(node, other) {
  const { multiaddrs } = await devnet.ask(node, 'GET', '/api/status');
  const ports = directPorts(multiaddrs);
  if (!ports.includes(portOf(node)) || ports.includes(other)) throw new Error(`node ${node} announces the ports [${ports}], and its config.json has ${portOf(node)}`);
}

/** Starts a node with the port in its config.json, which devnet.sh leaves as it is. */
async function start(node) {
  const { status, output } = await devnet.devnetSh(['restart-node', String(node)]);
  if (status !== 0) throw new Error(`node ${node} did not start: ${output.slice(-300)}`);
}

function setPort(node, port) {
  const config = devnet.nodeConfig(node);
  if (!config) throw new Error(`the config.json of node ${node} can't be read`);
  writeFileSync(join(devnet.nodeDir(node), 'config.json'), JSON.stringify({ ...config, listenPort: port }, null, 2));
}

/** Each moved node and the port it got. */
const moved = new Map();
function sparePort() {
  for (let port = usualPort(1) + 200; port < usualPort(1) + 220; port++) {
    if (![...moved.values()].includes(port) && !devnet.listening(port)) return port;
  }
  throw new Error('no free port for a node to move to');
}

/**
 * Stops a node and starts it on another port, while node 6 already looks for
 * it. Node 6 begins before the node is back, because a node that has started
 * also looks for the others itself. Answers with the outcome of that search,
 * which never rejects: { error }, or { logged }, where the log was before it.
 */
async function move(node) {
  const others = without(NODES, node);
  await devnet.connect(SEEKER, node);
  const port = sparePort();
  moved.set(node, port);
  await stop(node);
  await until(async () => {
    const views = await Promise.all(others.map(other => view(other, node)));
    return { ok: views.every(({ connected, ports }) => connected === false && !ports.includes(port)), why: views.map(({ why }) => why).join('; ') };
  }, MOVE_WAIT);
  setPort(node, port);
  const logged = devnet.logSize(SEEKER);
  const search = connectByPeerId(SEEKER, node).then(() => ({ logged }), error => ({ error }));
  await start(node);
  await announces(node, usualPort(node));
  return search;
}

/** Node 6 itself opened the connection to the moved node, and has learned its new port. */
async function found(node, { logged, error }) {
  if (error) throw error;
  const opened = new RegExp(`Connection opened: ${ids[node].peerId.slice(-8)} transport=(\\w+) dir=(\\w+)`).exec(devnet.logSince(SEEKER, logged));
  if (opened?.[2] !== 'outbound') throw new Error(`node ${SEEKER} did not open the first connection itself: ${opened?.[0] ?? 'its log names none'}`);
  await knowsPresentPort(SEEKER, node);
  return `the first connection was ${opened[1]}`;
}

/** A message from one node is in the list of the other, once. */
async function messageArrives(from, to) {
  const text = `message ${stamp} from node ${from} to node ${to}`;
  await devnet.ask(from, 'POST', '/api/chat', { to: ids[to].peerId, text });
  await until(async () => {
    const answer = await devnet.api(to, 'GET', `/api/messages?peer=${ids[from].peerId}&direction=in&limit=200`);
    const times = answer.json?.messages?.filter(message => message.text === text).length;
    return { ok: times === 1, why: times === undefined ? brief(answer) : `the message is in the list ${times} times` };
  }, ASSET_WAIT);
}

const asset = name => ({ name, contextGraphId: GRAPH, quads: [{ subject: `urn:moved:${name}`, predicate: 'http://schema.org/name', object: JSON.stringify(name), graph: '' }] });
/** Waits until a view of a node shows the content of an asset. */
const holds = (node, name, view) => until(async () => {
  const { rows, error } = await devnet.rows(node, { contextGraphId: GRAPH, view, sparql: `SELECT DISTINCT ?v WHERE { <urn:moved:${name}> <http://schema.org/name> ?v }` });
  const values = rows?.map(row => bare(row.v).replace(/^"|"$/g, ''));
  return { ok: values?.length === 1 && values[0] === name, why: error ?? `node ${node} shows [${values}]` };
}, ASSET_WAIT);

/** Publishes through a Core while another one is off, so that every Core left has to confirm. */
async function publishNeedingEveryCore() {
  const client = await devnet.client(PUBLISHER);
  let attempts = 0;
  // As a client would: a Core that has just started may still decline. Every attempt is a new asset.
  const { done } = await until(async () => {
    const next = asset(`publish-${stamp}-${++attempts}`);
    try {
      return { ok: true, done: { name: next.name, ...await publishOne({ client, ...next, receipt: hash => minedTransaction(rpcUrl, hash) }) } };
    } catch (error) { return { ok: false, why: `attempt ${attempts}: ${error.message}` }; }
  }, ASSET_WAIT, 5000);
  const call = lifecycle.parseTransaction({ data: (await provider.getTransaction(done.txHash)).data });
  const confirmed = call?.args[0].identityIds?.map(String) ?? [];
  if (!confirmed.includes(ids[CORE].identityId)) throw new Error(`transaction ${done.txHash} names the identities [${confirmed}], and node ${CORE} is ${ids[CORE].identityId}`);
  return { name: done.name, seen: `identities ${confirmed.join(', ')}, attempt ${attempts}` };
}

async function coreMoves() {
  let search;
  const started = await check(`node ${CORE} stops, is gone for every other node, and starts on another port`, async () => {
    search = await move(CORE);
    return `port ${portOf(CORE)} instead of ${usualPort(CORE)}`;
  });
  if (!started) throw new Error('without a moved Core there is nothing more to check');
  for (const node of without(CORES, CORE)) {
    await check(`node ${node} is connected to the moved Core and knows its new address only`, async () => {
      await knowsPresentPort(node, CORE, usualPort(CORE));
    });
  }
  await check(`node ${SEEKER} finds the moved Core by its peer ID and learns the new address`, () => found(CORE, search));
  await check(`a message from node ${SEEKER} reaches the moved Core`, () => messageArrives(SEEKER, CORE));

  let published;
  try {
    await check(`with node ${ABSENT} off, a publish through node ${PUBLISHER} is confirmed by the moved Core`, async () => {
      await stop(ABSENT);
      published = await publishNeedingEveryCore();
      return published.seen;
    });
  } finally {
    await check(`node ${ABSENT} is back`, () => start(ABSENT));
  }
  await check('the moved Core holds what was published', async () => {
    if (!published) throw new Error('nothing was published');
    await holds(CORE, published.name, 'verifiable-memory');
  });
}

async function edgeMoves() {
  let search;
  const started = await check(`node ${EDGE} stops, is gone for every other node, and starts on another port`, async () => {
    search = await move(EDGE);
    return `port ${portOf(EDGE)} instead of ${usualPort(EDGE)}`;
  });
  if (!started) throw new Error('without a moved Edge there is nothing more to check');
  await check(`node ${EDGE}, whose list names the old address of node ${CORE}, is connected to it and knows the new one`, async () => {
    const listed = directPorts((devnet.nodeConfig(EDGE).bootstrapPeers ?? []).filter(address => address.endsWith(ids[CORE].peerId)));
    if (listed.length !== 1 || listed[0] === portOf(CORE)) throw new Error(`its list names the ports [${listed}] for node ${CORE}, which listens on ${portOf(CORE)}: no old address to test with`);
    await connectByPeerId(EDGE, CORE);
    await knowsPresentPort(EDGE, CORE);
  });
  for (const node of CORES) {
    await check(`node ${node} is connected to the moved Edge and knows its new address only`, async () => {
      await knowsPresentPort(node, EDGE, usualPort(EDGE));
    });
  }
  await check(`node ${SEEKER} finds the moved Edge by its peer ID and learns the new address`, () => found(EDGE, search));
  await check(`a message from node ${SEEKER} reaches the moved Edge`, () => messageArrives(SEEKER, EDGE));
  await check(`what node ${SEEKER} shares reaches the moved Edge`, async () => {
    const next = asset(`share-${stamp}`);
    await shareOne({ client: await devnet.client(SEEKER), ...next });
    await holds(EDGE, next.name, 'shared-working-memory');
  });
}

/** Every moved node back on its usual port, whatever happened before, and known there by all others. */
async function moveBack() {
  const nodes = [...moved.keys()];
  if (nodes.length === 0) throw new Error('no node had moved');
  await everyStep(nodes.map(node => async () => {
    setPort(node, usualPort(node));
    await start(node);
  }));
  await everyStep(NODES.map(node => () => announces(node, moved.get(node))));
  await everyStep(nodes.flatMap(node => without(NODES, node).map(other => async () => {
    await connectByPeerId(other, node);
    await knowsPresentPort(other, node, CORES.includes(other) ? moved.get(node) : undefined);
  })));
}

console.log('=== A Core moves to another address ===');
await check('the part ran to its end', coreMoves);
console.log('=== An Edge moves to another address ===');
await check('the part ran to its end', edgeMoves);
console.log('=== Both go back ===');
await check('every node has its usual port again, and the others know it there', moveBack);
process.exitCode = finish();
