// SPDX-License-Identifier: Apache-2.0
/**
 * What a reader gets from a node, on every kind of store. Node 1 makes one
 * public graph; all seven nodes read it. The right rows come from the suite's
 * own data (questions.ts), never from another node.
 *
 * The steps build on each other and run in this order. The last one sets the
 * lifetime of shared memory to a minute on every node for a moment, which
 * removes EVERY older share on this devnet: give the suite its own devnet.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { detectDevnet, sleep, subscribeToGraph, type DevnetNode } from '../_bootstrap/harness.js';
import {
  addEmbeddedNode, ask, brief, canRetry, killWorker, request, restart, storesOfDevnet, until, watchThrough,
  type Answer, type Ask, type StoreKind, type TemporaryNode,
} from './nodes.js';
import {
  EVERY_TITLE, PUBLISHED_VIEW, QUESTIONS, ROUTES, SHARED_VIEW, makeData, rightRows, statementsOf,
  type Question, type Route, type Task,
} from './questions.js';

const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
/** From the first answer after a restart to the right rows for good. */
const RIGHT_ROWS_WITHIN = 5 * MINUTE;

const run = Date.now().toString(36);
const data = makeData(run);
const { present, missing } = storesOfDevnet();
const REQUIRE_ALL = process.env.DKG_REQUIRE_ALL_STORES === '1';
const notRun = missing.length === 0 ? '' : `NOT RUN on ${missing.join(' and ')}: no node of this devnet has such a store`;

let nodes: DevnetNode[] = [];
let writer: DevnetNode;
let temporary: TemporaryNode | undefined;
let graph = '';
let lastSharedAt = 0;
/** The step before left the nodes with the data; without it the next one would only repeat its failure. */
let ready = false;
const lifetimes = new Map<DevnetNode, number>();

const nodesOf = (store: StoreKind): DevnetNode[] => (store.nums.length ? nodes.filter((node) => store.nums.includes(node.num)) : [temporary!.node]);
/** The node of a kind that gets restarted: not the writer, which knows its own graph without loading it from others. */
const readerOf = (store: StoreKind): DevnetNode => nodesOf(store).find((node) => node.num !== writer.num)!;
const asking = (question: Question, route: Route, held: { published: Task[]; shared: Task[] }): Ask => ({
  name: `${question.name}, ${route.name}`, contextGraphId: graph, sparql: question.sparql, options: route.options,
  right: rightRows(question, route, held), ordered: question.ordered,
});

/** Waits until every node answers with exactly these titles on this route. */
async function everyNodeShows(route: Route, held: { published: Task[]; shared: Task[] }, limitMs = 4 * MINUTE): Promise<void> {
  const waiting = await Promise.allSettled(nodes.map((node) => until(
    `node${node.num} shows the right tasks on ${route.name}`, limitMs, async () => (await ask(node, asking(EVERY_TITLE, route, held))).problem,
  )));
  expect(waiting.flatMap((w) => (w.status === 'rejected' ? [String(w.reason.message)] : []))).toEqual([]);
}

// ── Writing, all on node 1 ──

function done(answer: Answer, what: string): any {
  if (answer.status < 200 || answer.status >= 300) throw new Error(`${what}: ${brief(answer)}`);
  return answer.json;
}

/** Sends a request again while the node says "try again" (or that the share still has to be finished, 207). */
async function steadily(what: string, send: () => Promise<Answer>, again = send): Promise<any> {
  let answer = await send();
  await until(what, 2 * MINUTE, async () => {
    if (answer.status !== 207 && !canRetry(answer)) return null;
    const last = brief(answer);
    answer = await again();
    return last;
  });
  return done(answer, what);
}

const assetName = (task: Task): string => task.id.split(':').at(-1)!;
const onAsset = (task: Task, verb: string, body: object = {}): Promise<Answer> =>
  request(writer, 'POST', `/api/knowledge-assets/${assetName(task)}/${verb}`, { contextGraphId: graph, ...body }, 3 * MINUTE);

