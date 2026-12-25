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
//   5. Both nodes go back to their usual ports, also when a step has failed, and
//      on SIGINT or SIGTERM.
//
// A part ends at its first failed connection check: the ones after it would only
// use up their waits as well, and the time to go back would be missing.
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

/** The ports each moved node got, in their order. */
const given = new Map();
/** The ports a node has had in this run and no longer has. */
const formerPorts = node => [usualPort(node), ...given.get(node) ?? []].filter(port => port !== portOf(node));

/** Waits until a node is connected to another one and knows its present port, and no longer any port of `gone`. */
const knowsPresentPort = (node, other, gone = []) => until(async () => {
  const { connected, ports, why } = await view(node, other);
  return { ok: connected === true && ports.includes(portOf(other)) && !ports.some(port => gone.includes(port)), why: `${why}; it listens on ${portOf(other)}` };
}, MOVE_WAIT);

/** Has a node connect to another one of which it gets nothing but the peer ID. */
const connectByPeerId = (node, other, everyMs) => until(async () => {
  const answer = await devnet.api(node, 'POST', '/api/connect', { peerId: ids[other].peerId });
  return { ok: answer.status === 200 && answer.json?.connected === true, why: `node ${node} to node ${other}: ${brief(answer)}` };
}, MOVE_WAIT, everyMs);

/** The nodes this run has stopped and not yet started again on their usual port. */
const away = new Set();
/** Ends a running devnet.sh when a signal stops this script. */
const halt = new AbortController();
const devnetSh = (...args) => devnet.devnetSh(args.map(String), {}, 300_000, { signal: halt.signal });

async function stop(node) {
  const ports = [devnet.nodePorts(node)[0], portOf(node)];
  away.add(node);
  const { status, output } = await devnetSh('stop-node', node);
  const open = ports.filter(port => devnet.listening(port));
  if (status !== 0 || open.length > 0) throw new Error(`node ${node} did not stop (exit ${status}, open ports: [${open}]): ${output.slice(-300)}`);
}

/** Throws unless a node announces the port of its config.json, and none it had before. */
async function announces(node) {
  const { multiaddrs } = await devnet.ask(node, 'GET', '/api/status');
  const ports = directPorts(multiaddrs);
  if (!ports.includes(portOf(node)) || ports.some(port => formerPorts(node).includes(port))) throw new Error(`node ${node} announces the ports [${ports}], and its config.json has ${portOf(node)}`);
}

/** Starts a node with the port in its config.json, which devnet.sh leaves as it is. */
async function start(node) {
  const { status, output } = await devnetSh('restart-node', node);
  if (status !== 0) throw new Error(`node ${node} did not start: ${output.slice(-300)}`);
  if (portOf(node) === usualPort(node)) away.delete(node);
}

function setPort(node, port) {
  const config = devnet.nodeConfig(node);
  if (!config) throw new Error(`the config.json of node ${node} can't be read`);
  writeFileSync(join(devnet.nodeDir(node), 'config.json'), JSON.stringify({ ...config, listenPort: port }, null, 2));
}

/**
 * After a signal: every node that is away gets its usual port and starts.
 * Synchronous, so that nothing else goes on meanwhile. All ports come first, so
 * that they are right even when a start is cut short. The runner allows 300 s.
 */
