#!/usr/bin/env node
//
// An EPCIS capture from its acceptance to its publication, on a running
// six-node devnet that was started with DEVNET_ENABLE_PUBLISHER=1:
//
//   scripts/devnet-test-epcis.mjs [<capturing node> ...]     (default: 5 4)
//
// Node 5 has an Oxigraph store and node 4 a Blazegraph store, where Docker is
// there for it. Each captures one document with a public event and a private
// one, and the private one is for node 2 only (an allow list). Then:
//
//   1. The capture is accepted (202), and the node lists the public event once
//      before the publication.
//   2. The capture is finalized. From then on the event is listed once among
//      the finalized ones: on the capturing node, on another node, and on the
//      capturing node after its restart.
//   3. Node 2 gets the private event when it asks for it
//      (docs/adr/0008-manual-private-access.md: it is not sent by itself), and
//      node 1, which isn't on the list, is refused. The event is not in the
//      store of node 1, where the same look does find the public one.
//
// The store is read directly: neither /api/query nor the list of events reads
// the private graph of an asset, on the capturing node as little as elsewhere.
//
// Before that, node 5 captures a document without an access policy, and node 2
// is refused: a private part is for its owner only unless the caller says
// otherwise. Node 5 also captures one in a private graph of its own. Node 6,
// which isn't a member, lists nothing of it, has nothing of it in its store,
// and can't capture into that graph.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, and EPCIS_WAIT_SEC (180), the longest wait.
import { randomUUID } from 'node:crypto';
import { bare, checkRun, devnetFromEnv, until } from './lib/devnet-check-run.mjs';