async function share(task: Task): Promise<void> {
  await steadily(`share ${task.title}`, () => request(writer, 'POST', '/api/knowledge-assets', {
    contextGraphId: graph, name: assetName(task), quads: statementsOf(task), alsoShareSwm: true,
  }, 90_000), () => onAsset(task, 'swm/share'));
  lastSharedAt = Date.now();
}
async function publish(task: Task): Promise<void> {
  await share(task);
  await steadily(`publish ${task.title}`, () => onAsset(task, 'vm/publish'));
}
/** A new version of a published asset: its draft is opened from the published copy, emptied, and written anew. */
async function update(task: Task): Promise<void> {
  await steadily(`open ${task.title}`, () => onAsset(task, 'wm/pull-from', { layer: 'vm', onConflict: 'replace' }));
  await steadily(`empty ${task.title}`, () => onAsset(task, 'wm/discard'));
  await publish(task);
}

// ── The lifetime of shared memory ──

const LIFETIME = '/api/settings/shared-memory-ttl';
const setLifetime = async (node: DevnetNode, ms: number): Promise<void> => {
  done(await request(node, 'PUT', LIFETIME, { ttlDays: ms / DAY }), `node${node.num}: set the lifetime of shares`);
};
/** A node cleans up at once when its clean-up is switched on; otherwise only every 15 minutes. */
async function cleanUpWithLifetime(node: DevnetNode, ms: number): Promise<void> {
  await setLifetime(node, 0);
  await setLifetime(node, ms);
}
async function restoreLifetimes(): Promise<void> {
  const results = await Promise.allSettled([...lifetimes].map(async ([node, ms]) => {
    await setLifetime(node, ms);
    const now = done(await request(node, 'GET', LIFETIME), 'read the lifetime').ttlMs;
    if (now !== ms) throw new Error(`node${node.num} keeps shares for ${now} ms, not for ${ms} ms as before`);
    lifetimes.delete(node);
  }));
  expect(results.flatMap((r) => (r.status === 'rejected' ? [String(r.reason.message)] : [])), 'the lifetime of shares is as before').toEqual([]);
}

beforeAll(async () => {
  const state = await detectDevnet(6);
  if (!state) throw new Error('No devnet found. Run: pnpm run build && ./scripts/devnet.sh start 6');
  temporary = await addEmbeddedNode();
  nodes = [...Object.values(state.nodes), temporary.node];
  writer = state.nodes[1]!;
  for (const store of present) console.log(`[answers-on-every-store] ${store.name}: ${nodesOf(store).map((node) => `node${node.num}`).join(', ')}`);
}, 5 * MINUTE);

afterAll(async () => {
  try {
    await restoreLifetimes();
  } finally {
    const left = temporary?.remove();
    if (notRun) console.warn(`[answers-on-every-store] ${notRun}`);
    expect(left ?? null, 'the temporary node is removed').toBeNull();
  }
}, 3 * MINUTE);

