// SPDX-License-Identifier: Apache-2.0
/**
 * Helpers of the absent-member suite: a node's API with a time limit, private
 * graphs and the signed way into them, assets and their updates, nodes that go
 * away and come back, a temporary seventh node, and what a node's log and its
 * store say.
 */
import { execFile } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { promisify } from 'node:util';
import {
  DEVNET_DIR, REPO_ROOT, RPC, fetchRetry, lexical, readNodeConfig, sleep, unwrapIri, type DevnetNode,
} from '../_bootstrap/harness';
import { devnetPortEnv } from '../_bootstrap/node-lifecycle';
import { selectBindings } from '../_bootstrap/select-response';
import type { Ask } from '../answers-on-every-store/nodes';

const run = promisify(execFile);
/** Part of every name this run makes, so it can run again on the same devnet. */
export const RUN = Date.now().toString(36);
const STARTED = Date.now();
/** One line of the run's log, with the time since its start. */
export const say = (text: string): void => console.log(`[absent-member] ${Math.round((Date.now() - STARTED) / 1000)} s: ${text}`);

/** What is left of a limit that began at `since`. */
export const left = (since: number, limitMs: number): number => Math.max(0, since + limitMs - Date.now());

/** Asks until the answer is truthy; the error says what was seen last. */
export async function until<T>(
  label: string, timeoutMs: number, ask: () => Promise<T | false | null | undefined>, seen: () => string = () => '', everyMs = 1_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const answer = await ask();
    if (answer) return answer;
    if (Date.now() >= deadline) throw new Error(`${label}: not within ${Math.round(timeoutMs / 1000)} s. Last seen: ${seen() || 'nothing'}`);
    await sleep(everyMs);
  }
}

/** Something that must not happen has no end to wait for: `complaint` stays empty for the whole time. */
export async function stays(label: string, forMs: number, complaint: () => Promise<string>): Promise<void> {
  const end = Date.now() + forMs;
  do {
    const wrong = await complaint();
    if (wrong) throw new Error(`${label}: ${wrong}`);
    await sleep(2_000);
  } while (Date.now() < end);
}

// ───────────────────────── a node's API ─────────────────────────

/** A node, and who its user is. */
export interface Person extends DevnetNode { address: string; peerId: string }
export interface Answer { status: number; json: any; raw: string }

