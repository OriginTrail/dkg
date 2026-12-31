// SPDX-License-Identifier: Apache-2.0
/**
 * The nodes of the suite: which store each one has, one request to a node, the
 * temporary node on the embedded store, and a watch over a node's answers
 * while it goes down and comes back.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DEVNET_DIR, REPO_ROOT, readNodeConfig, sleep, type DevnetNode } from '../_bootstrap/harness.js';
import * as lifecycle from '../_bootstrap/node-lifecycle.js';
import { selectBindings } from '../_bootstrap/select-response.js';
import { openDevnet } from '../../scripts/lib/member-sharing/devnet.mjs';
import { NODE_CANDIDATES, TemporaryEdges } from '../../scripts/lib/member-sharing/temporary-edges.mjs';
import { olderCatchUpLines } from './older-catch-up.js';
import { difference, plainValue, type Row } from './questions.js';

// ───────────────────────── stores ─────────────────────────

/** The backend a node uses when its config names none. */
const EMBEDDED = 'oxigraph-worker';
/** Every kind of store the suite wants, by the name a node's config gives it. */
export const STORES: Readonly<Record<string, string>> = {
  'oxigraph-server': 'managed Oxigraph server',
  blazegraph: 'Blazegraph',
  'sparql-http': 'external Oxigraph',
  [EMBEDDED]: 'embedded store',
};

function backendOf(num: number): string | null {
  try {
    return JSON.parse(readFileSync(join(DEVNET_DIR, `node${num}`, 'config.json'), 'utf8')).store?.backend ?? EMBEDDED;
  } catch {
    return null; // no such node
  }
}

export interface StoreKind {
  name: string;
  /** Nodes of the devnet with this store; none for the embedded one, which the suite adds. */
  nums: number[];
}

/**
 * The kinds of store in this devnet, as its six config files name them, and the
 * ones that are missing. The embedded store is always there: the suite adds a
 * node for it.
 */
export function storesOfDevnet(): { present: StoreKind[]; missing: string[] } {
  const nums = new Map<string, number[]>([[EMBEDDED, []]]);
  for (let num = 1; num <= 6; num++) {
    const backend = backendOf(num);
    if (backend !== null) nums.set(backend, [...(nums.get(backend) ?? []), num]);
  }
  return {
    present: [...nums].map(([backend, list]) => ({ name: STORES[backend] ?? backend, nums: list })),
    missing: Object.keys(STORES).filter((backend) => !nums.has(backend)).map((backend) => STORES[backend]!),
  };
}

// ───────────────────────── requests ─────────────────────────

/** `status` 0: no connection. `status` -1: connected, but no answer in time. */
export interface Answer { status: number; json: any }

/** One request, sent once: the caller sees every answer the node gives. A form goes out as it is, anything else as JSON. */
export async function request(
  node: DevnetNode, method: 'GET' | 'POST' | 'PUT', path: string, body?: unknown, timeoutMs = 60_000,
): Promise<Answer> {
  try {
    const res = await fetch(`http://127.0.0.1:${node.apiPort}${path}`, {
      method,
      // `fetch` itself writes the type of a form, with its boundary.
      headers: { Authorization: `Bearer ${node.authToken}`, ...(body instanceof FormData ? {} : { 'Content-Type': 'application/json' }) },
      signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { body: body instanceof FormData ? body : JSON.stringify(body) }),
    });
    const raw = await res.text();
    try { return { status: res.status, json: JSON.parse(raw) }; } catch { return { status: res.status, json: { raw: raw.slice(0, 300) } }; }
  } catch (error) {
    return { status: (error as Error).name === 'TimeoutError' ? -1 : 0, json: { error: String(error) } };
  }
}

export const brief = (answer: Answer): string => `HTTP ${answer.status} ${JSON.stringify(answer.json)?.slice(0, 300)}`;
export const canRetry = (answer: Answer): boolean => answer.status === 503 && answer.json?.retryable === true;

/** What one question to a node must give. */
export interface Ask {
  name: string;
  contextGraphId: string;
  sparql: string;
  options: Record<string, unknown>;
  right: readonly Row[];
  ordered?: boolean;
}