describe('answers on every kind of store', () => {
  it(notRun || 'every kind of store takes part', () => {
    expect(REQUIRE_ALL ? missing : [], `DKG_REQUIRE_ALL_STORES=1, but ${notRun}`).toEqual([]);
    expect(present.filter((store) => readerOf(store) === undefined), 'every kind has a node that only reads').toEqual([]);
  });

  it('published, updated and shared assets arrive on every node, and the first version goes', async () => {
    const made = await steadily('make the graph', () => request(writer, 'POST', '/api/context-graph/create', {
      id: `answers-${run}`, name: `answers-${run}`, accessPolicy: 0, publishPolicy: 1, register: true,
    }, 3 * MINUTE));
    graph = made.created ?? made.contextGraphId ?? made.id;
    expect(made.registered, JSON.stringify(made)).not.toBe(false);
    for (const node of nodes) {
      if (node === writer) continue;
      await until(`node${node.num} subscribes`, MINUTE, async () => {
        const answer = await subscribeToGraph(node, graph);
        return answer.status < 300 ? null : brief(answer);
      });
    }

    const [updated, others] = [data.published.at(-1)!, data.published.slice(0, -1)];
    for (const task of [...others, data.beforeUpdate]) await publish(task);
    for (const task of data.shared) await share(task);
    await everyNodeShows(PUBLISHED_VIEW, { published: [...others, data.beforeUpdate], shared: [] });

    await update(updated);
    await everyNodeShows(PUBLISHED_VIEW, data);
    // A published asset leaves shared memory, so only the shared tasks are there.
    await everyNodeShows(SHARED_VIEW, data);
    ready = true;
  }, 12 * MINUTE);

  it.each(present.map((store) => [store.name, store] as const))('%s: every question has the right rows on every route', async (_name, store) => {
    expect(ready, 'the data arrived in the step before').toBe(true);
    const wrong: string[] = [];
    await Promise.all(nodesOf(store).map(async (node) => {
      for (const route of ROUTES) {
        for (const question of QUESTIONS) {
          const wanted = asking(question, route, data);
          let { answer, problem } = await ask(node, wanted);
          for (let again = 0; again < 5 && canRetry(answer); again++) {
            await sleep(3_000);
            ({ answer, problem } = await ask(node, wanted));
          }
          if (problem !== null) wrong.push(`node${node.num}, ${wanted.name}: ${problem}`);
        }
      }
    }));
    expect(wrong).toEqual([]);
  });

  /** From the first answer on: the right rows, or a 503 that says "try again". */
  async function staysRight(node: DevnetNode, takeDown: (node: DevnetNode) => Promise<void>): Promise<void> {
    expect(ready, 'the data arrived in an earlier step').toBe(true);
    const watched = await watchThrough(node, ROUTES.map((route) => asking(EVERY_TITLE, route, data)), takeDown, RIGHT_ROWS_WITHIN + MINUTE);
    const story = `node${node.num}:\n${watched.seen.join('\n')}`;
    console.log(`[answers-on-every-store] ${story}`);
    expect(watched.wrong, story).toEqual([]);
    expect(watched.rightAfterMs, `the right rows never came for good. ${story}`).not.toBeNull();
    expect(watched.rightAfterMs!, story).toBeLessThan(RIGHT_ROWS_WITHIN);
  }

  // Two at a time (maxConcurrency), to save minutes. Node 1, which every node reaches the others through, stays up.
  describe.concurrent('after a clean restart', () => {
    it.each(present.map((store) => [store.name, store] as const))('%s: the right rows or "try again", never an empty answer', (_name, store) =>
      staysRight(readerOf(store), restart));
  });

  for (const store of present.filter(({ name }) => name === 'Blazegraph')) {
    it('Blazegraph, after kill -9 of the worker: the right rows or "try again", never an empty answer', () => staysRight(readerOf(store), killWorker));
  }

  it('shares expire on every node, published assets stay, and a new share arrives', async () => {
    expect(ready, 'the data arrived in an earlier step').toBe(true);
    await everyNodeShows(SHARED_VIEW, data);
    for (const node of nodes) {
      const { ttlMs } = done(await request(node, 'GET', LIFETIME), `node${node.num}: read the lifetime of shares`);
      expect(ttlMs, `node${node.num}: the lifetime of shares`).toBeTypeOf('number');
      // Less than a day is what a killed run of this suite left behind: back to the default then.
      lifetimes.set(node, ttlMs > 0 && ttlMs < DAY ? 30 * DAY : ttlMs);
    }
    try {
      while (Date.now() < lastSharedAt + MINUTE + 5_000) await sleep(1_000);
      const expired = { published: data.published, shared: [] };
      // All nodes at once. One that is done first can still get a share back from one that is not, and would
      // keep it until its next clean-up 15 minutes later: that clean-up is what each further round stands for.
      await until('no node shows an expired share', 2 * MINUTE, async () => {
        const holding: DevnetNode[] = [];
        const seen = await Promise.all(nodes.map(async (node) => {
          const { problem } = await ask(node, asking(EVERY_TITLE, SHARED_VIEW, expired));
          if (problem !== null) holding.push(node);
          return problem === null ? [] : [`node${node.num}: ${problem}`];
        }));
        if (holding.length === 0) return null;
        await Promise.all(holding.map((node) => cleanUpWithLifetime(node, MINUTE)));
        await sleep(10_000);
        return seen.flat().join('\n');
      });

      // The empty answer above means something only when the same question finds a share that is not old.
      await share(data.sharedLater);
      const after = { published: data.published, shared: [data.sharedLater] };
      await everyNodeShows(SHARED_VIEW, after, 2 * MINUTE);
      for (const route of ROUTES) await everyNodeShows(route, after, 30_000);
    } finally {
      await restoreLifetimes();
    }
  });
});