/** One request, sent once. No answer within `timeoutMs` is status 0. */
export async function api(node: DevnetNode, method: 'GET' | 'POST', route: string, body?: unknown, timeoutMs = 60_000): Promise<Answer> {
  try {
    const res = await fetch(`http://127.0.0.1:${node.apiPort}${route}`, {
      method,
      signal: AbortSignal.timeout(timeoutMs),
      headers: { authorization: `Bearer ${node.authToken}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const raw = await res.text();
    let json: any = {};
    try { json = JSON.parse(raw) ?? {}; } catch { /* `raw` says it */ }
    return { status: res.status, json, raw };
  } catch (error: any) {
    return { status: 0, json: {}, raw: String(error?.cause?.code ?? error?.message ?? error) };
  }
}

export const says = (answer: Answer | undefined): string => (answer ? `HTTP ${answer.status} ${answer.raw.replace(/\s+/g, ' ').slice(0, 400)}` : 'no answer yet');
const isGood = (answer: Answer): boolean => answer.status >= 200 && answer.status < 300 && answer.status !== 207;
const isRetryable = (answer: Answer): boolean => answer.status === 503 && answer.json.retryable === true;

/** Sent again for as long as the node answers "503, retryable", 60 s at most: a node that has just started does. */
async function steady(node: DevnetNode, method: 'GET' | 'POST', route: string, body?: unknown, timeoutMs?: number): Promise<Answer> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const answer = await api(node, method, route, body, timeoutMs);
    if (!isRetryable(answer) || Date.now() > deadline) return answer;
    await sleep(2_000);
  }
}

export async function identify(node: DevnetNode): Promise<Person> {
  const answer = await steady(node, 'GET', '/api/agent/identity');
  if (answer.status !== 200 || !answer.json.agentAddress || !answer.json.peerId) throw new Error(`node${node.num} does not say who it is: ${says(answer)}`);
  return { ...node, address: answer.json.agentAddress, peerId: answer.json.peerId };
}

// ───────────────────────── graphs and members ─────────────────────────

export interface Graph { id: string; label: string; curator: Person }
const routeOf = (graph: Graph, verb: string): string => `/api/context-graph/${encodeURIComponent(graph.id)}/${verb}`;
const same = (a: unknown, b: string): boolean => String(a ?? '').toLowerCase() === b.toLowerCase();

/** A private graph on the chain that these people may join without being asked about. */
export async function createPrivateGraph(curator: Person, label: string, invited: Person[]): Promise<Graph> {
  const id = `${curator.address}/absent-${label}-${RUN}`;
  let answer = await steady(curator, 'POST', '/api/context-graph/create', {
    id, name: `absent ${label}`, accessPolicy: 1, publishPolicy: 0, register: true, allowedAgents: [curator, ...invited].map((person) => person.address),
  }, 150_000);
  if (!isGood(answer) || !answer.json.created) throw new Error(`create the graph ${id}: ${says(answer)}`);
  const graph: Graph = { id: answer.json.created, label, curator };
  if (answer.json.registered !== true) {
    await until(`register the graph ${id}`, 60_000, async () => {
      answer = await api(curator, 'POST', '/api/context-graph/register', { id: graph.id }, 150_000);
      return isGood(answer) || (answer.status === 409 && /already registered/i.test(answer.raw));
    }, () => says(answer), 2_000);
  }
  return graph;
}

/** The signed request to the curator, until the curator has it. Resolves to `member` for somebody invited, else to `pending`. */
export async function askToJoin(person: Person, graph: Graph): Promise<'member' | 'pending'> {
  let answer: Answer | undefined;
  const multiaddr = readFileSync(join(graph.curator.home, 'multiaddr'), 'utf8').trim();
  await until(`node${person.num} connects to the curator`, 60_000, async () => {
    answer = await api(person, 'POST', '/api/connect', { multiaddr });
    return answer.json.connected === true;
  }, () => says(answer), 3_000);
  const signed = await steady(person, 'POST', routeOf(graph, 'sign-join'), {});
  if (!isGood(signed) || !signed.json.delegation) throw new Error(`node${person.num} signs its request to join ${graph.label}: ${says(signed)}`);
  const body = { delegation: signed.json.delegation, curatorPeerId: graph.curator.peerId, agentName: `absent-${person.num}` };
  return until(`node${person.num} hands in its request to join ${graph.label}`, 120_000, async () => {
    answer = await api(person, 'POST', routeOf(graph, 'request-join'), body);
    if (!isGood(answer)) return false;
    if (answer.json.alreadyMember === true) return 'member';
    return answer.json.status === 'pending' && Number(answer.json.delivered) > 0 && 'pending';
  }, () => says(answer), 10_000);
}

export const participants = async (node: DevnetNode, graph: Graph): Promise<string[]> => {
  const answer = await steady(node, 'GET', routeOf(graph, 'participants'));
  return (answer.json.allowedAgents ?? []).map((address: unknown) => String(address).toLowerCase());
};

/** Somebody invited joins, and follows the graph once their own node knows that they are a member. */
export async function joinGraph(person: Person, graph: Graph): Promise<void> {
  const became = await askToJoin(person, graph);
  if (became !== 'member') throw new Error(`node${person.num} is invited to ${graph.label}, but its request waits for an approval`);
  let known: string[] = [];
  await until(`node${person.num} knows that it is a member of ${graph.label}`, 120_000, async () => {
    known = await participants(person, graph);
    return known.includes(person.address.toLowerCase());
  }, () => `members ${known.join(', ') || 'none'}`, 2_000);
  const answer = await steady(person, 'POST', '/api/subscribe', { contextGraphId: graph.id, includeSharedMemory: true });
  if (!isGood(answer)) throw new Error(`node${person.num} follows ${graph.label}: ${says(answer)}`);
}

/** Whether the curator has this person's request and has not decided on it. */
export async function untilRequested(person: Person, graph: Graph): Promise<void> {
  let answer: Answer | undefined;
  await until(`the curator has the request of node${person.num} for ${graph.label}`, 60_000, async () => {
    answer = await api(graph.curator, 'GET', routeOf(graph, 'join-requests'));
    return (answer.json.requests ?? []).some((request: any) => request.status === 'pending' && same(request.agentAddress, person.address));
  }, () => says(answer));
}

/** One of the curator's decisions about a person: approve-join, redeliver-approval or remove-participant. */
export const decide = (graph: Graph, verb: 'approve-join' | 'redeliver-approval' | 'remove-participant', person: Person): Promise<Answer> =>
  steady(graph.curator, 'POST', routeOf(graph, verb), { agentAddress: person.address });

/** For which of these graphs the curator's list of approvals still to deliver names the person. */
async function approvalsToDeliver(person: Person, graphs: Graph[]): Promise<string[]> {
  const answer = await steady(graphs[0]!.curator, 'GET', '/api/context-graphs/pending-redeliveries');
  if (answer.status !== 200 || !Array.isArray(answer.json.pending)) throw new Error(`the list of approvals still to deliver: ${says(answer)}`);
  return graphs.filter((graph) => answer.json.pending.some((entry: any) => entry.contextGraphId === graph.id && same(entry.agentAddress, person.address))).map((graph) => graph.label);
}

/** Asks for that list until it is as wanted or the time is over, and returns what it named last. */
export async function watchApprovals(person: Person, graphs: Graph[], forMs: number, wanted: (labels: string[]) => boolean): Promise<string[]> {
  const deadline = Date.now() + forMs;
  for (;;) {
    const labels = await approvalsToDeliver(person, graphs);
    if (wanted(labels) || Date.now() >= deadline) return labels;
    await sleep(2_000);
  }
}

// ───────────────────────── assets ─────────────────────────

export interface Asset { graph: Graph; label: string; name: string; subject: string; value: string }
const PREDICATE = 'urn:absent-member:value';
const assetRoute = (asset: Asset, verb: string): string => `/api/knowledge-assets/${encodeURIComponent(asset.name)}/${verb}`;
const subjectsOf = (graph: Graph): string => `urn:absent-member:${RUN}:${graph.label}:`;

/**
 * Writes, finalizes and shares one asset with one statement. A node that has
 * just started may not hold the graph's definition yet and then refuses the
 * write as one to an unknown graph: that is asked again, and nothing else is.
 */
export async function share(node: DevnetNode, graph: Graph, label: string, value = `${label} 1`): Promise<Asset> {
  const asset: Asset = { graph, label, name: `${graph.label}-${label}-${RUN}`, subject: `${subjectsOf(graph)}${label}`, value };
  const deadline = Date.now() + 120_000;
  const body = { contextGraphId: graph.id, name: asset.name, quads: [{ subject: asset.subject, predicate: PREDICATE, object: `"${value}"` }], alsoShareSwm: true };
  const write = (): Promise<Answer> => steady(node, 'POST', '/api/knowledge-assets', body, 90_000);
  let answer = await write();
  while (answer.status === 400 && answer.json.code === 'CONTEXT_GRAPH_NOT_FOUND' && Date.now() < deadline) {
    await sleep(2_000);
    answer = await write();
  }
  while ((answer.status === 207 || isRetryable(answer)) && Date.now() < deadline) {
    await sleep(2_000);
    answer = await api(node, 'POST', assetRoute(asset, 'swm/share'), { contextGraphId: graph.id }, 90_000);
  }
  if (!isGood(answer)) throw new Error(`node${node.num} shares ${asset.name}: ${says(answer)}`);
  return asset;
}

export async function publish(node: DevnetNode, asset: Asset): Promise<Asset> {
  const answer = await steady(node, 'POST', assetRoute(asset, 'vm/publish'), { contextGraphId: asset.graph.id }, 240_000);
  if (answer.status !== 200 || answer.json.status !== 'confirmed') throw new Error(`node${node.num} publishes ${asset.name}: ${says(answer)}`);
  return asset;
}

/** Replaces the one statement of a published asset and publishes that. */
export async function update(node: DevnetNode, asset: Asset, value: string): Promise<Asset> {
  // pull-from opens the published asset; discard drops the copied statement, so the new draft holds the new one only.
  for (const [verb, options] of [['wm/pull-from', { layer: 'vm', onConflict: 'replace' }], ['wm/discard', {}]] as const) {
    const answer = await steady(node, 'POST', assetRoute(asset, verb), { contextGraphId: asset.graph.id, ...options });
    if (answer.status !== 200) throw new Error(`node${node.num} opens ${asset.name} for an update (${verb}): ${says(answer)}`);
  }
  return publish(node, await share(node, asset.graph, asset.label, value));
}

/** A way to read a graph. `distinct`: a value may come twice, from the shared and the published copy. */
export interface Reading { name: string; options: Record<string, unknown>; distinct?: boolean }
export const SHARED: Reading = { name: 'shared view', options: { view: 'shared-working-memory' } };
export const PUBLISHED: Reading = { name: 'verifiable view', options: { view: 'verifiable-memory' } };
export const EVERY_WAY: Reading[] = [
  PUBLISHED,
  { name: 'no view named', options: {} },
  { name: 'published and shared together', options: { includeSharedMemory: true }, distinct: true },
];

/** How the node's answer differs from "each of these assets has its value, once", or an empty text. */
export async function differences(node: DevnetNode, assets: Asset[], reading: Reading): Promise<string> {
  const { graph } = assets[0]!;
  const answer = await api(node, 'POST', '/api/query', { sparql: `SELECT ?s ?o WHERE { ?s <${PREDICATE}> ?o }`, contextGraphId: graph.id, ...reading.options }, 30_000);
  if (answer.status !== 200) return `${reading.name}: ${says(answer)}`;
  const rows = selectBindings(answer.json, { strict: false, reject: () => { throw new Error(`node${node.num} answers a query without rows: ${says(answer)}`); } });
  const values = new Map<string, string[]>();
  for (const row of rows) values.set(unwrapIri(row.s), [...values.get(unwrapIri(row.s)) ?? [], lexical(row.o)]);
  const wrong = assets.map((asset) => {
    const all = values.get(asset.subject) ?? [];
    const got = reading.distinct ? [...new Set(all)] : all;
    return got.length === 1 && got[0] === asset.value ? '' : `${asset.name} [${got.join(', ')}] instead of [${asset.value}]`;
  }).filter(Boolean);
  return wrong.length ? `${reading.name}: ${assets.length - wrong.length} of ${assets.length} right; ${wrong.slice(0, 4).join('; ')}${wrong.length > 4 ? '; …' : ''}` : '';
}

const allDifferences = async (node: DevnetNode, assets: Asset[], readings: Reading[]): Promise<string> =>
  (await Promise.all(readings.map((reading) => differences(node, assets, reading)))).filter(Boolean).join(' | ');

/** Waits until the node reads each of these assets of one graph with its value, once and with no other. */
export async function untilReads(node: DevnetNode, assets: Asset[], readings: Reading[], timeoutMs: number): Promise<void> {
  const began = Date.now();
  const what = assets.length === 1 ? assets[0]!.name : `${assets.length} assets of ${assets[0]!.graph.label}`;
  let seen = '';
  await until(`node${node.num} reads ${what}`, timeoutMs, async () => {
    seen = await allDifferences(node, assets, readings);
    return !seen;
  }, () => seen);
  say(`node${node.num} reads ${what} (after ${Math.round((Date.now() - began) / 1000)} s of ${Math.round(timeoutMs / 1000)} s)`);
}

export const staysRead = (node: DevnetNode, assets: Asset[], readings: Reading[], forMs: number): Promise<void> =>
  stays(`node${node.num} does not keep what it read`, forMs, () => allDifferences(node, assets, readings));

/**
 * The question for these assets of one graph and the right answer, for a watch
 * over what a node says. It names the assets: while a node catches up, shared
 * memory can show a published asset again for a moment.
 */
export const asking = (assets: Asset[], { name, options, distinct }: Reading): Ask => ({
  name, options, contextGraphId: assets[0]!.graph.id,
  sparql: `SELECT ${distinct ? 'DISTINCT ' : ''}?s ?o WHERE { VALUES ?s { ${assets.map((asset) => `<${asset.subject}>`).join(' ')} } ?s <${PREDICATE}> ?o }`,
  right: assets.map((asset) => ({ s: asset.subject, o: asset.value })),
});

/** The assets of a graph that lie in the node's own store, asked there and not through the node. */
export async function namesInStore(node: DevnetNode, assets: Asset[]): Promise<string[]> {
  const { store } = JSON.parse(readFileSync(join(node.home, 'config.json'), 'utf8'));
  if (store?.backend !== 'oxigraph-server') throw new Error(`node${node.num} runs on ${store?.backend}, not on the server this suite gave it`);
  const query = `SELECT DISTINCT ?s WHERE { GRAPH ?g { ?s <${PREDICATE}> ?o } FILTER(STRSTARTS(STR(?s), "${subjectsOf(assets[0]!.graph)}")) }`;
  const res = await fetchRetry(`http://127.0.0.1:${store.options.port}/query`, {
    method: 'POST', body: query, signal: AbortSignal.timeout(20_000),
    headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' },
  });
  if (!res.ok) throw new Error(`the store of node${node.num}: HTTP ${res.status}`);
  const found = new Set((await res.json() as any).results.bindings.map((row: any) => row.s.value));
  return assets.filter((asset) => found.has(asset.subject)).map((asset) => asset.name);
}

// ───────────────────────── a node's log ─────────────────────────

const logOf = (node: DevnetNode): string => join(node.home, 'daemon.log');
export const logSize = (node: DevnetNode): number => (existsSync(logOf(node)) ? statSync(logOf(node)).size : 0);

/** A share as it went to the members directly: which key encrypted it, and which message of that key it was. */
export interface DirectShare { epoch: string; index: number }

/** The direct shares of a graph that a node sent or opened since its log had the size `from` (a log that began anew is read whole). */
export function directShares(node: DevnetNode, did: 'sent' | 'opened', graph: Graph, from: number): DirectShare[] {
  const log = readFileSync(logOf(node));
  const words = did === 'sent' ? 'broadcast send' : 'broadcast receive success';
  const found = log.subarray(from <= log.length ? from : 0).toString('utf8')
    .matchAll(new RegExp(`SWM sender-key ${words}: .*? contextGraph=(\\S+) epoch=(\\S+) messageIndex=(\\d+)`, 'g'));
  return [...found].filter((match) => match[1] === graph.id).map((match) => ({ epoch: match[2]!, index: Number(match[3]) }));
}

/** Waits until the node has opened this direct share itself, whatever a catch-up brought it meanwhile. */
export async function untilOpened(node: DevnetNode, graph: Graph, sent: DirectShare, from: number, timeoutMs: number): Promise<void> {
  let opened: DirectShare[] = [];
  await until(`node${node.num} opens the direct share ${sent.index} of key ${sent.epoch}`, timeoutMs, async () => {
    opened = directShares(node, 'opened', graph, from);
    return opened.some((one) => one.epoch === sent.epoch && one.index === sent.index);
  }, () => `opened ${opened.map((one) => `${one.index} of ${one.epoch}`).join(', ') || 'none'}`);
}

// ───────────────────────── nodes that go away ─────────────────────────

async function devnetSh(args: string[], env: Record<string, string> = {}): Promise<void> {
  try {
    await run('bash', [join(REPO_ROOT, 'scripts/devnet.sh'), ...args], {
      cwd: REPO_ROOT, timeout: 360_000, maxBuffer: 16 * 1024 * 1024,
      env: { ...process.env, DEVNET_DIR, ...devnetPortEnv(DEVNET_DIR, RPC), ...env },
    });
  } catch (error: any) {
    const lines = `${error?.stdout ?? ''}\n${error?.stderr ?? ''}`.split('\n').filter((line) => line.trim() && !/token|bearer/i.test(line));
    throw new Error(`devnet.sh ${args.join(' ')} ended with ${error?.code ?? error?.signal}: ${lines.slice(-6).join(' | ').slice(0, 800)}`);
  }
}

async function untilUp(node: DevnetNode): Promise<void> {
  let answer: Answer | undefined;
  await until(`node${node.num} answers`, 120_000, async () => {
    answer = await api(node, 'GET', '/api/status', undefined, 10_000);
    return answer.status === 200;
  }, () => says(answer));
}

export async function stop(node: DevnetNode): Promise<void> {
  await devnetSh(['stop-node', String(node.num)]);
  let answer: Answer | undefined;
  await until(`node${node.num} is off`, 30_000, async () => {
    answer = await api(node, 'GET', '/api/status', undefined, 5_000);
    return answer.status === 0;
  }, () => says(answer));
  say(`node${node.num} is off`);
}

/** Starts a node that is off; one that runs is left alone. Resolves to when it answered. */
export async function start(node: DevnetNode): Promise<number> {
  if ((await api(node, 'GET', '/api/status', undefined, 15_000)).status === 200) return Date.now();
  await devnetSh(['start-node', String(node.num)]);
  await untilUp(node);
  say(`node${node.num} is on`);
  return Date.now();
}

export async function restartTogether(nodes: DevnetNode[]): Promise<number> {
  await Promise.all(nodes.map(async (node) => {
    await devnetSh(['restart-node', String(node.num)]);
    await untilUp(node);
  }));
  say(`${nodes.map((node) => `node${node.num}`).join(' and ')} have restarted together`);
  return Date.now();
}

const portInUse = (port: number): Promise<boolean> => new Promise((done) => {
  const socket = connect({ host: '127.0.0.1', port }, () => { socket.destroy(); done(true); });
  socket.on('error', () => done(false));
});

const MARK = '.absent-member';

/** An Edge of our own whose store can be asked directly. */
export async function addTemporaryEdge(): Promise<Person> {
  const ports = devnetPortEnv(DEVNET_DIR, RPC);
  const storeBase = Number(process.env.DEVNET_OXIGRAPH_BASE || 7900);
  for (const num of [7, 8, 9, 10]) {
    if (existsSync(join(DEVNET_DIR, `node${num}`))) continue;
    const taken = await Promise.all([Number(ports.API_PORT_BASE) + num - 1, Number(ports.LIBP2P_PORT_BASE) + num - 1, storeBase + num].map(portInUse));
    if (taken.includes(true)) continue;
    await devnetSh(['addnode', String(num), 'edge'], {
      DEVNET_ADDNODE_MARK_NAME: MARK,
      DEVNET_ADDNODE_MARK_TEXT: RUN,
      DEVNET_ADDNODE_CONFIG_OVERRIDES: JSON.stringify({ store: { backend: 'oxigraph-server', options: { port: storeBase + num } } }),
    });
    const node = readNodeConfig(num);
    await untilUp(node);
    say(`node${num} added`);
    return identify(node);
  }
  throw new Error('no free number for a temporary node: a folder or a port of each of 7 to 10 is taken');
}

/** Stops and removes every node that this run added, also one whose start failed; its log stays in .devnet/absent-member/. */
export async function removeTemporaryEdges(): Promise<void> {
  const failed: string[] = [];
  for (const num of [7, 8, 9, 10]) {
    const home = join(DEVNET_DIR, `node${num}`);
    const mark = join(home, MARK);
    if (!existsSync(mark) || readFileSync(mark, 'utf8').trim() !== RUN) continue;
    // A node that does not stop, or can't be removed, keeps its folder, and the next one is removed all the same.
    try {
      await devnetSh(['stop-node', String(num)]);
      const kept = join(DEVNET_DIR, 'absent-member');
      mkdirSync(kept, { recursive: true });
      if (existsSync(join(home, 'daemon.log'))) copyFileSync(join(home, 'daemon.log'), join(kept, `node${num}-${RUN}.log`));
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
    } catch (error) { failed.push(`node${num}: ${String(error)}`); }
  }
  if (failed.length > 0) throw new Error(`temporary nodes are left: ${failed.join('; ')}`);
}
