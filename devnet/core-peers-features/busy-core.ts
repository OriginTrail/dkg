// SPDX-License-Identifier: Apache-2.0
/**
 * What the test with a Core that is stopped for a moment needs: a public graph
 * of an Edge, drafts and their shares, what the author's log says about who a
 * share went to, when a Core applied it, and the stop itself.
 *
 * "Applied" is read from the receiver's `swm_update_applied` line. Only the
 * handler of a share sent straight to the node writes it, with the peer that
 * sent it and the share's operation id. So the graph's catalog, a sync on
 * connect, the reconciler and a publish can't be taken for a share's arrival.
 */
import { execFileSync, spawn } from 'node:child_process';
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  DEVNET_DIR, REPO_ROOT, getJson, postJson, queryNode, sleep, waitFor, type DevnetNode,
} from '../_bootstrap/harness';
import * as lifecycle from '../_bootstrap/node-lifecycle';
import { literalText } from '../_bootstrap/published-values';
import { arrivalDelay, timeOf } from './share-arrivals';

const PATHS: lifecycle.DevnetPaths = { repoRoot: REPO_ROOT, devnetDir: DEVNET_DIR };
const RUN = Date.now().toString(36);
export const SUB_GRAPH = 'reports';
export const VALUE = 'https://schema.org/name';
const ALL_NODES = [1, 2, 3, 4, 5, 6];

/** A scene that did not come about shows nothing about the nodes, so it must not pass. */
export const notRun = (why: string): Error => new Error(`NOT RUN: ${why}`);
export const isNotRun = (error: unknown): error is Error => error instanceof Error && error.message.startsWith('NOT RUN: ');
export const say = (text: string): void => console.log(`[busy-core] ${text}`);

// ───────────────────────────── API ─────────────────────────────

/** A node whose user makes shares. */
export interface Author extends DevnetNode { address: string; peerId: string }
interface Answer { status: number; json: any }
const says = (answer: Answer): string => `HTTP ${answer.status} ${JSON.stringify(answer.json)?.slice(0, 400)}`;

/** One POST that has to succeed; "503, retryable" is asked again for a minute. */
async function post(node: DevnetNode, route: string, body: unknown, what: string): Promise<any> {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const answer = await postJson(node, route, body);
    if (answer.status >= 200 && answer.status < 300 && answer.status !== 207) return answer.json;
    if (answer.status !== 503 || answer.json?.retryable !== true || Date.now() > deadline) {
      throw new Error(`node${node.num} ${what}: ${says(answer)}`);
    }
    await sleep(1_000);
  }
}

export async function identify(node: DevnetNode): Promise<Author> {
  const answer = await getJson(node, '/api/agent/identity');
  if (answer.status !== 200 || !answer.json?.agentAddress || !answer.json?.peerId) throw new Error(`node${node.num} does not say who it is: ${says(answer)}`);
  return { ...node, address: answer.json.agentAddress, peerId: answer.json.peerId };
}

/** What a peer supports that signs confirmations: by this a node knows that the peer is a Core. */
const CORE_PROTOCOL = /^\/dkg\/[\d.]+\/storage-ack$/;

/**
 * Connects `node` to every one of these Cores. A node dials its Cores only when it starts, and a Core that starts
 * again dials only the Cores before it. So after a restart of a Core nobody connects the Edges to it again, and a
 * share of theirs doesn't go to it. A connection counts once the node knows that the peer is a Core.
 */
export async function connectToCores(node: DevnetNode, cores: readonly DevnetNode[]): Promise<void> {
  for (const core of cores) {
    const multiaddr = readFileSync(join(DEVNET_DIR, `node${core.num}`, 'multiaddr'), 'utf8').trim();
    const peerId = multiaddr.slice(multiaddr.lastIndexOf('/') + 1);
    let seen = '';
    await waitFor(`node${node.num} is connected to the Core node${core.num}`, 60_000, 1_000, async () => {
      const { status, json } = await getJson(node, `/api/peer-info?peerId=${encodeURIComponent(peerId)}`);
      seen = `HTTP ${status}, connected: ${json?.connected}, protocols: ${JSON.stringify(json?.protocols)}`;
      if (status !== 200) return null;
      if (json.connected === true) return (json.protocols as string[]).some((protocol) => CORE_PROTOCOL.test(protocol)) ? true : null;
      seen = `${seen}; connect: ${says(await postJson(node, '/api/connect', { multiaddr }))}`;
      return null;
    }).catch((err: Error) => { throw notRun(`${err.message}; last seen: ${seen}`); });
  }
}

