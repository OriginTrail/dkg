#!/usr/bin/env node
//
// A member whom the curator only added by wallet address: it subscribes, and
// its node then joins by itself. On a running six-node devnet, with node 5 as
// the curator and node 6 as the member, and a private graph for each case:
//
//   1. The curator shares an asset and adds the member by its address. The
//      member subscribes, and nothing else is done by hand. It gets the earlier
//      asset and a new one, and what it shares itself reaches the curator.
//   2. The same with the command of the guide, `dkg subscribe --save`.
//   3. The same with `dkg subscribe`: the subscription is on demand and stays
//      so after the approval. The member's next start doesn't restore it.
//   4. A member that is on the list but hasn't subscribed, and an agent that
//      isn't on the list and whose subscription is refused: no join request
//      reaches the curator, and the member has nothing of the graph.
//   5. A member whose request the curator rejected before it added it: it
//      subscribes and doesn't ask again, also not after its restart.
//   6. The curator is off when the member of 4 subscribes, and comes back.
//   7. The same with a restart of the member while the curator is off, for the
//      agent of 4 that wasn't on the list and has been added since.
//
// "No join request" is read in the curator's log, where each one is named, and
// in its list of open requests. It counts because the same look at the same two
// graphs finds the request in 6 and 7. "Nothing of the graph" is read in the
// member's store, where the same look finds the asset of 1.
//
// How the member's node finds the curator's here: an Edge fetches the curator's
// profile from a Core and gets through over the relay (node 1) on which every
// node of a devnet holds a place. The output says whether the two were connected
// before, and how their first connection was made. A lookup in the DHT, and a
// profile with a direct address, are not covered: both leave out private
// addresses, and a devnet has no others. In 6 and 7 the member's node may still
// know the curator's address from before.
//
// The curator's node needs the member's encryption key to add it, and an Edge
// that has no usable one asks a Core's phonebook. Whether it has one depends on
// what ran on the network before, so the output gives two facts: whether a key was
// stored before, by node 5's store, and whether the node asked, by its log. A
// stored key alone doesn't settle it: the node takes only a verified one that
// isn't revoked. An agent made for this run can't take
// the place of node 6's own, because a node publishes only the profile of its
// default agent.
//
// Left to packages/agent/test/listed-member-join*.test.ts, which has a mock
// chain: which peer may answer as the curator's, a graph that changed owner,
// curators on an earlier version, unsubscribing meanwhile, a request that nobody
// decides on, and a subscription that is older than the place on the list. That
// last one can't be made here, because a subscription without a place on the
// list is refused.
//
// At the end, also after a failure, every node runs, nodes 5 and 6 are connected,
// and node 6 has unsubscribed from every graph it was to subscribe to in this run;
// node 5, which created them, keeps them. After SIGINT or SIGTERM only the nodes that are off are
// started, and the subscriptions stay.
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, LIBP2P_PORT_BASE; JOIN_WAIT_SEC (180), the
// longest wait after a subscription; and RETURN_WAIT_SEC (360), the longest one
// after the curator is back. The node tries 3 s after the subscription, then
// 5, 15, 30, 60 and 120 s after each attempt, which takes up to a minute itself.
// So after a curator that was away for a minute or two, up to three minutes can
// pass before it is asked, and the earlier asset takes a moment more.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { bare, checkRun, devnetFromEnv, everyStep, REPO_ROOT, until } from './lib/devnet-check-run.mjs';
import { shareOne } from './lib/devnet-publish-one.mjs';
import { brief, sleep } from './lib/member-sharing/devnet.mjs';
import { subscriptionState } from './lib/qa/context-graph-listing.mjs';
import { JOIN_LOG, joinRequestsIn } from './lib/qa/join-requests.mjs';
import { connectionsObservation, inScope, sharedMemoryScope } from './lib/qa/member-sharing.mjs';

