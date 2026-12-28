#!/usr/bin/env node
//
// Settings of an operator that decide how a node shares, confirms, relays and
// answers. On a running six-node devnet, with one more node of its own, which
// gets the first free number from 7 on and is called Edge 7 here:
//
//   1. largeLiteralStorage: Edge 7 keeps a long text of its shared memory in a
//      file, and in its store only a reference to it. A short text stays in the
//      store. The long one comes back exactly, on another node as well and after
//      a restart.
//   2. enableRelayServer, relayServerCapacity and preferredRelays: Edge 7 relays
//      and reports its number of places, and Core 4 doesn't relay. Edges 5 and 6
//      have Core 4 as `relay` and only prefer Edge 7, so without the preference
//      they would have no place there. A message between the two takes the way
//      over node 7 and no other.
//   3. corsOrigins and queryAccess: which web pages Core 4 lets read its answers
//      and change something, and which nodes may ask it about a graph. The other
//      nodes, without these settings, do the opposite. About a graph that is
//      neither in a node's list nor public on chain, Core 4 with defaultPolicy
//      deny refuses to answer, and Edge 7 with defaultPolicy public answers.
//   4. vmReconcilerEnabled: false: Core 4 confirms no public publish. With Core 3
//      off too few are left, and the answer names the reason of Core 4. Once Core
//      3 is back the publish is confirmed without Core 4.
//   5. swmAwaitCuratorAck: while Core 3, the curator of a private graph, is off,
//      member 6 with the setting is told that the curator has not confirmed its
//      share. Until then node 6 has nothing of it but the draft, and member 5
//      nothing at all. The share is not taken back: node 6 tries again by itself,
//      and its first message may arrive late. Once Core 3 is back, all three have
//      it. Member 5 without the setting has its own share at once, and Core 3
//      gets it later.
//   6. messengerOutboxDrain: a message to a node that is off waits. When the node
//      is back, Edge 5 leaves out the one that is larger than its limit, and
//      sends it once the limit is gone. Edge 6, without a limit, sends its own.
//   7. With all of this set, and on Core 4 also the changelog of the store on and
//      its reserved slots off: create, share, publish, update, and read on other
//      nodes, and share and read on Core 4. Core 4 has store.graphSetIndex on as
//      well, but nothing outside the node shows whether it works with it.
//   8. Every setting goes back and node 7 is removed, also when a step has failed
//      and on SIGINT or SIGTERM. All nodes are connected again, Core 4 gets what
//      it missed, and the large message arrives.
//
// What stays: the assets and messages, the private graph on nodes 3, 5 and 6 and
// a small public one on node 4 (followed only by the nodes that made them), and
// the entries of Core 4's changelog. After a failure also the log of node 7 in
// $DEVNET_DIR/sharing-settings, and perhaps large messages that still wait in
// the outboxes of nodes 5 and 6.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, LIBP2P_PORT_BASE, HARDHAT_PORT, and
// ASSET_WAIT_SEC (180) and CONNECT_WAIT_SEC (120), the longest waits for an
// asset or a message (an update gets 7/3 of it), and for a connection or an answer.
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { request } from 'node:http';
import { join } from 'node:path';
import { minedTransaction, publishShared, shareOne } from './lib/devnet-publish-one.mjs';
import { bare, checkRun, devnetFromEnv, everyStep, until } from './lib/devnet-check-run.mjs';
import { membersBack, sharedCopies, textOf, waysTo } from './lib/devnet-sharing-settings.mjs';
import { brief } from './lib/member-sharing/devnet.mjs';
import { DEAD_DIRECT_ADDRESS } from './lib/one-graph/profile.mjs';

const GRAPH = 'devnet-test', NODES = [1, 2, 3, 4, 5, 6], CORES = [1, 2, 3, 4];
const USUAL = 1, PUBLISHER = 2, CURATOR = 3, CORE = 4, SENDER = 5, STRICT = 6;
const ASSET_WAIT = Number(process.env.ASSET_WAIT_SEC || 180);
// A node that missed the message about an update asks for it in rounds, and one round can find no node that has it yet.
const UPDATE_WAIT = Math.ceil(ASSET_WAIT * 7 / 3);
const WAIT = Number(process.env.CONNECT_WAIT_SEC || 120);
const LITERAL_LIMIT = 4096, RELAY_PLACES = 64, MESSAGE_LIMIT = 20_000;
const HOP = '/libp2p/circuit/relay/0.2.0/hop';
const PAGE = 'https://notes.example', OTHER_PAGE = 'https://elsewhere.example';
const MARK = '.sharing-settings';
const rpcUrl = `http://127.0.0.1:${process.env.HARDHAT_PORT || 8545}`;
const stamp = Date.now().toString(36);
const devnet = devnetFromEnv();
const { check, finish } = checkRun();
/** The number of the node this run adds. */
const OWN = [7, 8, 9, 10].find(node => !existsSync(devnet.nodeDir(node)) && !devnet.nodePorts(node).some(port => devnet.listening(port)));
if (!OWN) throw new Error('no free number for an extra node: a folder or a port of each of 7 to 10 is taken');

const status = node => devnet.ask(node, 'GET', '/api/status');
const ids = Object.fromEntries(await Promise.all(NODES.map(async node => [node, (await status(node)).peerId])));

/** About 50,000 bytes, below the limit of 60,000, with what a text file has: quotes, backslashes, umlauts and line breaks. */
const longText = what => Array.from({ length: 600 }, (_, i) => `${what} ${stamp}, line ${i}: "quoted" \\ für alle, ${'word '.repeat(6)}`).join('\n');
const inShort = text => (text.length > 60 ? `${JSON.stringify(text.slice(0, 40))} and ${text.length - 40} more characters` : JSON.stringify(text));

/** A check without which the rest of its part makes no sense: when it fails, the part ends. */
async function needed(name, work) {
  if (!await check(name, work)) throw new Error(`it ended at the failed check "${name}"`);
}
const part = async (title, work) => {
  console.log(`=== ${title} ===`);
  return check('the part ran to its end', work);
};

/** Waits like `until`, for a check that has nothing to add to its name. */
const comesTrue = async (...wait) => { await until(...wait); };