/** A public graph on the chain, with one sub-graph, into which anybody may publish. */
async function createPublicGraph(owner: Author, label: string): Promise<string> {
  const created = await post(owner, '/api/context-graph/create', {
    id: `${owner.address}/busy-core-${label}-${RUN}`, name: `busy core ${label}`, accessPolicy: 0, publishPolicy: 1, register: true,
  }, `creates the graph ${label}`);
  const graph = String(created.created ?? '');
  if (!graph) throw new Error(`node${owner.num} creates the graph ${label}: ${JSON.stringify(created)}`);
  if (created.registered !== true) {
    let answer: Answer | undefined;
    await waitFor(`the graph ${graph} is registered`, 60_000, 2_000, async () => {
      answer = await postJson(owner, '/api/context-graph/register', { id: graph });
      return answer.status === 200 || /already registered/i.test(JSON.stringify(answer.json)) ? true : null;
    }).catch((err: Error) => { throw new Error(`${err.message}; last answer: ${answer && says(answer)}`); });
  }
  await createSubGraph(owner, graph);
  return graph;
}

const createSubGraph = (node: DevnetNode, graph: string): Promise<unknown> =>
  post(node, '/api/sub-graph/create', { contextGraphId: graph, subGraphName: SUB_GRAPH }, `creates the sub-graph of ${graph}`);

/** Waits until a node that has just subscribed knows the graph's sub-graph, so that it can write there. */
export async function untilSubGraphKnown(node: DevnetNode, graph: string): Promise<void> {
  let last = '';
  await waitFor(`node${node.num} knows the sub-graph of ${graph}`, 60_000, 500, async () => {
    const answer = await getJson(node, `/api/sub-graph/list?contextGraphId=${encodeURIComponent(graph)}`);
    last = says(answer);
    return answer.status === 200 && (answer.json.subGraphs as any[]).some((row) => row.name === SUB_GRAPH) ? true : null;
  }).catch((err: Error) => { throw notRun(`${err.message}; last answer: ${last}`); });
}

// ───────────────────────────── assets ─────────────────────────────

/** An asset with one statement; `subGraphName` is left out for the root of the graph. */
export interface Asset { contextGraphId: string; subGraphName?: string; name: string; subject: string; value: string }
export interface Share { asset: Asset; op: string; at: number; marks: Map<number, number> }

const assetRoute = (asset: Asset, verb: string): string => `/api/knowledge-assets/${asset.name}/${verb}`;
const placeOf = ({ contextGraphId, subGraphName }: Asset) => ({ contextGraphId, ...(subGraphName ? { subGraphName } : {}) });

/** Writes and seals the asset on its author's node only. */
async function write(author: Author, asset: Asset): Promise<Asset> {
  await post(author, '/api/knowledge-assets', {
    ...placeOf(asset), name: asset.name, quads: [{ subject: asset.subject, predicate: VALUE, object: JSON.stringify(asset.value) }],
  }, `drafts ${asset.name}`);
  return asset;
}

export const draft = (author: Author, place: Pick<Asset, 'contextGraphId' | 'subGraphName'>, label: string): Promise<Asset> =>
  write(author, { ...place, name: `busy-core-${label}-${RUN}`, subject: `urn:test:busy-core:${RUN}:${label}`, value: `${label} ${RUN}` });

/** The same asset, still unpublished and so under the same version, with another value. */
export async function redraft(author: Author, asset: Asset, value: string): Promise<Asset> {
  await post(author, assetRoute(asset, 'wm/pull-from'), { ...placeOf(asset), layer: 'swm', onConflict: 'replace' }, `opens ${asset.name} again`);
  // Drops the copied statement, so the new draft holds the new one only.
  await post(author, assetRoute(asset, 'wm/discard'), placeOf(asset), `empties ${asset.name}`);
  return write(author, { ...asset, value });
}

export async function share(author: Author, asset: Asset): Promise<Share> {
  const marks = markLogs();
  const at = Date.now();
  const answer = await post(author, assetRoute(asset, 'swm/share'), placeOf(asset), `shares ${asset.name}`);
  if (typeof answer.shareOperationId !== 'string') throw new Error(`the share of ${asset.name} names no operation: ${JSON.stringify(answer)}`);
  return { asset, op: answer.shareOperationId, at, marks };
}