/** Asks once. `problem` is null when the rows are the right ones, else what came instead. */
export async function ask(node: DevnetNode, { contextGraphId, sparql, options, right, ordered }: Ask): Promise<{ answer: Answer; problem: string | null }> {
  const answer = await request(node, 'POST', '/api/query', { contextGraphId, sparql, ...options }, 30_000);
  if (answer.status !== 200) return { answer, problem: brief(answer) };
  try {
    const rows = selectBindings(answer.json, {
      strict: true, reject: (at, expected) => { throw new Error(`${at} is not ${expected}: ${brief(answer)}`); },
    });
    const plain = rows.map((row) => Object.fromEntries(Object.entries(row).map(([name, cell]) => [name, plainValue(cell)])));
    return { answer, problem: difference(plain, right, ordered) };
  } catch (error) {
    return { answer, problem: (error as Error).message };
  }
}

/** Waits until `look` finds nothing missing (null), and says what it saw last when the time is up. */
export async function until(what: string, limitMs: number, look: () => Promise<string | null>): Promise<void> {
  const end = Date.now() + limitMs;
  for (;;) {
    const missing = await look();
    if (missing === null) return;
    if (Date.now() > end) throw new Error(`not within ${limitMs / 1000} s: ${what}. Last seen: ${missing}`);
    await sleep(1_500);
  }
}

// ───────────────────────── the temporary node ─────────────────────────

/** One node on the default config, so on the embedded store; its folder carries this suite's mark. */
class EmbeddedNode extends TemporaryEdges {
  get markName(): string { return '.answers-on-every-store'; }
}

/** The switches of a node's own older catch-up, which copies shares from a peer together with the peer's record of them. */
const WITHOUT_OLDER_CATCH_UP = { DKG_SYNC_ON_CONNECT_ENABLED: '0', DKG_SYNC_RECONCILER_ENABLED: '0' };

export interface TemporaryNode {
  node: DevnetNode;
  stop: () => Promise<void>;
  /** Starts it again without its older catch-up; the function it gives says what that catch-up wrote to the log about a graph since then. */
  startWithoutOlderCatchUp: () => Promise<(contextGraphId: string) => string[]>;
  remove: () => string | null;
}

export async function addEmbeddedNode(): Promise<TemporaryNode> {
  const first = readNodeConfig(1);
  const ports = lifecycle.devnetPortEnv(DEVNET_DIR, lifecycle.rpcUrlFromNode1Config(DEVNET_DIR));
  const devnet = openDevnet({
    repoRoot: REPO_ROOT, dir: DEVNET_DIR, adminToken: first.authToken,
    apiPortBase: Number(ports.API_PORT_BASE), libp2pPortBase: Number(ports.LIBP2P_PORT_BASE),
  });
  const log = (text: string): void => console.log(`[answers-on-every-store] ${text}`);
  const edges = new EmbeddedNode(devnet, { stamp: `${Date.now()}-${process.pid}`, log: { say: log, note: log } });
  edges.reclaimLeftovers();
  const taken: string[] = [];
  const number = NODE_CANDIDATES.find((candidate: number) => {
    const why = edges.slotTaken(candidate);
    if (why) taken.push(`node${candidate}: ${why}`);
    return !why;
  });
  if (number === undefined) throw new Error(`no free node number for the embedded store (${taken.join('; ')})`);
  const record = { number, role: 'reader', label: `node${number}`, subject: `node${number}`, overrides: {}, env: ports };
  const remove = (): string | null => (edges.claims(record) ? edges.removeOwnNode(number) : null);
  try {
    await edges.start(record);
    if (backendOf(number) !== EMBEDDED) throw new Error(`node${number} is not on the embedded store but on ${backendOf(number)}`);
  } catch (error) {
    const left = remove();
    throw left ? new Error(`${(error as Error).message}; ${left}`) : error;
  }
  return {
    node: readNodeConfig(number),
    remove,
    stop: () => edges.stop(record),
    startWithoutOlderCatchUp: async () => {
      const from = devnet.logSize(number);
      await edges.restart({ ...record, env: { ...ports, ...WITHOUT_OLDER_CATCH_UP } });
      return (contextGraphId) => {
        const log = devnet.logSince(number, from);
        if (!log.trim()) throw new Error(`node${number} wrote nothing to its daemon.log since its start, so the log says nothing about its older catch-up`);
        return olderCatchUpLines(log, contextGraphId);
      };
    },
  };
}

// ───────────────────────── going down and coming back ─────────────────────────

const PATHS: lifecycle.DevnetPaths = { repoRoot: REPO_ROOT, devnetDir: DEVNET_DIR };

/** A clean restart with `devnet.sh restart-node`. */
export function restart(node: DevnetNode): Promise<void> {
  return lifecycle.restartNodeAndWait(PATHS, {
    num: node.num, apiPort: node.apiPort, rpcUrl: lifecycle.rpcUrlFromNode1Config(DEVNET_DIR),
    label: `node${node.num} reachable after its restart`, timeoutMs: 180_000, pollIntervalMs: 1_000, probe: { timeoutMs: 3_000 },
  });
}