// ───────────── starting and stopping nodes, and their settings ─────────────

/** What the config.json of a node held before this run set something there, and which members it set. */
const changed = new Map();
/** The nodes this run has stopped and not started again. */
const away = new Set();
let ownNode = false;
/** Where the log of the added node is kept until the run has passed. */
const kept = join(devnet.dir, 'sharing-settings'), keptLog = join(kept, `node${OWN}-${stamp}.log`);
/** Ends a running devnet.sh when a signal stops this script. */
const halt = new AbortController();
const devnetSh = (args, env = {}) => devnet.devnetSh(args.map(String), env, 300_000, { signal: halt.signal });
const fileOf = (node, name) => join(devnet.nodeDir(node), name);

async function stop(node) {
  const ports = devnet.nodePorts(node);
  away.add(node);
  const { status: exit, output } = await devnetSh(['stop-node', node]);
  const open = ports.filter(port => devnet.listening(port));
  if (exit !== 0 || open.length > 0) throw new Error(`node ${node} did not stop (exit ${exit}, open ports: [${open}]): ${output.slice(-300)}`);
}

async function start(node) {
  const { status: exit, output } = await devnetSh(['restart-node', node]);
  if (exit !== 0) throw new Error(`node ${node} did not start: ${output.slice(-300)}`);
  await status(node);
  away.delete(node);
}

/** Restarts a node with these members in its config.json. devnet.sh puts them there on every start, over its own. */
async function startWith(node, settings) {
  if (existsSync(fileOf(node, 'addnode-overrides.json'))) throw new Error(`node ${node} already has settings of another run`);
  const before = devnet.nodeConfig(node);
  if (!before) throw new Error(`the config.json of node ${node} can't be read`);
  changed.set(node, { before, members: Object.keys(settings) });
  writeFileSync(fileOf(node, 'addnode-overrides.json'), JSON.stringify(settings));
  await start(node);
}

async function addOwnNode() {
  ownNode = true;
  // No `store`: the setting for long texts works on the embedded store, which is the default without one.
  const { status: exit, output } = await devnetSh(['addnode', OWN, 'edge'], {
    DEVNET_ADDNODE_MARK_NAME: MARK, DEVNET_ADDNODE_MARK_TEXT: stamp,
    DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify({ largeLiteralStorage: { enabled: true, thresholdBytes: LITERAL_LIMIT },
      enableRelayServer: true, relayServerCapacity: RELAY_PLACES, queryAccess: { defaultPolicy: 'public' } }),
  });
  if (exit !== 0) throw new Error(`node ${OWN} did not start: ${output.slice(-300)}`);
  const { peerId, nodeRole, storeBackend } = await status(OWN);
  ids[OWN] = peerId;
  if (nodeRole !== 'edge' || storeBackend !== 'oxigraph-worker') throw new Error(`node ${OWN} is a ${nodeRole} node on ${storeBackend}`);
}

/**
 * Every setting back and every node running, whatever happened before.
 * Synchronous, because it also runs from a signal handler, for which the runner
 * allows 300 s. All configs come first, so that they are right even when a
 * start is cut short. Answers with what could not be done.
 */
function putBack(startMs) {
  const failed = [];
  const step = (what, work) => {
    try { work(); console.log(`  ${what}`); } catch (error) { failed.push(`${what}: ${error?.message ?? error}`); console.log(`  not done: ${failed.at(-1)}`); }
  };
  const restart = [...new Set([...changed.keys(), ...away])].filter(node => node !== OWN).sort();
  for (const [node, { before, members }] of changed) {
    step(`node ${node} gets its settings back`, () => {
      rmSync(fileOf(node, 'addnode-overrides.json'), { force: true });
      writeFileSync(fileOf(node, 'config.json'), JSON.stringify(membersBack(devnet.nodeConfig(node) ?? before, before, members), null, 2));
    });
  }
  for (const node of restart) {
    step(`node ${node} is started`, () => {
      const { status: exit, output } = devnet.devnetShSync(['restart-node', String(node)], startMs);
      if (exit !== 0) throw new Error(`exit ${exit}: ${output.slice(-300)}`);
      away.delete(node);
    });
  }
  // Only a folder that carries the mark of this run is ours to remove.
  if (ownNode && existsSync(fileOf(OWN, MARK)) && readFileSync(fileOf(OWN, MARK), 'utf8').trim() === stamp) {
    step(`node ${OWN} is removed`, () => {
      devnet.devnetShSync(['stop-node', String(OWN)], 60_000);
      const open = devnet.nodePorts(OWN).filter(port => devnet.listening(port));
      if (open.length > 0) throw new Error(`it still listens on ${open}`);
      mkdirSync(kept, { recursive: true });
      if (existsSync(fileOf(OWN, 'daemon.log'))) copyFileSync(fileOf(OWN, 'daemon.log'), keptLog);
      rmSync(devnet.nodeDir(OWN), { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
      ownNode = false;
      away.delete(OWN);
    });
  }
  return failed;
}
// `on` and not `once`: a second signal must not end the script while it puts the nodes back.
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    console.log(`stopped by ${signal}`);
    halt.abort();
    putBack(55_000);
    process.exit(code);
  });
}

// ───────────── assets and messages ─────────────

const assetPath = (name, verb) => `/api/knowledge-assets/${encodeURIComponent(name)}/${verb}`;
const PREDICATES = { name: 'http://schema.org/name', text: 'http://schema.org/text' };
/** An asset whose subject has these values: { name, text }. */
const asset = (what, values, contextGraphId = GRAPH) => {
  const name = `${what}-${stamp}`, subject = `urn:sharing-settings:${name}`;
  return { name, subject, contextGraphId, values, quads: quadsOf(subject, values) };
};
const quadsOf = (subject, values) => Object.entries(values).map(([key, value]) => ({ subject, predicate: PREDICATES[key], object: JSON.stringify(value), graph: '' }));