async function publish(author: Author, asset: Asset): Promise<void> {
  const answer = await post(author, assetRoute(asset, 'vm/publish'), placeOf(asset), `publishes ${asset.name}`);
  if (answer.status !== 'confirmed') throw new Error(`node${author.num} publishes ${asset.name}: ${JSON.stringify(answer)}`);
}

/** The asset's values in the node's shared memory. */
export async function sharedValues(node: DevnetNode, asset: Asset): Promise<string[]> {
  const rows = await queryNode(node, `SELECT DISTINCT ?o WHERE { <${asset.subject}> <${VALUE}> ?o }`, {
    contextGraphId: asset.contextGraphId, subGraphName: asset.subGraphName, view: 'shared-working-memory',
  });
  return rows.map((row) => literalText(row.o)).sort();
}

/**
 * Waits until each of these Cores hosts the graph: a Core does once it has signed the confirmation of a publish.
 * Resolves with the Cores that subscribe to it as well.
 */
async function untilHosted(cores: readonly DevnetNode[], graph: string): Promise<number[]> {
  let rows: { num: number; row: any }[] = [];
  return waitFor(`the Cores host ${graph}`, 90_000, 1_000, async () => {
    rows = await Promise.all(cores.map(async ({ num }, index) => {
      const { status, json } = await getJson(cores[index]!, '/api/replication/cursors');
      return { num, row: status === 200 ? (json.cursors as any[]).find((row) => row.context_graph_id === graph) : undefined };
    }));
    return rows.every(({ row }) => row?.core_hosted === 1) ? rows.filter(({ row }) => row.subscribed !== 0).map(({ num }) => num) : null;
  }).catch((err: Error) => {
    throw notRun(`${err.message}; not yet: node ${rows.filter(({ row }) => row?.core_hosted !== 1).map(({ num }) => num).join(', ')}`);
  });
}

/**
 * A public graph with one published asset, which every Core hosts and none subscribes to. A Core subscribes to a
 * graph that it finds in its store before it hosts it, and it looks after each sync with a peer that connected. One
 * that hosts the graph already leaves it at that. So when a Core was faster than the publish, a new graph is made.
 */
export async function createHostedGraph(owner: Author, cores: readonly DevnetNode[], label: string): Promise<{ graph: string; beforePublish: Map<number, number> }> {
  for (let attempt = 1; attempt <= 5; attempt += 1) {
    const graph = await createPublicGraph(owner, `${label}-${attempt}`);
    const root = await draft(owner, { contextGraphId: graph }, `${label}-root-${attempt}`);
    await share(owner, root);
    const beforePublish = markLogs();
    await publish(owner, root);
    const subscribed = await untilHosted(cores, graph);
    if (subscribed.length === 0) return { graph, beforePublish };
    say(`node ${subscribed.join(', ')} subscribes to ${graph}; another graph is made`);
  }
  throw notRun('each of five new graphs had a Core that subscribed to it before it hosted it');
}

/**
 * Every five minutes from its start a Core syncs again with peers it has no fresh sync with, and refreshes what it
 * knows of its graphs. Either can end with a request for the catalog of every graph at every connected peer. Both
 * timers begin with one of these lines, so the log tells when they are due.
 */
const TIMER_LINES = ['RFC-64 public author-catalog transport started', 'Chain event poller started'];
const TIMER_MS = 5 * 60_000;
const QUIET_MS = 10_000;

function timerStarts(core: number): number[] {
  const lines = linesSince(core, new Map());
  return TIMER_LINES.map((text) => {
    const line = lines.filter((candidate) => candidate.includes(text)).at(-1);
    if (line === undefined) throw notRun(`the log of node${core} doesn't say when its timers started: no "${text}"`);
    return timeOf(line);
  });
}

/** What a Core says of the catalog of one graph, as far as it matters here. */
interface CatalogRow {
  readonly contextGraphId: string;
  readonly authorityState: string;
  readonly phase: string;
  readonly stableReason?: string | null;
  readonly providerHealth?: { readonly unresolvedReplayPeers?: number | null };
}

/**
 * Whether the Core has asked its connected peers for the graph's catalog, and isn't asking them now. A round in which a
 * peer failed, or promised a list that the Core couldn't take yet, is left incomplete: in a public graph the next one
 * comes with the look at all graphs every 15 minutes, or when the graph changes. So that Core is done, too.
 */