/** kill -9 for the worker alone. Its supervisor stays, and has to start a new one. */
export async function killWorker(node: DevnetNode): Promise<void> {
  const workerPid = (): number | undefined => lifecycle.readNodePidEntries(PATHS, node.num).find((entry) => entry.file === 'daemon.pid')?.pid;
  const pid = workerPid();
  const [worker, supervisor] = [true, false].map((wanted) => lifecycle.verifiedNodeProcesses(PATHS, node.num).find((p) => (p.pid === pid) === wanted));
  if (!worker || !supervisor) throw new Error(`node${node.num}: worker ${worker?.pid ?? 'not found'}, supervisor ${supervisor?.pid ?? 'not found'}`);
  if (lifecycle.sigkillProcesses([worker]).length !== 1) throw new Error(`node${node.num}: worker ${worker.pid} was gone before the kill`);
  await until(`node${node.num} has a new worker that answers`, 180_000, async () => {
    if (!lifecycle.pidAlive(supervisor.pid)) return `supervisor ${supervisor.pid} has ended`;
    if (workerPid() === worker.pid) return `daemon.pid still names the killed worker ${worker.pid}`;
    return (await lifecycle.nodeReachable(node.apiPort, { timeoutMs: 3_000 })) ? null : 'the API does not answer';
  });
}

export interface Watched {
  /** Everything a reader should not have got: a 200 with other rows, or an error that doesn't say "try again". */
  wrong: string[];
  /** How long after the first answer every question had the right rows for good; null when that never came. */
  rightAfterMs: number | null;
  /** Every change of what the node said, with the seconds since the watch began. */
  seen: string[];
}

/**
 * Asks these questions all the time, from before `takeDown` until the right
 * rows have come for `steadyMs` on end. The node has to go away meanwhile:
 * without that there was no restart to watch. A 200 is judged at any time,
 * anything else from the node's first answer after it was away.
 */
export async function watchThrough(
  node: DevnetNode, asks: readonly Ask[], takeDown: (node: DevnetNode) => Promise<void>, limitMs: number, steadyMs = 15_000,
): Promise<Watched> {
  const began = Date.now();
  const watched: Watched = { wrong: [], rightAfterMs: null, seen: [] };
  const last = new Map<string, string>();
  const note = (about: string, says: string, isWrong: boolean): void => {
    const change = `${isWrong} ${says}`;
    if (last.get(about) === change) return;
    last.set(about, change);
    const line = `${((Date.now() - began) / 1000).toFixed(1)} s, ${about}: ${says}`;
    watched.seen.push(line);
    if (isWrong) watched.wrong.push(line);
  };

  let state: 'up' | 'away' | 'back' = 'up';
  let [missed, backAt, rightSince] = [0, 0, 0];
  let finished = false;
  let failure: unknown;
  const taking = takeDown(node).catch((error: unknown) => { failure = error ?? new Error('unknown'); }).finally(() => { finished = true; });

  while (Date.now() - began < limitMs && failure === undefined) {
    let allRight = true;
    for (const question of asks) {
      const { answer, problem } = await ask(node, question);
      if (answer.status === 0) {
        allRight = false;
        // One lost connection can be the end of an old one; two in a row mean that nobody listens.
        missed += 1;
        if (missed < 2) continue;
        if (state === 'up') state = 'away';
        note('the API', 'not there', state === 'back');
        break;
      }
      missed = 0;
      if (state === 'away') { state = 'back'; backAt = Date.now(); }
      if (state === 'back') note('the API', 'answers again', false);
      if (problem === null) { note(question.name, 'the right rows', false); continue; }
      allRight = false;
      const says = canRetry(answer) ? `503 ${answer.json.code}, try again` : problem;
      note(question.name, says, answer.status === 200 || (state === 'back' && !canRetry(answer)));
    }
    if (!allRight || state !== 'back') rightSince = 0;
    else rightSince ||= Date.now();
    if (finished && rightSince && Date.now() - rightSince >= steadyMs) {
      watched.rightAfterMs = rightSince - backAt;
      break;
    }
    await sleep(500);
  }
  await taking;
  if (failure !== undefined) throw new Error(`node${node.num}: ${failure instanceof Error ? failure.message : String(failure)}\n${watched.seen.join('\n')}`);
  if (state === 'up') watched.wrong.push(`node${node.num} never went away: nothing was watched`);
  return watched;
}