/** Shares an asset; a node that has just started and doesn't know the graph yet is asked again. */
const share = async (node, { name, contextGraphId, quads }) => {
  const client = await devnet.client(node);
  await until(async () => {
    try { await shareOne({ client, name, contextGraphId, quads }); return { ok: true }; } catch (error) {
      if (!/CONTEXT_GRAPH_NOT_FOUND|not found|unknown context graph/i.test(error.message)) throw error;
      return { ok: false, why: error.message };
    }
  }, WAIT, 3000);
};

/** The values a view of a node shows for the subject of an asset: { name: […], text: […] }. */
async function valuesOn(node, { subject, contextGraphId }, view) {
  const { rows, error } = await devnet.rows(node, { contextGraphId, view, sparql: `SELECT DISTINCT ?p ?v WHERE { <${subject}> ?p ?v }` });
  if (error) return { error };
  return Object.fromEntries(Object.entries(PREDICATES).map(([key, predicate]) =>
    [key, rows.filter(row => bare(row.p) === predicate).map(row => textOf(row.v))]));
}
/** Waits until a view of a node shows exactly the values of an asset, each once. */
const shows = (node, wanted, view, seconds = ASSET_WAIT) => comesTrue(async () => {
  const { error, ...seen } = await valuesOn(node, wanted, view);
  const right = !error && Object.entries(wanted.values).every(([key, value]) => seen[key].length === 1 && seen[key][0] === value);
  return { ok: right, why: `node ${node}: ${error ?? Object.entries(seen).map(([key, all]) => `${key} [${all.map(inShort)}]`).join(', ')}` };
}, seconds);
const SHARED = 'shared-working-memory', PUBLISHED = 'verifiable-memory';

/** Throws when a view of a node shows any value of an asset. That this way of looking finds something has to be shown beside it. */
async function showsNothingOf(node, unwanted, view) {
  const { error, ...seen } = await valuesOn(node, unwanted, view);
  if (error || Object.values(seen).some(all => all.length > 0)) throw new Error(`node ${node}: ${error ?? JSON.stringify(seen).slice(0, 300)}`);
}

const publish = (node, { name, contextGraphId }) => devnet.api(node, 'POST', assetPath(name, 'vm/publish'), { contextGraphId }, { timeoutMs: 240_000 });

const send = (from, to, text) => devnet.ask(from, 'POST', '/api/chat', { to: ids[to], text });
/** How often a message is in the list of a node; throws when the list can't be read. */
async function timesArrived(from, to, text) {
  const { messages } = await devnet.ask(to, 'GET', `/api/messages?peer=${ids[from]}&direction=in&limit=200`);
  if (!Array.isArray(messages)) throw new Error(`node ${to} has no list of messages`);
  return messages.filter(message => message.text === text).length;
}
const arrives = (from, to, text, seconds = ASSET_WAIT) => comesTrue(async () => {
  const times = await timesArrived(from, to, text).catch(error => error.message);
  return { ok: times === 1, why: `the message ${inShort(text)} of node ${from} on node ${to}: ${typeof times === 'number' ? `${times} times` : times}` };
}, seconds);

// ───────────── 1. long texts ─────────────

/** The file in which a node keeps this text outside its store, named by the SHA-256 of its content. */
function fileWith(node, text) {
  const dir = fileOf(node, 'literal-blobs');
  const files = existsSync(dir) ? readdirSync(dir).filter(name => /^[0-9a-f]{64}$/.test(name)) : [];
  const file = files.find(name => textOf(readFileSync(join(dir, name), 'utf8')) === text);
  if (!file) throw new Error(`node ${node} has no file with ${inShort(text)} among the ${files.length} in ${dir}`);
  const hash = createHash('sha256').update(readFileSync(join(dir, file))).digest('hex');
  if (hash !== file) throw new Error(`the file ${file} has a content with the hash ${hash}`);
  return file;
}

const ownText = asset('long-text', { name: 'a short one', text: longText('of node 7') });
const theirText = asset('their-long-text', { name: 'a short one too', text: longText('of node 5') });

async function longTexts() {
  await needed(`node ${OWN} joins as an Edge with largeLiteralStorage from ${LITERAL_LIMIT} bytes on`, addOwnNode);
  await needed(`node ${OWN} shares a long text and shows it exactly`, async () => {
    await share(OWN, ownText);
    await shows(OWN, ownText, SHARED);
    return `${Buffer.byteLength(ownText.values.text)} bytes`;
  });
  await check('the long text lies in a file beside the store', () => fileWith(OWN, ownText.values.text));
  await check(`node ${PUBLISHER}, which has another kind of store, gets the text itself and not the reference`, () => shows(PUBLISHER, ownText, SHARED));
  await check(`what node ${SENDER} shares is kept the same way on node ${OWN}`, async () => {
    await share(SENDER, theirText);
    await shows(OWN, theirText, SHARED);
    return fileWith(OWN, theirText.values.text);
  });
  await check('its store has a reference in place of each long text, and the short ones as they are', async () => {
    // Read while the node is off: only then is everything in the file of the embedded store.
    await stop(OWN);
    const store = readFileSync(fileOf(OWN, 'store.nq'), 'utf8');
    for (const { subject, values } of [ownText, theirText]) {
      const copies = sharedCopies(store, subject), of = key => copies.filter(({ predicate }) => predicate === PREDICATES[key]).map(({ object }) => object);
      const reference = `"sha256:${fileWith(OWN, values.text)}"^^<http://dkg.io/ontology/externalLiteralRef>`;
      if (of('name').length === 0 || of('name').some(object => textOf(object) !== values.name)) throw new Error(`the short text of ${subject} is there as [${of('name').map(inShort)}]`);
      if (of('text').length === 0 || of('text').some(object => object !== reference)) throw new Error(`the long text of ${subject} is there as [${of('text').map(inShort)}]`);
    }
  });
  await check(`after a restart node ${OWN} shows both texts exactly`, async () => {
    await start(OWN);
    for (const text of [ownText, theirText]) await shows(OWN, text, SHARED);
  });
}

// ───────────── 2. relays ─────────────