async function hasAskedPeers(core: DevnetNode, graph: string): Promise<{ done: boolean; state: string }> {
  const { status, json } = await getJson(core, '/api/status');
  const row = (json?.rfc64Catalog?.contextGraphs as CatalogRow[] | undefined)?.find(({ contextGraphId }) => contextGraphId === graph);
  if (status !== 200 || row === undefined) return { done: false, state: `node${core.num} doesn't name the graph (HTTP ${status})` };
  // The number of peers without an answer is empty until the Core has begun to ask.
  const unanswered = row.providerHealth?.unresolvedReplayPeers;
  const leftIncomplete = (row.phase === 'blocked' && row.stableReason === 'catalog-replay-incomplete')
    || (row.phase === 'unknown-freshness' && row.stableReason === 'catalog-replay-unverified');
  return {
    done: row.authorityState === 'accepted' && (row.phase === 'complete' || leftIncomplete) && typeof unanswered === 'number',
    state: `node${core.num} ${row.authorityState}, ${row.phase}${row.stableReason ? ` (${row.stableReason})` : ''}, ${unanswered ?? 'nobody asked yet'}`,
  };
}

/**
 * Waits until no Core will ask for the graph's catalog during the next `quietMs`: each has asked its peers, none was
 * at it or asked the graph's owner in the last 10 s, and none is due by its timers. A Core asks once when it has
 * looked at a graph that is new to it or has changed, and by its timers. The owner's log names it only if there was
 * a catalog to send, so each Core is asked whether it is done.
 */
export async function untilNoCoreAsks(owner: DevnetNode, cores: readonly DevnetNode[], graph: string, marks: Map<number, number>, quietMs: number): Promise<void> {
  const tails = await Promise.all(cores.map(async (core) => (await identify(core)).peerId.slice(-8)));
  const starts = cores.flatMap(({ num }) => timerStarts(num));
  const nextTimer = (at: number): number => Math.min(...starts.map((start) => TIMER_MS - ((at - start) % TIMER_MS)));
  const fits = (at: number): boolean =>
    nextTimer(at) >= quietMs && starts.every((start) => (at - start) % TIMER_MS >= QUIET_MS);
  const began = Date.now();
  if (!Array.from({ length: TIMER_MS / 1_000 }, (_, second) => began + second * 1_000).some(fits)) {
    throw notRun(`the Cores started at such times that their timers leave no ${quietMs / 1_000} s free: ${starts.map((start) => new Date(start).toISOString()).join(', ')}`);
  }
  let last = '';
  let quietSince = began;
  await waitFor('every Core has asked for the catalog, and none will soon', TIMER_MS + 60_000, 1_000, async () => {
    const states = await Promise.all(cores.map((core) => hasAskedPeers(core, graph)));
    if (!states.every(({ done }) => done)) quietSince = Date.now();
    const asked = linesSince(owner.num, marks)
      .filter((line) => line.includes('RFC-64 catalog head(s) to ') && tails.some((tail) => line.includes(tail)));
    if (asked.length > 0) quietSince = Math.max(quietSince, timeOf(asked.at(-1)!));
    last = `${states.map(({ state }) => state).join('; ')}; ${asked.at(-1) ?? 'the owner has told nobody'}; next timer in ${Math.round(nextTimer(Date.now()) / 1_000)} s`;
    return Date.now() - quietSince > QUIET_MS && fits(Date.now()) ? true : null;
  }).catch((err: Error) => { throw notRun(`${err.message}; last seen: ${last}`); });
  say(`waited ${((Date.now() - began) / 1_000).toFixed(0)} s (${last})`);
}

// ───────────────────────────── logs ─────────────────────────────

const logOf = (num: number): string => join(DEVNET_DIR, `node${num}`, 'daemon.log');
const markLogs = (): Map<number, number> =>
  new Map(ALL_NODES.map((num) => [num, existsSync(logOf(num)) ? statSync(logOf(num)).size : 0]));

/** The node's whole log lines since the mark. A log shorter than its mark was rotated: then all of it is newer. */
function linesSince(num: number, marks: Map<number, number>): string[] {
  if (!existsSync(logOf(num))) return [];
  const file = openSync(logOf(num), 'r');
  try {
    const { size } = statSync(logOf(num));
    const mark = marks.get(num) ?? 0;
    const from = size >= mark ? mark : 0;
    const bytes = Buffer.alloc(size - from);
    const read = readSync(file, bytes, 0, bytes.length, from);
    // The last piece is empty, or a line that is still being written.
    return bytes.subarray(0, read).toString('utf8').split('\n').slice(0, -1);
  } finally {
    closeSync(file);
  }
}

