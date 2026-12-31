// SPDX-License-Identifier: Apache-2.0
/**
 * What a reader gets from a node, on every kind of store. Node 1 makes one
 * public graph; all seven nodes read it. The right rows come from the suite's
 * own data (questions.ts), never from another node.
 *
 * The steps build on each other and run in this order. What happens to shares
 * that expire has a suite of its own, answers-expired-shares.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sleep, type DevnetNode } from '../_bootstrap/harness.js';
import { ask, canRetry, killWorker, restart, watchThrough } from './nodes.js';
import { EVERY_TITLE, PUBLISHED_VIEW, QUESTIONS, ROUTES, SHARED_VIEW } from './questions.js';
import { MINUTE, Scene } from './scene.js';

/** From the first answer after a restart to the right rows for good. */
const RIGHT_ROWS_WITHIN = 5 * MINUTE;

const scene = new Scene('answers-on-every-store');
const { data } = scene;
/** The step before left the nodes with the data; without it the next one would only repeat its failure. */
let ready = false;

beforeAll(() => scene.open(), 5 * MINUTE);
afterAll(() => scene.close(), 3 * MINUTE);

describe('answers on every kind of store', () => {
  it('every kind of store takes part', (ctx) => scene.expectEveryStore(ctx));

  it('published, updated and shared assets arrive on every node, and the first version goes', async () => {
    await scene.makeGraph();
    const [updated, others] = [data.published.at(-1)!, data.published.slice(0, -1)];
    for (const task of [...others, data.beforeUpdate]) await scene.publish(task);
    for (const task of data.shared) await scene.share(task);
    await scene.everyNodeShows(PUBLISHED_VIEW, { published: [...others, data.beforeUpdate], shared: [] });

    await scene.update(updated);
    await scene.everyNodeShows(PUBLISHED_VIEW, data);
    // A published asset leaves shared memory, so only the shared tasks are there.
    await scene.everyNodeShows(SHARED_VIEW, data);
    ready = true;
  }, 12 * MINUTE);

  it.each(scene.present.map((store) => [store.name, store] as const))('%s: every question has the right rows on every route', async (_name, store) => {
    expect(ready, 'the data arrived in the step before').toBe(true);
    const wrong: string[] = [];
    await Promise.all(scene.nodesOf(store).map(async (node) => {
      for (const route of ROUTES) {
        for (const question of QUESTIONS) {
          const wanted = scene.asking(question, route, data);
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

  it.each(scene.present.map((store) => [store.name, store] as const))('%s: a Markdown file is imported and shared with all its sections', async (_name, store) => {
    await Promise.all(scene.nodesOf(store).map((node) => scene.readsMarkdown(node)));
  }, 5 * MINUTE);

  /** From the first answer on: the right rows, or a 503 that says "try again". */
  async function staysRight(node: DevnetNode, takeDown: (node: DevnetNode) => Promise<void>): Promise<void> {
    expect(ready, 'the data arrived in an earlier step').toBe(true);
    const watched = await watchThrough(node, ROUTES.map((route) => scene.asking(EVERY_TITLE, route, data)), takeDown, RIGHT_ROWS_WITHIN + MINUTE);
    const story = `node${node.num}:\n${watched.seen.join('\n')}`;
    console.log(`[answers-on-every-store] ${story}`);
    expect(watched.wrong, story).toEqual([]);
    expect(watched.rightAfterMs, `the right rows never came for good. ${story}`).not.toBeNull();
    expect(watched.rightAfterMs!, story).toBeLessThan(RIGHT_ROWS_WITHIN);
  }

  // Two at a time (maxConcurrency), to save minutes. Node 1, which every node reaches the others through, stays up.
  describe.concurrent('after a clean restart', () => {
    it.each(scene.present.map((store) => [store.name, store] as const))('%s: the right rows or "try again", never an empty answer', (_name, store) =>
      staysRight(scene.readerOf(store), restart));
  });

  for (const store of scene.present.filter(({ name }) => name === 'Blazegraph')) {
    it('Blazegraph, after kill -9 of the worker: the right rows or "try again", never an empty answer', () => staysRight(scene.readerOf(store), killWorker));
  }
});