/** Waits until exactly these nodes offer to relay, as another node has learned it from them. */
const relaysAre = (nodes, relays) => comesTrue(async () => {
  const learned = await Promise.all(nodes.map(async node => {
    const from = node === USUAL ? PUBLISHER : USUAL;
    const answer = await devnet.api(from, 'GET', `/api/peer-info?peerId=${ids[node]}`);
    return { node, known: answer.json?.connected === true && answer.json.protocols?.length > 0, relays: answer.json?.protocols?.includes(HOP) === true };
  }));
  const wrong = learned.filter(({ node, known, relays: does }) => !known || does !== relays.includes(node));
  return { ok: wrong.length === 0, why: wrong.map(({ node, known, relays: does }) => `node ${node} ${known ? `${does ? 'relays' : "doesn't relay"}` : 'is not connected'}`).join(', ') };
}, WAIT);

const over = (relay, target) => `${devnet.multiaddrOf(relay)}/p2p-circuit/p2p/${ids[target]}`;
async function ways(from, to) {
  const { connections } = await devnet.ask(from, 'GET', '/api/connections');
  return waysTo(connections, ids[to]);
}
const named = relay => Object.keys(ids).find(node => ids[node] === relay) ?? relay;

async function relays() {
  await check(`as seen by others, Edge ${OWN} relays and Core ${CORE} doesn't; the other Cores do and the other Edges don't`,
    () => relaysAre([...NODES, OWN], [1, 2, 3, OWN]));
  await needed(`Edges ${SENDER} and ${STRICT}, which prefer node ${OWN} as a relay, have their places there, and Core ${CORE} gives none`, async () => {
    const { places } = await until(async () => {
      const answer = await devnet.api(OWN, 'GET', '/api/relay/stats');
      const holders = answer.json?.reservations?.map(({ peerId }) => peerId) ?? [];
      return { ok: [SENDER, STRICT].every(node => holders.includes(ids[node])), places: holders,
        why: answer.status === 200 ? `node ${OWN} has given places to the nodes [${holders.map(named)}]` : brief(answer) };
    }, WAIT);
    const [own, without, usual] = (await Promise.all([OWN, CORE, USUAL].map(status))).map(answer => answer.relay);
    if (own.reservationCapacity !== RELAY_PLACES) throw new Error(`node ${OWN} reports ${own.reservationCapacity} places, and relayServerCapacity is ${RELAY_PLACES}`);
    if (without.reservationCapacity !== null || without.reservationsHeld !== 0) throw new Error(`Core ${CORE} has ${without.reservationsHeld} of ${without.reservationCapacity} places given`);
    if (!(usual.reservationCapacity > 0) || usual.reservationCapacity === RELAY_PLACES) throw new Error(`Core ${USUAL}, without the setting, reports ${usual.reservationCapacity} places`);
    return `places of nodes ${places.map(named)}; it reports ${own.reservationCapacity} in all, and Core ${USUAL} ${usual.reservationCapacity}`;
  });
  await check(`node ${SENDER} doesn't get through to node ${STRICT} over Core ${CORE}, which refuses to relay`, async () => {
    // A direct connection would be the answer without a new attempt. One over a relay is limited in time and
    // bytes, and the node tries anew beside it: so the two may have found each other over node 7 already.
    const wrongWay = async when => {
      const others = (await ways(SENDER, STRICT)).filter(way => way !== ids[OWN]);
      if (others.length > 0) throw new Error(`${when} connected over [${others.map(named)}]`);
    };
    await wrongWay('before it');
    const { seen } = await until(async () => {
      const answer = await devnet.api(SENDER, 'POST', '/api/connect', { multiaddr: over(CORE, STRICT) });
      await wrongWay('after it');
      return { ok: answer.status === 400 && answer.text.includes(`could not negotiate ${HOP}`), seen: brief(answer), why: brief(answer) };
    }, WAIT, 5000);
    return seen.slice(0, 130);
  });
  await check(`a message from node ${SENDER} reaches node ${STRICT} over node ${OWN} and nothing else`, async () => {
    const onlyOverOwn = async () => {
      const seen = await ways(SENDER, STRICT);
      return { ok: seen.length > 0 && seen.every(way => way === ids[OWN]), why: `connected over [${seen.map(named)}]` };
    };
    await until(async () => {
      const answer = await devnet.api(SENDER, 'POST', '/api/connect', { multiaddr: over(OWN, STRICT) });
      const now = await onlyOverOwn();
      return { ...now, why: `${now.why}, ${brief(answer)}` };
    }, WAIT, 5000);
    const text = `message ${stamp} over an Edge`;
    const answer = await send(SENDER, STRICT, text);
    if (answer.delivered !== true) throw new Error(`the sender's answer: ${JSON.stringify(answer).slice(0, 300)}`);
    await arrives(SENDER, STRICT, text, 30);
    const after = await onlyOverOwn();
    if (!after.ok) throw new Error(`afterwards ${after.why}`);
  });
}

// ───────────── 3. who may read ─────────────

/** A request as a browser sends it for a page of this origin. */
const fromPage = (node, origin, method, path, body) => new Promise((resolve, reject) => {
  const sent = request({ host: '127.0.0.1', port: devnet.nodePorts(node)[0], method, path, timeout: 30_000,
    headers: { origin, authorization: `Bearer ${devnet.adminToken}`, 'content-type': 'application/json' } }, answer => {
    let text = '';
    answer.on('data', chunk => { text += chunk; });
    answer.on('end', () => resolve({ status: answer.statusCode, text, allowed: answer.headers['access-control-allow-origin'] ?? null, vary: answer.headers.vary ?? '' }));
  });
  sent.on('timeout', () => sent.destroy(new Error(`node ${node} ${method} ${path}: no answer in 30 s`)));
  sent.on('error', reject);
  sent.end(body === undefined ? undefined : JSON.stringify(body));
});