/** How long after the share each of these Cores applied it, by its own log, looked at until all did or the limit is over. */
export async function arrivals(cores: readonly number[], author: Author, sent: Share, limitMs: number): Promise<Map<number, number>> {
  const seen = new Map<number, number>();
  for (;;) {
    for (const core of cores) {
      const delay = seen.has(core) ? null : arrivalDelay(linesSince(core, sent.marks), author.peerId, sent, limitMs);
      if (delay !== null) seen.set(core, delay);
    }
    if (seen.size === cores.length || Date.now() - sent.at >= limitMs) return seen;
    await sleep(200);
  }
}
export const describeArrivals = (seen: Map<number, number>): string =>
  [...seen].map(([core, ms]) => `node${core} after ${(ms / 1_000).toFixed(1)} s`).join(', ') || 'no Core';

/** Who the share went to and what they answered: the author's own line, written once every send has ended. */
export interface FanOut { line: string; attempted: number; rejected: number; unanswered: number; cores: number }

/** Only one share into a graph is on its way at a time in this test, so the first line after it is its own. */
export async function fanOutOf(author: Author, sent: Share, limitMs = 25_000): Promise<FanOut> {
  const line = await waitFor(`node${author.num} says who got ${sent.asset.name}`, limitMs, 100, async () =>
    linesSince(author.num, sent.marks).find((text) => text.includes(`SWM substrate fan-out cgId=${sent.asset.contextGraphId} `)) ?? null,
  ).catch((err: Error) => { throw notRun(err.message); });
  const counts = new Map([...line.slice(line.indexOf(' source=')).matchAll(/ (\w+)=(\d+)/g)].map(([, key, count]) => [key, Number(count)]));
  const count = (key: string): number => counts.get(key) ?? 0;
  return {
    line, attempted: count('attempted'), rejected: count('rejected'),
    unanswered: count('queued') + count('inFlight') + count('failed'), cores: count('cores'),
  };
}

/** The author's shares that it still watches for an acknowledgement, and how many were acknowledged so far. */
export async function openRepeats(author: Author): Promise<{ watched: number; acknowledged: number }> {
  const { status, json } = await getJson(author, '/api/slo');
  const quorum = json?.swm?.shareAckQuorum;
  if (status !== 200 || quorum === undefined) throw notRun(`node${author.num} does not say what it still sends: ${says({ status, json })}`);
  return { watched: quorum.pending, acknowledged: quorum.completed };
}

// ───────────────────────────── the stop ─────────────────────────────

const stateOf = (pid: number): string => {
  try { return execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8' }).trim(); } catch { return 'gone'; }
};

/**
 * Stops the node's worker for as long as `run` takes and lets it go on, whatever
 * happens. The worker is the node's only process that answers the network; its
 * store and the supervisor go on (the supervisor would end a worker that is
 * silent for about two and a half minutes). A helper of its own lets the worker
 * go on after a minute, in case this test is ended meanwhile.
 */
export async function whileStopped<T>(node: DevnetNode, run: () => Promise<T>): Promise<T> {
  const pid = lifecycle.readNodePidEntries(PATHS, node.num).find((entry) => entry.file === 'daemon.pid')?.pid;
  const worker = lifecycle.verifiedNodeProcesses(PATHS, node.num).find((owned) => owned.pid === pid);
  if (worker === undefined || !worker.command.trim().endsWith('worker')) throw notRun(`node${node.num} has no running worker in its daemon.pid`);
  const guard = spawn('sh', ['-c', `sleep 60; kill -CONT ${worker.pid}`], { detached: true, stdio: 'ignore' });
  guard.unref();
  const began = Date.now();
  try {
    process.kill(worker.pid, 'SIGSTOP');
    await waitFor(`node${node.num} stands still`, 5_000, 50, async () => (stateOf(worker.pid).startsWith('T') ? true : null));
    return await run();
  } finally {
    process.kill(worker.pid, 'SIGCONT');
    say(`node${node.num} was stopped for ${((Date.now() - began) / 1_000).toFixed(1)} s`);
    try { if (guard.pid !== undefined) process.kill(-guard.pid, 'SIGKILL'); } catch { /* it has ended */ }
  }
}