const CURATOR = 5, MEMBER = 6, CORES = [1, 2, 3, 4];
const JOIN_WAIT = Number(process.env.JOIN_WAIT_SEC || 180);
const RETURN_WAIT = Number(process.env.RETURN_WAIT_SEC || 360);
/** A chain read, a proof and a request are done in seconds; the member's first three attempts begin within this time. */
const FIRST_TRIES = 40;
const stamp = Date.now().toString(36);
const predicate = `urn:listed-member:${stamp}:says`;
const devnet = devnetFromEnv();
const { check, finish } = checkRun();
const [curator, member] = await Promise.all([CURATOR, MEMBER].map(node => devnet.ask(node, 'GET', '/api/agent/identity')));

/** The graphs by what they are for; each has the asset that was shared before the member could join. */
const graphs = Object.fromEntries(['subscribed', 'saved', 'on-demand', 'later', 'unlisted', 'rejected', 'named'].map(use =>
  [use, { use, id: `${curator.agentAddress}/listed-${use}-${stamp}`, earlier: `${use}-earlier-${stamp}` }]));
const subject = asset => `urn:listed-member:${asset}`;
const logStart = { [CURATOR]: devnet.logSize(CURATOR), [MEMBER]: devnet.logSize(MEMBER) };
const secondsSince = start => Math.round((Date.now() - start) / 1000);
const times = [];
/** Keeps a measured time beside its limit for the end of the output. */
const took = (what, seconds, limit) => { times.push(`${what}: ${seconds} s (limit ${limit} s)`); return `${seconds} s`; };

/** A check without which the ones after it have nothing to look at. */
async function needed(name, work) {
  if (!await check(name, work)) throw new Error(`without "${name}" there is nothing more to check`);
}

// --- the nodes ---------------------------------------------------------------

/** The nodes that this run has stopped and not yet seen running again. */
const down = new Set();
/** Ends a running child when a signal stops this script. */
const halt = new AbortController();
const configFile = join(devnet.nodeDir(MEMBER), 'config.json');
/** The member's config.json as it was before `dkg subscribe --save` wrote into it. */
let usualConfig;

async function devnetSh(...args) {
  const { status, output } = await devnet.devnetSh(args.map(String), {}, 300_000, { signal: halt.signal });
  if (status !== 0) throw new Error(`devnet.sh ${args.join(' ')}: ${output.slice(-300)}`);
}
async function stop(node) {
  down.add(node);
  await devnetSh('stop-node', node);
  await until(() => {
    const open = devnet.nodePorts(node).filter(port => devnet.listening(port));
    return { ok: open.length === 0, why: `node ${node} still listens on ${open}` };
  }, 60);
}
async function restart(node) {
  down.add(node);
  await devnetSh('restart-node', node);
  await devnet.ask(node, 'GET', '/api/status');
  down.delete(node);
}
function restoreConfig() {
  if (usualConfig === undefined) return;
  writeFileSync(configFile, usualConfig);
  usualConfig = undefined;
}