async function pages() {
  const question = { contextGraphId: GRAPH, sparql: 'SELECT ?s WHERE { ?s ?p ?o } LIMIT 1' };
  const cases = [[CORE, PAGE, true], [CORE, OTHER_PAGE, false], [USUAL, PAGE, false]];
  for (const [node, origin, may] of cases) {
    await check(`node ${node} ${node === CORE ? `with corsOrigins ${PAGE}` : 'without corsOrigins'} ${may ? 'lets' : "doesn't let"} a page of ${origin} read and change something`, async () => {
      const read = await fromPage(node, origin, 'GET', '/api/status');
      const asked = await fromPage(node, origin, 'OPTIONS', '/api/query');
      const wrote = await fromPage(node, origin, 'POST', '/api/query', question);
      const seen = `read ${read.status} for ${read.allowed}, question before a request ${asked.status} for ${asked.allowed}, request ${wrote.status} ${may ? '' : wrote.text.slice(0, 80)}`;
      const right = may
        ? read.status === 200 && read.allowed === origin && /origin/i.test(read.vary) && asked.status === 204 && asked.allowed === origin && wrote.status === 200 && wrote.allowed === origin
        : read.allowed === null && asked.status === 403 && asked.allowed === null && wrote.status === 403 && JSON.parse(wrote.text).code === 'ORIGIN_NOT_ALLOWED';
      if (!right) throw new Error(seen);
      return seen;
    });
  }
}

const early = asset('early', { name: `published before the settings ${stamp}` });

async function remoteQuestions() {
  const ask = (from, to, { contextGraphId, subject } = early) => devnet.api(from, 'POST', '/api/query-remote', { peerId: ids[to], lookupType: 'ENTITY_TRIPLES', contextGraphId, entityUri: subject });
  const answered = (from, to) => comesTrue(async () => {
    const answer = await ask(from, to);
    return { ok: answer.json?.status === 'OK' && String(answer.json.ntriples).includes(early.values.name), why: `node ${from} asks node ${to}: ${brief(answer)}` };
  }, WAIT, 3000);
  await check(`Core ${CORE}, whose queryAccess lists node ${USUAL} for the graph, answers node ${USUAL}`, () => answered(USUAL, CORE));
  await check(`Core ${CURATOR}, without queryAccess, answers node ${PUBLISHER} about the public graph`, () => answered(PUBLISHER, CURATOR));
  await check(`Core ${CORE} answers node ${PUBLISHER}, which its list leaves out, with nothing but the reason`, async () => {
    const answer = await ask(PUBLISHER, CORE);
    if (answer.json?.status !== 'ACCESS_DENIED' || answer.json.ntriples || !answer.json.error) throw new Error(brief(answer));
    return answer.json.error;
  });
  /** An asset in a public graph that only this node has. A graph that is public on chain is answered about under every policy, so this one isn't registered. */
  const unlistedOn = async node => {
    const id = `sharing-settings-unlisted-${node}-${stamp}`;
    const made = await devnet.ask(node, 'POST', '/api/context-graph/create', { id, name: `unlisted ${node} ${stamp}`, accessPolicy: 0, publishPolicy: 1, register: false });
    if (made.created !== id || made.onChainId) throw new Error(`the graph: ${JSON.stringify(made).slice(0, 300)}`);
    const unlisted = asset(`unlisted-${node}`, { name: `in a graph without an entry ${stamp}` }, id);
    await share(node, unlisted);
    await shows(node, unlisted, SHARED);
    return unlisted;
  };
  await check(`Core ${CORE} with defaultPolicy deny refuses to answer node ${USUAL} about a graph that is neither in its list nor on chain`, async () => {
    const answer = await ask(USUAL, CORE, await unlistedOn(CORE));
    if (answer.json?.status !== 'ACCESS_DENIED' || answer.json.ntriples || !/is not queryable/.test(answer.json.error)) throw new Error(brief(answer));
    return answer.json.error;
  });
  await check(`node ${OWN} with defaultPolicy public answers node ${USUAL} about such a graph of its own`, async () => {
    const unlisted = await unlistedOn(OWN);
    const { seen } = await until(async () => {
      const answer = await ask(USUAL, OWN, unlisted);
      return { ok: answer.json?.status === 'OK', seen: answer.json?.resultCount, why: brief(answer) };
    }, WAIT, 3000);
    // Nodes ask each other only about what is published, and nothing can be in a graph that isn't on chain.
    if (seen !== 0) throw new Error(`it has ${seen} results`);
    return 'it has nothing published there';
  });
}

// ───────────── 4. to 6. while Core 3 is off ─────────────

let privateGraph;
/** Who follows the private graph since this run: { node, id }. */
const follows = [];
const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

/** A member the graph names asks to join it, and follows it once its own node knows the members. */
async function joinPrivateGraph(member, id, theirs) {
  await devnet.connect(member, CURATOR);
  const route = `/api/context-graph/${encodeURIComponent(id)}`;
  const { delegation } = await devnet.ask(member, 'POST', `${route}/sign-join`, {});
  const asked = (method, path, body, good) => until(async () => {
    const answer = await devnet.api(member, method, path, body);
    return { ok: answer.status === 200 && good(answer.json), why: `node ${member} ${path}: ${brief(answer)}` };
  }, WAIT, 5000);
  await asked('POST', `${route}/request-join`, { delegation, curatorPeerId: ids[CURATOR] }, json => json?.alreadyMember === true);
  await asked('GET', `${route}/participants`, undefined, json => json?.allowedAgents?.some(agent => same(agent, theirs.agentAddress)) === true);
  await asked('POST', '/api/context-graph/subscribe', { contextGraphId: id, includeSharedMemory: true }, () => true);
  follows.push({ node: member, id });
}

const firstOf = (member, id) => asset(`first-of-${member}`, { name: `first of node ${member}` }, id);

async function makePrivateGraph() {
  await needed(`nodes ${SENDER} and ${STRICT} are members of a private graph of node ${CURATOR}, and what each shares reaches all three`, async () => {
    const [own, ...members] = await Promise.all([CURATOR, SENDER, STRICT].map(node => devnet.ask(node, 'GET', '/api/agent/identity')));
    const id = `${own.agentAddress}/sharing-settings-${stamp}`;
    const made = await devnet.ask(CURATOR, 'POST', '/api/context-graph/create', { id, name: `sharing settings ${stamp}`,
      accessPolicy: 1, publishPolicy: 0, allowedAgents: [own, ...members].map(({ agentAddress }) => agentAddress), register: true });
    if (made.created !== id || !made.onChainId) throw new Error(`the graph was not created and registered: ${JSON.stringify(made).slice(0, 300)}`);
    await Promise.all([SENDER, STRICT].map((member, i) => joinPrivateGraph(member, id, members[i])));
    for (const member of [SENDER, STRICT]) {
      const first = firstOf(member, id);
      await share(member, first);
      for (const node of [CURATOR, SENDER, STRICT]) await shows(node, first, SHARED);
    }
    privateGraph = id;
  });
}

