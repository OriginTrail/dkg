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
//      node 3, which isn't on the list, is refused. The event is in no graph of
//      node 3, where the same query does find the public one.
//
// Exit code: 0 when every check passed, else 1.
// Env: DEVNET_DIR, API_PORT_BASE, and EPCIS_WAIT_SEC (180), the longest wait.
import { randomUUID } from 'node:crypto';
import { bare, checkRun, devnetFromEnv, until } from './lib/devnet-check-run.mjs';

const GRAPH = 'devnet-test', ALLOWED = 2, OTHER = 3;
const WAIT = Number(process.env.EPCIS_WAIT_SEC || 180);
const nodes = process.argv.length > 2 ? process.argv.slice(2).map(Number) : [5, 4];
if (nodes.some(node => !Number.isInteger(node) || node < 1 || node === ALLOWED || node === OTHER)) {
  console.error(`usage: devnet-test-epcis.mjs [<capturing node> ...], not ${ALLOWED} or ${OTHER}`);
  process.exit(1);
}
const devnet = devnetFromEnv();
const { check, finish } = checkRun();

const epcisDocument = event => ({
  '@context': { '@vocab': 'https://gs1.github.io/EPCIS/', type: '@type', eventID: '@id' },
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2026-05-05T00:00:00Z',
  epcisBody: { eventList: [{ type: 'ObjectEvent', eventID: event.id, eventTime: '2026-05-05T11:00:00Z', eventTimeZoneOffset: '+00:00',
    action: 'OBSERVE', epcList: [event.epc], bizStep: 'https://ref.gs1.org/cbv/BizStep-receiving' }] },
});
const newEvent = () => { const id = randomUUID(); return { id: `urn:uuid:${id}`, epc: `urn:epc:id:sgtin:4012345.011111.${id}` }; };

/** What a node lists for an event, by its ID and by its EPC: it has to be the same single event. */
async function listed(node, event, finalized) {
  const lists = [];
  for (const filter of [{ eventID: event.id }, { epc: event.epc }]) {
    const body = await devnet.ask(node, 'GET', `/api/epcis/events?${new URLSearchParams({ contextGraphId: GRAPH, finalized, ...filter })}`);
    lists.push(body.epcisBody.queryResults.resultsBody.eventList);
  }
  const once = lists.every(list => list.length === 1 && list[0].eventID === event.id && list[0].type === 'ObjectEvent' && list[0].epcList?.includes(event.epc));
  return { ok: once, row: lists[0][0], lists, why: `node ${node} lists ${lists.map(list => list.length).join(' by its ID and ')} by its EPC: ${JSON.stringify(lists[0]).slice(0, 300)}` };
}
/** Waits for the finalized event; more than one is a failure at once, not something to wait out. */
async function finalizedOnce(node, event) {
  const seen = await until(async () => {
    const now = await listed(node, event, 'true');
    return { ...now, ok: now.lists.every(list => list.length > 0) };
  }, WAIT);
  const now = await listed(node, event, 'true');
  if (!now.ok) throw new Error(now.why);
  return seen.row;
}
const stateOf = (node, captureID) => devnet.ask(node, 'GET', `/api/epcis/capture/${encodeURIComponent(captureID)}`);

/** Captures a new document and lists its event before the publication, which can be quick: up to three documents. */
async function captureAndList(node, allowedPeer) {
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    const open = newEvent(), closed = newEvent();
    const answer = await devnet.api(node, 'POST', '/api/epcis/capture', { contextGraphId: GRAPH,
      epcisDocument: { public: epcisDocument(open), private: epcisDocument(closed) },
      publishOptions: { accessPolicy: 'allowList', allowedPeers: [allowedPeer] } });
    const { captureID, eventCount } = answer.json ?? {};
    if (answer.status !== 202 || !captureID || eventCount !== 1) throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    const before = await listed(node, open, 'false');
    // The publication takes the event out of shared memory, so only a list from before it counts.
    const { state } = await stateOf(node, captureID);
    if (before.ok) return { captureID, open, closed, state };
    if (state !== 'finalized') throw new Error(`the capture is ${state}, and ${before.why}`);
  }
  throw new Error('three captures were published before their events could be listed');
}

