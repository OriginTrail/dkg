// SPDX-License-Identifier: Apache-2.0
/**
 * Shares expire on every node, on every kind of store, and published assets
 * stay. The nodes, the data and the questions are the ones of
 * answers-on-every-store.
 *
 * The suite sets the lifetime of shared memory to a minute on every node for a
 * moment, which removes EVERY older share on this devnet: give it a devnet of
 * its own.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sleep, type DevnetNode } from '../_bootstrap/harness.js';
import { ask, request, until } from '../answers-on-every-store/nodes.js';
import { EVERY_TITLE, PUBLISHED_VIEW, ROUTES, SHARED_VIEW } from '../answers-on-every-store/questions.js';
import { MINUTE, Scene, done } from '../answers-on-every-store/scene.js';

const DAY = 24 * 60 * MINUTE;

const scene = new Scene('answers-expired-shares');
const { data } = scene;
/** The step before left the nodes with the data; without it the next one would only repeat its failure. */
let ready = false;

const lifetimes = new Map<DevnetNode, number>();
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

beforeAll(() => scene.open(), 5 * MINUTE);
afterAll(async () => {
  try {
    await restoreLifetimes();
  } finally {
    scene.close();
  }
}, 3 * MINUTE);

describe('shares that expire', () => {
  it(scene.notRun || 'every kind of store takes part', () => {
    scene.expectEveryStore();
  });

  it('published and shared assets arrive on every node', async () => {
    await scene.makeGraph();
    for (const task of data.published) await scene.publish(task);
    for (const task of data.shared) await scene.share(task);
    await scene.everyNodeShows(PUBLISHED_VIEW, data);
    await scene.everyNodeShows(SHARED_VIEW, data);
    ready = true;
  }, 12 * MINUTE);

  it('shares expire on every node, published assets stay, and a new share arrives', async () => {
    expect(ready, 'the data arrived in the step before').toBe(true);
    await scene.everyNodeShows(SHARED_VIEW, data);
    for (const node of scene.nodes) {
      const { ttlMs } = done(await request(node, 'GET', LIFETIME), `node${node.num}: read the lifetime of shares`);
      expect(ttlMs, `node${node.num}: the lifetime of shares`).toBeTypeOf('number');
      // Less than a day is what a killed run of this suite left behind: back to the default then.
      lifetimes.set(node, ttlMs > 0 && ttlMs < DAY ? 30 * DAY : ttlMs);
    }
    try {
      while (Date.now() < scene.lastSharedAt + MINUTE + 5_000) await sleep(1_000);
      const expired = { published: data.published, shared: [] };
      // All nodes at once. One that is done first can still get a share back from one that is not, and would
      // keep it until its next clean-up 15 minutes later: that clean-up is what each further round stands for.
      await until('no node shows an expired share', 2 * MINUTE, async () => {
        const holding: DevnetNode[] = [];
        const seen = await Promise.all(scene.nodes.map(async (node) => {
          const { problem } = await ask(node, scene.asking(EVERY_TITLE, SHARED_VIEW, expired));
          if (problem !== null) holding.push(node);
          return problem === null ? [] : [`node${node.num}: ${problem}`];
        }));
        if (holding.length === 0) return null;
        await Promise.all(holding.map((node) => cleanUpWithLifetime(node, MINUTE)));
        await sleep(10_000);
        return seen.flat().join('\n');
      });

      // The empty answer above means something only when the same question finds a share that is not old.
      await scene.share(data.sharedLater);
      const after = { published: data.published, shared: [data.sharedLater] };
      await scene.everyNodeShows(SHARED_VIEW, after, 2 * MINUTE);
      for (const route of ROUTES) await scene.everyNodeShows(route, after, 30_000);
    } finally {
      await restoreLifetimes();
    }
  });
});