function putBack() {
  const nodes = [...away];
  const step = (what, work) => {
    try { work(); console.log(`  ${what}`); } catch (error) { console.log(`  not done: ${what}: ${error?.message ?? error}`); }
  };
  for (const node of nodes) step(`node ${node} is set to its usual port`, () => setPort(node, usualPort(node)));
  for (const node of nodes) {
    step(`node ${node} is started`, () => {
      const { status, output } = devnet.devnetShSync(['restart-node', String(node)], 90_000);
      if (status !== 0) throw new Error(`exit ${status}: ${output.slice(-300)}`);
    });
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

function sparePort() {
  const taken = [...given.values()].flat();
  for (let port = usualPort(1) + 200; port < usualPort(1) + 220; port++) {
    if (!taken.includes(port) && !devnet.listening(port)) return port;
  }
  throw new Error('no free port for a node to move to');
}

/**
 * Stops a node and starts it on another port, while node 6 already looks for
 * it. Node 6 begins before the node is back, because a node that has started
 * also looks for the others itself. Answers with the outcome of that search,
 * which never rejects: { error }, or the { transport, direction } of the first
 * connection between the two, as the log of node 6 has it.
 */
async function moveOnce(node) {
  const others = without(NODES, node);
  // The saved address of a node is always the one with its usual port.
  if (given.has(node)) await connectByPeerId(SEEKER, node);
  else await devnet.connect(SEEKER, node);
  const port = sparePort();
  given.set(node, [...given.get(node) ?? [], port]);
  await stop(node);
  await until(async () => {
    const views = await Promise.all(others.map(other => view(other, node)));
    return { ok: views.every(({ connected, ports }) => connected === false && !ports.includes(port)), why: views.map(({ why }) => why).join('; ') };
  }, MOVE_WAIT);
  setPort(node, port);
  const logged = devnet.logSize(SEEKER);
  const opened = new RegExp(`Connection opened: ${ids[node].peerId.slice(-8)} transport=(\\w+) dir=(\\w+)`);
  const search = connectByPeerId(SEEKER, node, 1000).then(() => until(() => {
    const [line, transport, direction] = opened.exec(devnet.logSince(SEEKER, logged)) ?? [];
    return { ok: line !== undefined, transport, direction, why: `the log of node ${SEEKER} names no connection to node ${node}` };
  }, 10, 500)).catch(error => ({ error }));
  await start(node);
  await announces(node);
  return search;
}

/**
 * Moves a node, and once more to a further port if it reached node 6 before
 * node 6 reached it: that is no fault, but then node 6 had nothing to find.
 */
async function move(node) {
  const first = await moveOnce(node);
  if (first.direction !== 'inbound') return first;
  console.log(`  node ${node} connected to node ${SEEKER} first, so it moves once more`);
  return moveOnce(node);
}

/** Node 6 itself opened the connection to the moved node, and has learned its new port. */
async function found(node, { error, transport, direction }) {
  if (error) throw error;
  if (direction !== 'outbound') throw new Error(`in two moves node ${SEEKER} never opened the first connection itself; the last one was ${transport} and ${direction}`);
  await knowsPresentPort(SEEKER, node);
  return `the first connection was ${transport}`;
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

/** A check without which the rest of its part makes no sense: when it fails, the part ends. */
async function needed(name, work) {
  if (!await check(name, work)) throw new Error(`it ended at the failed check "${name}"`);
}

async function coreMoves() {
  let search;
  await needed(`node ${CORE} stops, is gone for every other node, and starts on another port`, async () => {
    search = await move(CORE);
    return `port ${portOf(CORE)} instead of ${usualPort(CORE)}`;
  });
  await needed(`node ${SEEKER} finds the moved Core by its peer ID and learns the new address`, () => found(CORE, search));
  for (const node of without(CORES, CORE)) {
    await needed(`node ${node} is connected to the moved Core and knows its new address only`, async () => {
      await knowsPresentPort(node, CORE, formerPorts(CORE));
    });
  }
  await needed(`a message from node ${SEEKER} reaches the moved Core`, () => messageArrives(SEEKER, CORE));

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
  await needed(`node ${EDGE} stops, is gone for every other node, and starts on another port`, async () => {
    search = await move(EDGE);
    return `port ${portOf(EDGE)} instead of ${usualPort(EDGE)}`;
  });
  await needed(`node ${SEEKER} finds the moved Edge by its peer ID and learns the new address`, () => found(EDGE, search));
  for (const node of without(CORES, CORE)) {
    await needed(`node ${node} is connected to the moved Edge and knows its new address only`, async () => {
      await knowsPresentPort(node, EDGE, formerPorts(EDGE));
    });
  }
  await needed(`a message from node ${SEEKER} reaches the moved Edge`, () => messageArrives(SEEKER, EDGE));
  await check(`what node ${SEEKER} shares reaches the moved Edge`, async () => {
    const next = asset(`share-${stamp}`);
    await shareOne({ client: await devnet.client(SEEKER), ...next });
    await holds(EDGE, next.name, 'shared-working-memory');
  });
  // The two moved nodes come last: neither has seen the other at its new address.
  await needed(`node ${EDGE}, whose list names the old address of node ${CORE}, is connected to it and knows the new one`, async () => {
    const listed = directPorts((devnet.nodeConfig(EDGE).bootstrapPeers ?? []).filter(address => address.endsWith(ids[CORE].peerId)));
    if (listed.length !== 1 || listed[0] === portOf(CORE)) throw new Error(`its list names the ports [${listed}] for node ${CORE}, which listens on ${portOf(CORE)}: no old address to test with`);
    await connectByPeerId(EDGE, CORE);
    await knowsPresentPort(EDGE, CORE);
  });
  await needed(`node ${CORE} is connected to the moved Edge and knows its new address only`, async () => {
    await knowsPresentPort(CORE, EDGE, formerPorts(EDGE));
  });
}

/** Every moved node back on its usual port, whatever happened before, and known there by all others. */
async function moveBack() {
  const nodes = [...given.keys()];
  if (nodes.length === 0) throw new Error('no node had moved');
  await everyStep(nodes.map(node => async () => {
    setPort(node, usualPort(node));
    await start(node);
  }));
  await everyStep(NODES.map(node => () => announces(node)));
  for (const node of nodes) {
    for (const other of without(NODES, node)) {
      await connectByPeerId(other, node);
      await knowsPresentPort(other, node, CORES.includes(other) ? formerPorts(node) : []);
    }
  }
}

console.log('=== A Core moves to another address ===');
await check('the part ran to its end', coreMoves);
console.log('=== An Edge moves to another address ===');
await check('the part ran to its end', edgeMoves);
console.log('=== Both go back ===');
await check('every node has its usual port again, and the others know it there', moveBack);
process.exitCode = finish();