const [small, large, largeToo] = ['small', 'large', 'large too'].map((what, i) => (i === 0 ? `${what} ${stamp}` : longText(what)));

/**
 * Throws when a member has anything of the share of node 6 that isn't confirmed,
 * by what its shared memory shows and by what lies in its store. Both ways of
 * looking have to find what node 6 shared there before.
 */
async function hasNothingOf(node, unconfirmed) {
  const there = firstOf(STRICT, privateGraph);
  await shows(node, there, SHARED);
  await showsNothingOf(node, unconfirmed, SHARED);
  if (devnet.nodeConfig(node).store?.backend === 'oxigraph') {
    console.log(`  NOT RUN: a look into the embedded store of node ${node}, which can't be read from outside (no Docker here)`);
    return;
  }
  const found = devnet.stored(node, `<${there.subject}> ?p ?v`), all = devnet.stored(node, `<${unconfirmed.subject}> ?p ?v`);
  // Every graph counts, as a share is also copied beside the shared memory. Only node 6 has a draft, which lies in one
  // of two places. The filter stands outside of GRAPH, where ?g has its value.
  const drafts = node === STRICT ? devnet.stored(node, `<${unconfirmed.subject}> ?p ?v } FILTER(REGEX(STR(?g), "/(_working_memory|assertion)/")) {`) : 0;
  if (found === 0) throw new Error(`the store of node ${node} shows nothing of what was shared before`);
  if (node === STRICT && drafts === 0) throw new Error(`the store of node ${node} has no draft of it any more`);
  if (all !== drafts) throw new Error(`the store of node ${node} has ${all} values of it, ${drafts} of them in the draft`);
}

async function curatorOff() {
  if (!privateGraph) throw new Error('there is no private graph with both members');
  const [held, kept] = [STRICT, SENDER].map(node => asset(`while-off-${node}`, { name: `of node ${node} while node ${CURATOR} was off` }, privateGraph));
  const shareHeld = () => devnet.api(STRICT, 'POST', assetPath(held.name, 'swm/share'), { contextGraphId: privateGraph });
  const nobodyHasIt = async () => { for (const node of [STRICT, SENDER]) await hasNothingOf(node, held); };
  await check(`node ${STRICT} with swmAwaitCuratorAck says that the curator has not confirmed its share, and that it will try again`, async () => {
    const draft = await devnet.api(STRICT, 'POST', '/api/knowledge-assets', { contextGraphId: privateGraph, name: held.name, quads: held.quads });
    if (draft.status !== 200 && draft.status !== 201) throw new Error(`the draft: ${brief(draft)}`);
    const answer = await shareHeld();
    if (answer.status !== 503 || answer.json?.curatorDelivery !== 'unconfirmed' || answer.json.recoveryState !== 'pending') throw new Error(`the share: ${brief(answer)}`);
    return answer.json.error?.slice(0, 160);
  });
  await check(`node ${STRICT} has nothing of it but the draft, and node ${SENDER} nothing at all`, nobodyHasIt);
  await check(`node ${SENDER} without the setting shares there all the same, and node ${STRICT} gets it`, async () => {
    await share(SENDER, kept);
    for (const node of [SENDER, STRICT]) await shows(node, kept, SHARED);
  });
  return {
    stillOff: () => check(`just before node ${CURATOR} starts, node ${STRICT} still has nothing of the unconfirmed share but the draft, and node ${SENDER} nothing at all`, nobodyHasIt),
    async back() {
      // Whether the first message arrives late or a new attempt comes first is open. In the end everybody has it, once.
      await check(`once the curator is back, the share of node ${STRICT} is confirmed, and nodes ${CURATOR}, ${STRICT} and ${SENDER} have it`, async () => {
        await until(async () => {
          const answer = await shareHeld();
          return { ok: answer.status === 200, why: brief(answer) };
        }, ASSET_WAIT, 5000);
        for (const node of [CURATOR, STRICT, SENDER]) await shows(node, held, SHARED);
      });
      await check(`the curator also gets what node ${SENDER} shared without it`, () => shows(CURATOR, kept, SHARED));
    },
  };
}

async function messagesWait() {
  const outboxOf = async node => (await devnet.ask(node, 'GET', '/api/slo')).outbox;
  // The counters are about the whole outbox, which may still have something of an earlier run.
  const before = await outboxOf(SENDER);
  await needed(`messages of nodes ${SENDER} and ${STRICT} to node ${CURATOR}, which is off, wait`, async () => {
    for (const [from, text] of [[SENDER, large], [SENDER, small], [STRICT, largeToo]]) {
      const answer = await send(from, CURATOR, text);
      if (answer.delivered !== false || answer.queued !== true) throw new Error(`node ${from} answers to ${inShort(text)}: ${JSON.stringify(answer).slice(0, 300)}`);
    }
  });
  return { async back() {
    await check(`node ${STRICT} without a limit sends its large message`, () => arrives(STRICT, CURATOR, largeToo));
    await check(`node ${SENDER} sends the small one`, () => arrives(SENDER, CURATOR, small));
    await check(`node ${SENDER} keeps the one above its limit of ${MESSAGE_LIMIT} bytes and says so`, async () => {
      const { outbox } = await until(async () => {
        const now = await outboxOf(SENDER);
        return { ok: now.oversizedDueEntries > before.oversizedDueEntries && now.skippedOversizedEntriesTotal > before.skippedOversizedEntriesTotal,
          outbox: now, why: `${JSON.stringify(now)}, before the messages ${JSON.stringify(before)}` };
      }, WAIT);
      if (outbox.maxPayloadBytes !== MESSAGE_LIMIT) throw new Error(`its limit is ${outbox.maxPayloadBytes}`);
      const times = await timesArrived(SENDER, CURATOR, large);
      if (times !== 0) throw new Error(`the large message arrived ${times} times`);
      return `left out ${outbox.skippedOversizedEntriesTotal - before.skippedOversizedEntriesTotal} times`;
    });
  } };
}