// `on` and not `once`: a second signal must not end the script while it starts
// the nodes. Synchronous, so that nothing else goes on meanwhile. The runner
// allows 300 s.
for (const [signal, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
  process.on(signal, () => {
    console.log(`stopped by ${signal}`);
    halt.abort();
    try { restoreConfig(); } catch (error) { console.log(`  the config.json of node ${MEMBER} is not restored: ${error.message}`); }
    for (const node of down) {
      const { status, output } = devnet.devnetShSync(['restart-node', String(node)], 90_000);
      console.log(status === 0 ? `  node ${node} is started` : `  node ${node} did not start: ${output.slice(-300)}`);
    }
    process.exit(code);
  });
}

// --- what is done to a graph --------------------------------------------------

const route = (graph, action) => `/api/context-graph/${encodeURIComponent(graph.id)}/${action}`;

async function share(node, graph, asset) {
  await shareOne({ client: await devnet.client(node), contextGraphId: graph.id, name: asset,
    quads: [{ subject: subject(asset), predicate, object: JSON.stringify(asset), graph: '' }] });
}
/** A registered private graph of the curator with one asset in its shared memory. */
async function create(graph, allowedAgents = [curator.agentAddress]) {
  const made = await devnet.ask(CURATOR, 'POST', '/api/context-graph/create', { id: graph.id, name: `listed member ${graph.use}`,
    accessPolicy: 1, publishPolicy: 0, allowedAgents, register: true });
  if (made.created !== graph.id || !made.onChainId) throw new Error(`the graph was not created and registered: ${JSON.stringify(made).slice(0, 300)}`);
  await share(CURATOR, graph, graph.earlier);
}
const addByAddress = graph => devnet.settled(CURATOR, 'POST', route(graph, 'add-participant'), { agentAddress: member.agentAddress });
async function add(graph) {
  const answer = await addByAddress(graph);
  if (answer.status !== 200) throw new Error(`the member was not added to the graph "${graph.use}": ${brief(answer)}`);
}

/**
 * Subscribes the member through `ask`, which answers { ok, refused, why }. The
 * node may first have to see the change of the list on the chain, so a refusal
 * is asked again for a while. Answers with the time of the subscription.
 */
async function subscribe(graph, ask) {
  await until(async () => {
    const answer = await ask(graph);
    if (!answer.ok && !answer.refused) throw new Error(`the subscription failed: ${answer.why}`);
    return answer;
  }, 90, 3000);
  graph.subscribedAt = Date.now();
}
const overApi = async (graph, syncMode) => {
  graph.tried = true;
  const answer = await devnet.api(MEMBER, 'POST', '/api/context-graph/subscribe', { contextGraphId: graph.id, includeSharedMemory: true, ...(syncMode ? { syncMode } : {}) });
  return { ok: answer.status === 200, refused: [0, 403, 503].includes(answer.status), status: answer.status, syncMode: answer.json?.syncMode, why: brief(answer) };
};
/** The command line of the member's node: its exit code and everything it printed. */
const dkg = (...args) => new Promise(done => {
  const child = spawn(process.execPath, [join(REPO_ROOT, 'packages/cli/dist/cli.js'), ...args], { signal: halt.signal, timeout: 120_000,
    env: { ...process.env, DKG_HOME: devnet.nodeDir(MEMBER), DKG_API_PORT: String(devnet.nodePorts(MEMBER)[0]) }, stdio: ['ignore', 'pipe', 'pipe'] });
  let output = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', chunk => { output += chunk; });
  child.on('error', error => { output += error.message; });
  child.on('close', status => done({ status, output: output.trim() }));
});
const overCli = (...options) => async graph => {
  graph.tried = true;
  const { status, output } = await dkg('subscribe', ...options, graph.id);
  graph.printed = output;
  return { ok: status === 0, refused: /not authorized to read|unavailable|retry/i.test(output), why: `exit ${status}: ${output.slice(-300)}` };
};
function printed(graph, ...lines) {
  const missing = lines.filter(line => !graph.printed.includes(line));
  if (missing.length > 0) throw new Error(`the command did not print "${missing.join('" and "')}", but: ${graph.printed.slice(-400)}`);
}

// --- what is looked at --------------------------------------------------------

/** Waits until a node reads an asset in the shared memory of the graph, and nowhere else. */
async function holds(node, graph, asset, seconds) {
  const { places } = await until(async () => {
    const { rows, error } = await devnet.rows(node, { contextGraphId: graph.id, includeContextGraphPartitions: true,
      sparql: `SELECT DISTINCT ?g WHERE { GRAPH ?g { <${subject(asset)}> <${predicate}> ?v } }` });
    return { ok: (rows?.length ?? 0) > 0, places: rows?.map(row => bare(row.g)), why: error ?? `node ${node} has no ${asset}` };
  }, seconds);
  const wrong = places.filter(place => !inScope(place, sharedMemoryScope(graph.id)));
  if (wrong.length > 0) throw new Error(`${asset} lies in ${wrong.join(', ')}`);
}
/** How often a node has the earlier asset of a graph in its store, whatever graph it is in. */
const inStore = (node, graph) => devnet.stored(node, `<${subject(graph.earlier)}> <${predicate}> ?v`);

/** How many encryption keys of an agent node 5 has in its store, whether or not the node would take them. */
const keysOf = ({ agentAddress }) => devnet.stored(CURATOR,
  `?agent <https://dkg.network/ontology#publicEncryptionKey> ?key FILTER(LCASE(STR(?agent)) = "did:dkg:agent:${agentAddress.toLowerCase()}")`);

/** Which of the graphs a node follows. */
async function follows(node, ...asked) {
  const answer = await devnet.api(node, 'GET', '/api/context-graph/list');
  return asked.filter(graph => {
    const { state, reason } = subscriptionState(answer.status, answer.text, graph.id);
    if (state === 'unknown') throw new Error(`node ${node}: ${reason}`);
    return state === 'following';
  });
}

/** The join requests of this run for a graph that reached the curator, by its log. */
const requests = graph => joinRequestsIn(devnet.logSince(CURATOR, logStart[CURATOR]), graph.id);
/** Whether the curator lists an open request of the member. */
async function openRequest(graph) {
  const { requests: open } = await devnet.ask(CURATOR, 'GET', route(graph, 'join-requests'));
  if (!Array.isArray(open)) throw new Error(`the list of requests for the graph "${graph.use}" can't be read`);
  return open.some(({ agentAddress }) => agentAddress?.toLowerCase() === member.agentAddress.toLowerCase());
}
async function nobodyAsked(graph) {
  const seen = requests(graph);
  if (seen.length > 0) throw new Error(`${seen.length} join request(s) for the graph "${graph.use}" reached the curator, from ${seen.map(({ from }) => from)}`);
  if (await openRequest(graph)) throw new Error(`the curator lists a request for the graph "${graph.use}"`);
}

/** Waits until the member's request reached the curator and the member has the earlier asset; the times count from `since`. */
async function joins(graph, what, since, limit) {
  const left = () => Math.max(1, limit - (Date.now() - since) / 1000);
  await until(() => {
    const own = requests(graph).filter(({ agentAddress }) => agentAddress?.toLowerCase() === member.agentAddress.toLowerCase());
    return { ok: own.length > 0, why: `no join request of the member for the graph "${graph.use}" reached the curator` };
  }, left(), 1000);
  const asked = took(`${what}, its request`, secondsSince(since), limit);
  await holds(MEMBER, graph, graph.earlier, left());
  const got = took(`${what}, the earlier asset`, secondsSince(since), limit);
  return `asked after ${asked}, had the earlier asset after ${got}`;
}

/** The line of the member's log for a graph that contains `text`, since a mark. */
const noted = (graph, text, mark) => devnet.logSince(MEMBER, mark).split('\n').find(line => line.includes(`"${graph.id}"`) && line.includes(text));
const hasNoted = (graph, text, mark, seconds) => until(() => ({ ok: noted(graph, text, mark) !== undefined,
  why: `the log of node ${MEMBER} has no line about the graph "${graph.use}" with "${text}"` }), seconds, 1000);

// --- the parts ----------------------------------------------------------------

async function prepare() {
  const { subscribed, saved, 'on-demand': onDemand, later, unlisted, rejected, named } = graphs;
  await needed(`node ${CURATOR} registers six private graphs and shares an asset in each`, async () => {
    for (const graph of Object.values(graphs)) if (graph !== named) await create(graph);
  });
  await needed(`node ${CURATOR} has the key of its own agent in its store, so the look for the key of node ${MEMBER}'s agent counts`, async () => {
    if (keysOf(curator) === 0) throw new Error('the look finds no key of its own agent');
    return `a key of that one was ${keysOf(member) > 0 ? '' : 'not '}stored before`;
  });
  const added = await check(`node ${CURATOR} adds the agent of node ${MEMBER} by its address alone`, async () => {
    const mark = devnet.logSize(CURATOR);
    // The line may be written a moment after the answer.
    const lookUp = () => until(() => ({ ok: devnet.logSince(CURATOR, mark).includes(JOIN_LOG.keyLookup) }), 5, 500)
      .then(() => 'the node asked a Core\'s phonebook', () => 'the node did not ask a Core\'s phonebook');
    let refusals = 0;
    try {
      const { answer } = await until(async () => {
        const now = await addByAddress(subscribed);
        const early = now.status === 400 && now.text.includes('PRIVATE_RECIPIENT_NOT_READY');
        if (early) refusals += 1;
        return { ok: !early, answer: now, why: brief(now) };
      }, 60, 5000);
      if (answer.status !== 200) throw new Error(brief(answer));
    } catch (error) {
      throw new Error(`${error.message}; ${await lookUp()}`);
    }
    return `${await lookUp()}; ${refusals === 0 ? 'at once' : `after ${refusals} refusal(s)`}`;
  });
  if (!added) {
    // The share looks the key up in its own way, so that the rest can still run.
    await needed(`node ${CURATOR} can add it after a share to a graph that named it from the start`, async () => {
      await create(named, [curator.agentAddress, member.agentAddress]);
      await add(subscribed);
    });
  }
  await needed('the member is added to three more graphs', async () => {
    for (const graph of [saved, onDemand, later]) await add(graph);
  });
  await needed(`the curator's store has the asset of every graph, and nobody has asked to join`, async () => {
    for (const graph of [subscribed, saved, onDemand, later, unlisted, rejected]) {
      if (inStore(CURATOR, graph) === 0) throw new Error(`the look finds nothing of the graph "${graph.use}" where it was shared, so it shows nothing`);
      await nobodyAsked(graph);
    }
  });
}

/** The connections between the two nodes, as node 6 has them. */
async function connections() {
  const answer = await devnet.api(MEMBER, 'GET', '/api/connections');
  const seen = connectionsObservation(answer.status, answer.json);
  if (!seen.readable) throw new Error(`the connections of node ${MEMBER} can't be read: ${brief(answer)}`);
  return seen.connections.filter(({ peerId }) => peerId === curator.peerId);
}

async function joinsByItself() {
  const { subscribed, saved, 'on-demand': onDemand, unlisted } = graphs;
  const before = await connections();
  const mark = devnet.logSize(MEMBER);
  await check(`node ${MEMBER} is refused a graph whose list doesn't name it`, async () => {
    const { answer } = await until(async () => {
      const now = await overApi(unlisted);
      return { ok: ![0, 503].includes(now.status), answer: now, why: now.why };
    }, 120);
    if (answer.status !== 403) throw new Error(`the subscription was not refused: ${answer.why}`);
    unlisted.refusedAt = Date.now();
  });
  await needed(`node ${MEMBER} subscribes to a graph that lists it`, () => subscribe(subscribed, overApi));
  const joined = await check('it joins without another step and gets the asset shared before', async () => {
    const seen = await joins(subscribed, 'after the subscription', subscribed.subscribedAt, JOIN_WAIT);
    const [, transport, direction] = new RegExp(`Connection opened: ${curator.peerId.slice(-8)} transport=(\\w+) dir=(\\w+)`).exec(devnet.logSince(MEMBER, mark)) ?? [];
    const how = before.length > 0 ? 'the two nodes were connected before, so nothing had to be found'
      : transport ? `the first connection of the two nodes was ${transport} and ${direction}` : 'the log names no new connection of the two nodes';
    return `${seen}; ${how}`;
  });
  if (!joined) {
    // Tells a node that isn't found from a join that doesn't work, and lets the rest run.
    await needed('it joins once the two nodes are connected by hand', async () => {
      await devnet.connect(MEMBER, CURATOR);
      const again = Date.now();
      await subscribe(subscribed, overApi);
      return joins(subscribed, 'after a connection by hand', again, JOIN_WAIT);
    });
  }
  for (const [from, to] of [[CURATOR, MEMBER], [MEMBER, CURATOR]]) {
    await check(`what node ${from} shares now reaches node ${to}`, async () => {
      const asset = `new-from-${from}-${stamp}`;
      await share(from, subscribed, asset);
      const start = Date.now();
      await holds(to, subscribed, asset, 120);
      return took(`a new share from node ${from} to node ${to}`, secondsSince(start), 120);
    });
  }

  await check('it joins the same way after "dkg subscribe --save"', async () => {
    usualConfig = readFileSync(configFile, 'utf8');
    await subscribe(saved, overCli('--save'));
    printed(saved, `Subscribed to context graph: ${saved.id}`, 'Synchronization mode: always on', `Saved ${saved.id} to config`);
    if (!devnet.nodeConfig(MEMBER)?.contextGraphs?.includes(saved.id)) throw new Error('the config.json does not name the graph');
    return joins(saved, 'after dkg subscribe --save', saved.subscribedAt, JOIN_WAIT);
  });
  await check('after "dkg subscribe" it joins, and the subscription stays on demand', async () => {
    await subscribe(onDemand, overCli());
    printed(onDemand, `Subscribed to context graph: ${onDemand.id}`, 'Synchronization mode: on demand');
    const seen = await joins(onDemand, 'after dkg subscribe', onDemand.subscribedAt, JOIN_WAIT);
    // A subscription on demand never lowers one that is always on, so the answer tells which one there is.
    for (const [graph, mode] of [[onDemand, 'on-demand'], [subscribed, 'always-on']]) {
      const now = await overApi(graph, 'on-demand');
      if (now.syncMode !== mode) throw new Error(`the subscription to the graph "${graph.use}" is ${now.syncMode}, not ${mode} (${now.why})`);
    }
    return seen;
  });
}

async function nothingByItself() {
  const { subscribed, later, unlisted } = graphs;
  const rest = FIRST_TRIES * 1000 - (Date.now() - (unlisted.refusedAt ?? Date.now()));
  if (rest > 0) await sleep(rest);
  await check('the look that follows finds the graph the member has joined', async () => {
    if (requests(subscribed).length === 0) throw new Error('no request in the log of the curator');
    if (inStore(MEMBER, subscribed) === 0) throw new Error('nothing in the store of the member');
    if ((await follows(MEMBER, subscribed)).length === 0) throw new Error('the member does not follow it');
  });
  for (const [graph, who] of [[later, 'a member that has not subscribed'], [unlisted, 'an agent that is not on the list']]) {
    await check(`${who} asks nobody and has nothing of the graph`, async () => {
      if ((await follows(MEMBER, graph)).length > 0) throw new Error('its node follows the graph');
      await nobodyAsked(graph);
      const held = inStore(MEMBER, graph);
      if (held > 0) throw new Error(`its store has the asset ${held} time(s)`);
    });
  }
}

async function rejectedBefore() {
  const { rejected } = graphs;
  await needed('the curator rejects a request that the member sent by hand, and the member knows it', async () => {
    const mark = devnet.logSize(MEMBER);
    const { delegation } = await devnet.ask(MEMBER, 'POST', route(rejected, 'sign-join'), {});
    await until(async () => {
      const sent = await devnet.api(MEMBER, 'POST', route(rejected, 'request-join'), { delegation, curatorPeerId: curator.peerId, agentName: 'listed-member' });
      return { ok: sent.status === 200, why: brief(sent) };
    }, 120, 5000);
    await until(async () => ({ ok: await openRequest(rejected), why: 'the curator lists no request of the member' }), 120);
    const answer = await devnet.ask(CURATOR, 'POST', route(rejected, 'reject-join'), { agentAddress: member.agentAddress });
    if (answer.status !== 'rejected') throw new Error(JSON.stringify(answer).slice(0, 300));
    await hasNoted(rejected, JOIN_LOG.decidedAgainst, mark, 120);
    rejected.asked = requests(rejected).length;
    if (rejected.asked === 0) throw new Error('the look finds no request in the log of the curator, so it shows nothing');
  });
  await check('then the curator adds it: the member subscribes and does not ask again', async () => {
    await add(rejected);
    const mark = devnet.logSize(MEMBER);
    await subscribe(rejected, overApi);
    await hasNoted(rejected, JOIN_LOG.notAskingAgain, mark, 90);
    await noFurtherRequest();
  });
}
async function noFurtherRequest() {
  const now = requests(graphs.rejected).length;
  if (now !== graphs.rejected.asked) throw new Error(`${now} request(s) reached the curator, and there were ${graphs.rejected.asked} when it rejected the member`);
  if (await openRequest(graphs.rejected)) throw new Error('the curator lists an open request');
}

async function curatorAway() {
  const { subscribed, saved, 'on-demand': onDemand, later, unlisted, rejected } = graphs;
  await needed(`the agent of node ${MEMBER} is added to the graph it was refused`, () => add(unlisted));

  await stop(CURATOR);
  const tried = await check('the member subscribes while the curator is off, and its node finds nobody to ask', async () => {
    const mark = devnet.logSize(MEMBER);
    await subscribe(later, overApi);
    await hasNoted(later, JOIN_LOG.nobodyAnswered, mark, 120);
    return /no node of the curator answered \(\d+ asked\)/.exec(noted(later, JOIN_LOG.nobodyAnswered, mark))?.[0];
  });
  await restart(CURATOR);
  if (tried) {
    const back = Date.now();
    await check('it joins once the curator is back, without another step', () => joins(later, 'after the return of the curator', back, RETURN_WAIT));
  }

  await stop(CURATOR);
  const waiting = await check('the member subscribes to another graph while the curator is off', async () => {
    await subscribe(unlisted, overApi);
    if ((await follows(MEMBER, unlisted)).length === 0) throw new Error('its node does not follow the graph');
  });
  const mark = devnet.logSize(MEMBER);
  await restart(MEMBER);
  await check('its restart brings back the subscriptions, but not the one on demand', async () => {
    const lasting = [subscribed, saved, later, ...(waiting ? [unlisted] : [])].filter(graph => graph.subscribedAt);
    await until(async () => {
      const now = await follows(MEMBER, ...lasting);
      return { ok: now.length === lasting.length, why: `it follows only [${now.map(({ use }) => use)}] of [${lasting.map(({ use }) => use)}]` };
    }, 90);
    if (!onDemand.subscribedAt) throw new Error('there was no subscription on demand before the restart');
    if ((await follows(MEMBER, onDemand)).length > 0) throw new Error('it follows the graph it had subscribed on demand');
  });
  await restart(CURATOR);
  if (waiting) {
    const back = Date.now();
    await check('it joins once the curator is back, after its own restart', () => joins(unlisted, 'after both restarts', back, RETURN_WAIT));
  }
  await check('the rejected member has not asked again after its restart either', async () => {
    if (!rejected.subscribedAt) throw new Error('it had not subscribed');
    await hasNoted(rejected, JOIN_LOG.notAskingAgain, mark, 90);
    await noFurtherRequest();
  });
}

/**
 * Ends the member's subscription to every graph it was to subscribe to, whatever
 * its list says: a join that still waits may be missing there. A graph that it
 * doesn't follow answers the same.
 */
const unsubscribe = () => everyStep(Object.values(graphs).filter(({ tried }) => tried).map(graph => async () => {
  const { subscribed } = await devnet.ask(MEMBER, 'POST', '/api/context-graph/unsubscribe', { contextGraphId: graph.id });
  if (subscribed !== false) throw new Error(`node ${MEMBER} still follows the graph "${graph.use}"`);
}));

async function leaveAsBefore() {
  await everyStep([
    restoreConfig,
    ...[...down].map(node => () => restart(node)),
    () => devnet.connect(MEMBER, CURATOR),
    ...[CURATOR, MEMBER].flatMap(node => CORES.map(core => () => devnet.connect(node, core))),
    unsubscribe,
  ]);
}

await check('the run got to its end', async () => {
  await prepare();
  await joinsByItself();
  await nothingByItself();
  await rejectedBefore();
  await curatorAway();
});
await check(`every node runs and is connected again, and node ${MEMBER} has left the graphs of this run`, leaveAsBefore);
console.log(`Times:\n${times.map(line => `  ${line}`).join('\n') || '  none'}`);
process.exitCode = finish();