/** The graphs of a node that hold an event. */
async function graphsWith(node, event) {
  const { rows, error } = await devnet.rows(node, { contextGraphId: GRAPH, includeContextGraphPartitions: true,
    sparql: `SELECT DISTINCT ?g WHERE { GRAPH ?g { <${event.id}> ?p ?o } }` });
  if (error) throw new Error(`node ${node}: ${error}`);
  return rows.map(row => bare(row.g));
}
/** The answer to a node that asks another one for the private part of an asset; a busy or unreachable node is asked again. */
async function askForPrivate(node, publisherPeerId, kaUal) {
  let answer;
  await until(async () => {
    answer = await devnet.api(node, 'POST', '/api/access/request', { publisherPeerId, kaUal });
    return { ok: [200, 403].includes(answer.status), why: `HTTP ${answer.status} ${answer.text.slice(0, 200)}` };
  }, 60, 5000);
  return answer;
}

async function capture(node) {
  const peerId = async number => (await devnet.ask(number, 'GET', '/api/agent/identity')).peerId;
  const publisher = await peerId(node), allowedPeer = await peerId(ALLOWED);
  let captured, ual;
  const accepted = await check(`node ${node} accepts a capture, and lists its event once before the publication`, async () => {
    captured = await captureAndList(node, allowedPeer);
    return `the capture was ${captured.state}`;
  });
  if (!accepted) throw new Error('without a capture there is nothing more to check');
  const { captureID, open, closed } = captured;

  const published = await check(`the capture of node ${node} is finalized, and its event listed once`, async () => {
    const { state, error } = await until(async () => {
      const now = await stateOf(node, captureID);
      return { ok: ['finalized', 'failed'].includes(now.state), ...now, why: `the capture is ${now.state}` };
    }, WAIT);
    if (state !== 'finalized') throw new Error(`the capture is ${state}: ${error}`);
    ual = (await finalizedOnce(node, open))['dkg:ual'];
    if (!ual) throw new Error('the event comes without the address of its asset');
  });
  if (!published) throw new Error('without a publication there is nothing more to check');

  await check(`node ${OTHER} lists the event of node ${node} once`, () => finalizedOnce(OTHER, open).then(() => {}));
  await check(`node ${ALLOWED}, on the list, gets the private event of node ${node}`, async () => {
    const answer = await askForPrivate(ALLOWED, publisher, ual);
    const about = answer.json?.quads?.filter(quad => bare(quad.subject) === closed.id) ?? [];
    if (answer.status !== 200 || answer.json.granted !== true || about.length === 0) throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    return `${about.length} statements`;
  });
  await check(`node ${OTHER}, not on the list, is refused and holds only the public event of node ${node}`, async () => {
    const answer = await askForPrivate(OTHER, publisher, ual);
    if (answer.status !== 403 || answer.json?.code !== 'ACCESS_DENIED') throw new Error(`HTTP ${answer.status} ${answer.text.slice(0, 300)}`);
    if ((await graphsWith(OTHER, open)).length === 0) throw new Error('the query does not find the public event either, so it shows nothing');
    const held = await graphsWith(OTHER, closed);
    if (held.length > 0) throw new Error(`the private event is in ${held.join(', ')}`);
  });
  await check(`node ${node} lists the event once after its restart`, async () => {
    const restarted = await devnet.devnetSh(['restart-node', String(node)]);
    if (restarted.status !== 0) throw new Error(`the node did not start: ${restarted.output.slice(-300)}`);
    const { state } = await stateOf(node, captureID);
    if (state !== 'finalized') throw new Error(`the capture is ${state} now`);
    await finalizedOnce(node, open);
  });
}

for (const node of nodes) {
  console.log(`=== Captures of node ${node} ===`);
  await check('the part ran to its end', () => capture(node));
}
process.exitCode = finish();