const GRAPH = 'devnet-test', ALLOWED = 2, OTHER = 1, OWNER = 5, OUTSIDER = 6;
const WAIT = Number(process.env.EPCIS_WAIT_SEC || 180);
const nodes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [5, 4];
if (nodes.some(node => !Number.isInteger(node) || node < 1 || [ALLOWED, OTHER, OUTSIDER].includes(node))) {
  console.error(`usage: devnet-test-epcis.mjs [<capturing node> ...], not ${OTHER}, ${ALLOWED} or ${OUTSIDER}`);
  process.exit(1);
}
const devnet = devnetFromEnv();
const { check, finish } = checkRun();
/** A node that has just started, or whose store is busy, may refuse a request for now and say so; that is asked again. */
const settled = (node, method, path, body) => devnet.settled(node, method, path, body, WAIT);
async function ask(node, method, path, body) {
  const answer = await settled(node, method, path, body);
  if (answer.status !== 200) throw new Error(`node ${node} ${method} ${path}: HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
  return answer.json;
}

const epcisDocument = event => ({
  '@context': { '@vocab': 'https://gs1.github.io/EPCIS/', type: '@type', eventID: '@id' },
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-05-05T00:00:00Z',
  epcisBody: { eventList: [{ type: 'ObjectEvent', eventID: event.id, eventTime: '2026-05-05T11:00:00Z', eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE', epcList: [event.epc], bizStep: 'https://ref.gs1.org/cbv/BizStep-receiving' }] },
});
const newEvent = () => { const id = randomUUID(); return { id: `urn:uuid:${id}`, epc: `urn:epc:id:sgtin:4012345.011111.${id}` }; };

const eventsOf = (contextGraphId, filter) => `/api/epcis/events?${new URLSearchParams({ contextGraphId, ...filter })}`;

/** What a node lists for an event, by its ID and by its EPC: it has to be the same single event. */
async function listed(node, event, finalized, contextGraphId = GRAPH) {
  const lists = [];
  for (const filter of [{ eventID: event.id }, { epc: event.epc }]) {
    const body = await ask(node, 'GET', eventsOf(contextGraphId, { finalized, ...filter }));
    lists.push(body.epcisBody.queryResults.resultsBody.eventList);
  }
  const once = lists.every(list => list.length === 1 && list[0].eventID === event.id && list[0].type === 'ObjectEvent' && list[0].epcList?.includes(event.epc));
  return { ok: once, row: lists[0][0], lists, why: `node ${node} lists ${lists.map(list => list.length).join(' by its ID and ')} by its EPC: ${JSON.stringify(lists[0]).slice(0, 300)}` };
}
/** Waits for the finalized event; more than one is a failure at once, not something to wait out. */
async function finalizedOnce(node, event, contextGraphId) {
  const seen = await until(async () => {
    const now = await listed(node, event, 'true', contextGraphId);
    return { ...now, ok: now.lists.every(list => list.length > 0) };
  }, WAIT);
  const now = await listed(node, event, 'true', contextGraphId);
  if (!now.ok) throw new Error(now.why);
  return seen.row;
}
const stateOf = (node, captureID) => ask(node, 'GET', `/api/epcis/capture/${encodeURIComponent(captureID)}`);

/** Captures a new document and lists its event before the publication, which can be quick: up to three documents. */
async function captureAndList(node, { contextGraphId = GRAPH, publishOptions } = {}) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const open = newEvent(), closed = newEvent();
    const answer = await settled(node, 'POST', '/api/epcis/capture', { contextGraphId, publishOptions,
      epcisDocument: { public: epcisDocument(open), private: epcisDocument(closed) } });
    const { captureID, eventCount } = answer.json ?? {};
    if (answer.status !== 202 || !captureID || eventCount !== 1) throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    const before = await listed(node, open, 'false', contextGraphId);
    // The publication takes the event out of shared memory, so only a list from before it counts.
    const { state } = await stateOf(node, captureID);
    if (before.ok) return { captureID, open, closed, state };
    if (state !== 'finalized') throw new Error(`the capture is ${state}, and ${before.why}`);
  }
  throw new Error('three captures were published before their events could be listed');
}

/** Waits until a capture is finalized and its public event listed once; the address of its asset. */
async function published(node, { captureID, open }, contextGraphId) {
  const { state, error } = await until(async () => {
    const now = await stateOf(node, captureID);
    return { ok: ['finalized', 'failed'].includes(now.state), ...now, why: `the capture is ${now.state}` };
  }, WAIT);
  if (state !== 'finalized') throw new Error(`the capture is ${state}: ${error}`);
  const ual = (await finalizedOnce(node, open, contextGraphId))['dkg:ual'];
  if (!ual) throw new Error('the event comes without the address of its asset');
  return ual;
}
/** How many statements about an event a node has in its store, whatever graph they are in. */
const inStore = (node, event) => devnet.stored(node, `<${event.id}> ?p ?o`);
const peerId = async node => (await ask(node, 'GET', '/api/agent/identity')).peerId;
/** The answer to a node that asks another one for the private part of an asset; a busy or unreachable node is asked again. */
async function askForPrivate(node, publisherPeerId, kaUal) {
  let answer;
  await until(async () => {
    answer = await devnet.api(node, 'POST', '/api/access/request', { publisherPeerId, kaUal });
    return { ok: [200, 403].includes(answer.status), why: `HTTP ${answer.status} ${answer.text.slice(0, 200)}` };
  }, 60, 5000);
  return answer;
}
async function refused(node, publisherPeerId, kaUal) {
  const answer = await askForPrivate(node, publisherPeerId, kaUal);
  if (answer.status !== 403 || answer.json?.code !== 'ACCESS_DENIED') throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
}

async function capture(node) {
  const publisher = await peerId(node), allowedPeer = await peerId(ALLOWED);
  let captured, ual, received = false;
  const accepted = await check(`node ${node} accepts a capture, and lists its event once before the publication`, async () => {
    captured = await captureAndList(node, { publishOptions: { accessPolicy: 'allowList', allowedPeers: [allowedPeer] } });
    return `the capture was ${captured.state}`;
  });
  if (!accepted) throw new Error('without a capture there is nothing more to check');
  const { captureID, open, closed } = captured;

  const final = await check(`the capture of node ${node} is finalized, and its event listed once`, async () => {
    ual = await published(node, captured);
    const counts = await ask(node, 'GET', '/api/publisher/stats');
    if (!(counts.finalized >= 1)) throw new Error(`the publisher counts no finalized job: ${JSON.stringify(counts)}`);
  });
  if (!final) throw new Error('without a publication there is nothing more to check');

  await check(`node ${OTHER} lists the event of node ${node} once`, () => finalizedOnce(OTHER, open).then(() => {}));
  await check(`node ${ALLOWED}, on the list, gets the private event of node ${node}`, async () => {
    const answer = await askForPrivate(ALLOWED, publisher, ual);
    const about = answer.json?.quads?.filter(quad => bare(quad.subject) === closed.id) ?? [];
    if (answer.status !== 200 || answer.json.granted !== true || about.length === 0) throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    received = true;
    return `${about.length} statements`;
  });
  await check(`node ${OTHER}, not on the list, is refused and has only the public event of node ${node} in its store`, async () => {
    await refused(OTHER, publisher, ual);
    if (!received) throw new Error('nobody got the private event, so that it is not here shows nothing');
    if (await inStore(OTHER, open) === 0) throw new Error('its store does not have the public event either, so the look shows nothing');
    const held = await inStore(OTHER, closed);
    if (held > 0) throw new Error(`its store has ${held} statements about the private event`);
  });
  await check(`node ${node} lists the event once after its restart`, async () => {
    const restarted = await devnet.devnetSh(['restart-node', String(node)]);
    if (restarted.status !== 0) throw new Error(`the node did not start: ${restarted.output.slice(-300)}`);
    const { state } = await stateOf(node, captureID);
    if (state !== 'finalized') throw new Error(`the capture is ${state} now`);
    await finalizedOnce(node, open);
  });
}

/** Without an access policy; a node that gets private events elsewhere in this run is refused. */
async function captureWithoutPolicy() {
  await check(`the private part of a capture without an access policy is for node ${OWNER} only`, async () => {
    const captured = await captureAndList(OWNER);
    await refused(ALLOWED, await peerId(OWNER), await published(OWNER, captured));
  });
}

async function privateGraph() {
  const { agentAddress } = await ask(OWNER, 'GET', '/api/agent/identity');
  const contextGraphId = `${agentAddress}/epcis-${Date.now().toString(36)}`;
  let own, later;
  const ready = await check(`node ${OWNER} captures into a private graph of its own, and then into ${GRAPH}`, async () => {
    const made = await ask(OWNER, 'POST', '/api/context-graph/create', { id: contextGraphId, name: 'private captures',
      accessPolicy: 1, publishPolicy: 0, allowedAgents: [agentAddress], register: true });
    if (made.created !== contextGraphId || !made.onChainId) throw new Error(`the graph was not created and registered: ${JSON.stringify(made).slice(0, 300)}`);
    own = await captureAndList(OWNER, { contextGraphId });
    await published(OWNER, own, contextGraphId);
    if (await inStore(OWNER, own.open) === 0) throw new Error('its own store does not show the event, so the look shows nothing');
    later = await captureAndList(OWNER);
    await published(OWNER, later);
  });
  if (!ready) throw new Error('nothing that another node could be asked for');
  await check(`node ${OUTSIDER}, not a member, gets no event of the private graph`, async () => {
    // By the time the later public event is there, the earlier one would be too.
    await until(async () => ({ ok: await inStore(OUTSIDER, later.open) > 0, why: 'its store does not have the later public event' }), WAIT, 5000);
    const held = await inStore(OUTSIDER, own.open);
    if (held > 0) throw new Error(`its store has ${held} statements about the event`);
    for (const finalized of ['true', 'false']) {
      const answer = await settled(OUTSIDER, 'GET', eventsOf(contextGraphId, { finalized }));
      const none = answer.status === 200 && answer.json?.epcisBody?.queryResults?.resultsBody?.eventList?.length === 0;
      if (!none && ![403, 404].includes(answer.status)) throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    }
  });
  await check(`node ${OUTSIDER}, not a member, can't capture into the private graph`, async () => {
    const answer = await settled(OUTSIDER, 'POST', '/api/epcis/capture', { contextGraphId, epcisDocument: { public: epcisDocument(newEvent()) } });
    if (![403, 404].includes(answer.status)) throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
  });
}

console.log('=== Without an access policy, and in a private graph ===');
await captureWithoutPolicy();
await check('the part ran to its end', privateGraph);
for (const node of nodes) {
  console.log(`=== Captures of node ${node} ===`);
  await check('the part ran to its end', () => capture(node));
}
process.exitCode = finish();