const needsCores = asset('needs-cores', { name: `needs three Cores ${stamp}` });

async function publishWithoutEnough() {
  await needed(`with Core ${CURATOR} off, a publish through node ${PUBLISHER} is not confirmed, and its answer names the reason of Core ${CORE}`, async () => {
    await share(PUBLISHER, needsCores);
    const { answer } = await until(async () => {
      const now = await publish(PUBLISHER, needsCores);
      const reason = now.text.includes('CORE_VM_PROMOTION_DISABLED') && now.text.includes(ids[CORE].slice(-8));
      return { ok: now.json?.status === 'confirmed' || reason, answer: now, why: `HTTP ${now.status} ${now.text.slice(0, 700)}` };
    }, ASSET_WAIT, 5000);
    if (answer.json?.status === 'confirmed') throw new Error(`it was confirmed: ${brief(answer)}`);
    return `HTTP ${answer.status} ${answer.text.slice(0, 200)}`;
  });
  await check(`Core ${CORE} says in its status that it declines, why, and how often it did`, async () => {
    const [{ vmPromotion: off, syncLifecycle }, { vmPromotion: usual }] = await Promise.all([status(CORE), status(USUAL)]);
    if (syncLifecycle.vmReconcilerEnabled !== false || off.storageAckGate !== 'declining' || !/vmReconcilerEnabled/.test(off.unavailableReason ?? '')
      || !(off.storageAckDeclinesLastHour.CORE_VM_PROMOTION_DISABLED >= 1)) throw new Error(JSON.stringify(off).slice(0, 500));
    if (usual.storageAckGate !== 'ready') throw new Error(`Core ${USUAL}, without the setting: ${JSON.stringify(usual).slice(0, 400)}`);
    return `${JSON.stringify(off.storageAckDeclinesLastHour)}, ${off.unavailableReason}`;
  });
  return { async back() {
    await check(`with Core ${CURATOR} back, the same asset is confirmed by the others, without Core ${CORE}`, async () => {
      const { by } = await until(async () => {
        const answer = await publish(PUBLISHER, needsCores);
        return { ok: answer.json?.status === 'confirmed', by: answer.json?.storageAckPeerIds ?? [], why: `HTTP ${answer.status} ${answer.text.slice(0, 700)}` };
      }, ASSET_WAIT, 5000);
      if (by.length === 0 || by.includes(ids[CORE])) throw new Error(`confirmed by the nodes [${by.map(named)}]`);
      return `nodes ${by.map(named)}`;
    });
  } };
}

async function whileOneIsOff() {
  await needed(`node ${CURATOR} is off`, () => stop(CURATOR));
  /** What each part looks at just before node 3 starts (stillOff) and once it is back (back). */
  const later = [];
  // The messages come last: the longer they wait, the longer it takes until they are tried again.
  for (const [title, work] of [['shares without the curator', curatorOff], ['a publish without enough Cores', publishWithoutEnough], ['messages that wait', messagesWait]]) {
    await check(`the part with ${title} ran to its end`, async () => { later.push(await work()); });
  }
  for (const { stillOff } of later) await stillOff?.();
  await needed(`node ${CURATOR} is back`, async () => {
    await start(CURATOR);
    for (const node of [1, 2, 4, SENDER, STRICT]) await devnet.connect(node, CURATOR);
  });
  for (const { back } of later) await back();
}

// ───────────── 7. everything at once ─────────────

async function everythingAtOnce() {
  // Not Core 4: it makes no promise to follow the chain while its reconciler is off.
  const readers = [USUAL, STRICT, OWN];
  const first = asset('everything', { name: 'first', text: longText('first version') });
  const second = { ...first, values: { name: 'second', text: longText('second version') } };
  second.quads = quadsOf(first.subject, second.values);
  const client = await devnet.client(SENDER);
  const publishFrom = ({ name, contextGraphId }) => publishShared({ client, name, contextGraphId, receipt: hash => minedTransaction(rpcUrl, hash) });

  await needed(`node ${SENDER} creates, shares and publishes a long text, and nodes ${readers.join(', ')} hold it`, async () => {
    await share(SENDER, first);
    await publishFrom(first);
    for (const node of readers) await shows(node, first, PUBLISHED);
  });
  await check('its update replaces it on all of them', async () => {
    // pull-from opens the published asset, and discard drops the copied content, so that the new draft holds the new one only.
    for (const [verb, options] of [['wm/pull-from', { layer: 'vm', onConflict: 'replace' }], ['wm/discard', {}]]) {
      const answer = await devnet.settled(SENDER, 'POST', assetPath(first.name, verb), { contextGraphId: GRAPH, ...options });
      if (answer.status !== 200) throw new Error(`${verb}: ${brief(answer)}`);
    }
    await share(SENDER, second);
    await publishFrom(second);
    for (const node of [SENDER, ...readers]) await shows(node, second, PUBLISHED, UPDATE_WAIT);
  });
  await check(`Core ${CORE}, with all of its settings, shares an asset and shows it, and node ${USUAL} gets it`, async () => {
    const own = asset('of-the-core', { name: `shared by node ${CORE}`, text: longText('of the Core') });
    await share(CORE, own);
    for (const node of [CORE, USUAL]) await shows(node, own, SHARED);
  });
}

/** Looked up while the settings still hold, so that what Core 4 has at the end did come afterwards. */
const missedByCore = () => check(`Core ${CORE} doesn't have yet what was published while it confirmed nothing`, async () => {
  await shows(USUAL, needsCores, PUBLISHED);
  await shows(CORE, early, PUBLISHED);
  await showsNothingOf(CORE, needsCores, PUBLISHED);
});

/** The entries of the changelog in the stores of Cores 4 and 3; none can be counted in an embedded store. */
const changelogs = () => (devnet.nodeConfig(CORE).store?.backend === 'oxigraph' ? undefined
  : [CORE, CURATOR].map(node => devnet.stored(node, '?entry <urn:dkg:changelog#seq> ?number')));

/** What the store settings of Core 4 leave behind, so that the parts above did run with them. */
async function storeSettingsWork({ logged, entries }) {
  await check(`Core ${CORE} runs with the reserved slots off, because of its setting`, () => {
    const line = devnet.logSince(CORE, logged).split('\n').find(text => text.includes('Store control path:'));
    if (!line?.includes('Store control path: off') || !line.includes('config store.controlReservedSlots=0')) throw new Error(`its log says: ${line ?? 'nothing about it'}`);
  });
  if (!entries) {
    console.log(`  NOT RUN: the changelog of Core ${CORE}, whose embedded store can't be read from outside (no Docker here)`);
    return;
  }
  await check(`the changelog in the store of Core ${CORE} has grown, and that of Core ${CURATOR} without the setting has not`, () => {
    const now = changelogs(), [own, other] = now.map((count, i) => count - entries[i]);
    if (!(own > 0) || other !== 0) throw new Error(`before [${entries}] and now [${now}] entries on nodes ${CORE} and ${CURATOR}`);
    return `${own} new entries`;
  });
}

// ───────────── the run ─────────────

/** Connects each Core to the Cores before it, and each Edge to every Core. */
const connectAll = () => everyStep(NODES.flatMap(node => CORES.filter(core => core < node).map(core => () => devnet.connect(node, core))));

async function applySettings() {
  if (!ids[OWN]) throw new Error(`node ${OWN}, the relay of the two Edges, is not there`);
  const { store } = devnet.nodeConfig(CORE);
  await startWith(CORE, { vmReconcilerEnabled: false, enableRelayServer: false, corsOrigins: [PAGE],
    queryAccess: { defaultPolicy: 'deny', contextGraphs: { [GRAPH]: { policy: 'allowList', allowedPeers: [ids[USUAL]] } } },
    store: { ...store, graphSetIndex: true, changelog: true, controlReservedSlots: 0 } });
  // The two Edges announce no address of their own that works, so nobody gets to them but over a relay of theirs.
  // Only their preference names the node that relays.
  const relayed = { relay: devnet.multiaddrOf(CORE), preferredRelays: [devnet.multiaddrOf(OWN)],
    announceAddresses: [DEAD_DIRECT_ADDRESS, `${devnet.multiaddrOf(OWN)}/p2p-circuit`] };
  await startWith(SENDER, { ...relayed, messengerOutboxDrain: { maxPayloadBytes: MESSAGE_LIMIT } });
  await startWith(STRICT, { ...relayed, swmAwaitCuratorAck: true });
  await connectAll();
  await devnet.connect(OWN, CORE);
}

/** Connects the nodes whatever could not be put back, because the next suite needs that too, and reports all that is wrong. */
const everythingBack = failed => everyStep([
  connectAll,
  () => { if (failed.length > 0) throw new Error(failed.join('; ')); },
  ...[...changed].map(([node, { before, members }]) => () => {
    const now = devnet.nodeConfig(node);
    const wrong = members.filter(member => JSON.stringify(now[member]) !== JSON.stringify(before[member]));
    if (wrong.length > 0) throw new Error(`node ${node} still has another ${wrong.join(', ')}`);
  }),
  () => { if (existsSync(devnet.nodeDir(OWN))) throw new Error(`the folder of node ${OWN} is still there`); },
]);

const followNoMore = () => everyStep(follows.map(({ node, id }) => async () => {
  const { subscribed } = await devnet.ask(node, 'POST', '/api/context-graph/unsubscribe', { contextGraphId: id });
  if (subscribed !== false) throw new Error(`node ${node} still follows ${id}`);
}));

let ready = false, earlier;
try {
  await part('As it is usually', async () => {
    await needed('every Core relays, and no Edge does', () => relaysAre(NODES, CORES));
    await needed(`Core ${CORE} holds what node ${PUBLISHER} publishes`, async () => {
      await share(PUBLISHER, early);
      await publishShared({ client: await devnet.client(PUBLISHER), name: early.name, contextGraphId: GRAPH, receipt: hash => minedTransaction(rpcUrl, hash) });
      for (const node of [CORE, CURATOR]) await shows(node, early, PUBLISHED);
    });
  });
  await part('Long texts', longTexts);
  await part('Settings', async () => {
    earlier = { logged: devnet.logSize(CORE), entries: changelogs() };
    await needed(`Core ${CORE} and Edges ${SENDER} and ${STRICT} start with other settings`, applySettings);
    ready = true;
  });
  if (ready) {
    await part('Relays', relays);
    await part('Pages of other origins', pages);
    await part('Questions of other nodes', remoteQuestions);
    await part('A private graph', makePrivateGraph);
    await part(`Core ${CURATOR} is off`, whileOneIsOff);
    await part('Everything at once', everythingAtOnce);
    await part('Settings of the store', () => storeSettingsWork(earlier));
    await missedByCore();
  }
} finally {
  console.log('=== Back to the usual settings ===');
  const failed = putBack(150_000);
  await check('every node runs with its usual settings, and all are connected', () => everythingBack(failed));
}
if (ready) {
  await check('every Core relays again, and no Edge does', () => relaysAre(NODES, CORES));
  await check(`Core ${CORE} confirms again, and gets what was published while it did not`, async () => {
    await until(async () => {
      const { vmPromotion } = await status(CORE);
      return { ok: vmPromotion.storageAckGate === 'ready', why: `its gate is ${vmPromotion.storageAckGate}` };
    }, WAIT);
    await shows(CORE, needsCores, PUBLISHED);
  });
  await check(`the large message of node ${SENDER} arrives without the limit`, () => arrives(SENDER, CURATOR, large));
}
if (follows.length > 0) await check(`nodes ${follows.map(({ node }) => node).join(' and ')} no longer follow the private graph`, followNoMore);
process.exitCode = finish();
if (process.exitCode === 0) {
  rmSync(keptLog, { force: true });
  // Only when it is empty: the log of a failed run stays.
  try { rmdirSync(kept); } catch { /* it has another log */ }
}
