// SPDX-License-Identifier: Apache-2.0

/**
 * Renewing an offer after the node stopped in the middle of the last publish or renewal: the next renewal goes
 * through, on the same asset. Real agent, publisher and store; the chain answers without a node.
 */
import { describe, expect, it, vi } from 'vitest';
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));
import { UnsupportedTripleStoreCapabilityError, sparqlEngineOf, type Quad } from '@origintrail-official/dkg-storage';
import { GRAPH, NAME, lifecycle, offer, startSeller } from './_helpers/offer-seller.js';

type Seller = Awaited<ReturnType<typeof startSeller>>;

/** Publish a version whose last step, marking the asset as published, does not run. */
async function publishWithoutLastStep(seller: Seller, version: number): Promise<{ kaId: bigint }> {
  const { agent } = seller;
  const mark = agent.publishedNamedKaVmLifecycleWriter;
  agent.publishedNamedKaVmLifecycleWriter = async () => { throw new Error('stopped'); };
  try {
    return await seller.publish(offer(version));
  } finally {
    agent.publishedNamedKaVmLifecycleWriter = mark;
    expect((await agent.assertion.history(GRAPH, NAME)).state).toBe('promoted');
  }
}

describe('an offer whose publish was confirmed, but not marked', () => {
  it.each([['an update', [1], 2], ['a first publish', [], 1]] as const)('is renewed on the same asset after %s', async (_what, earlier, last) => {
    const seller = await startSeller();
    for (const version of earlier) await seller.publish(offer(version));
    const { kaId } = await publishWithoutLastStep(seller, last);

    for (const next of [last + 1, last + 2]) {
      expect(await seller.publish(offer(next))).toEqual({ kaId });
      expect(await seller.published()).toEqual(seller.terms(offer(next)));
    }
    expect(await seller.version()).toEqual([String(last + 2)]);
    // From the second version on, each one is an update.
    expect(seller.chain.updates).toBe(last + 1);
    await seller.store.close();
  });
});

const WRITES = ['insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount', 'deleteBySubjectPrefix', 'dropGraph', 'createGraph',
  'update', 'replaceGraph', 'replaceSubject', 'replaceGraphAndSubject', 'replaceSubjectAndInsert'];

/** Renew the offer while the node stops at its `stopAt`-th store write. Returns what each write up to there touched. */
async function renewAndStop(seller: Seller, version: number, stopAt = Infinity): Promise<{ writes: string[]; confirmed: number }> {
  const store = seller.store as unknown as Record<string, unknown>;
  const writes: string[] = [];
  let confirmed = Infinity;
  const restore: (() => void)[] = [];
  for (const name of WRITES) {
    const write = store[name];
    if (typeof write !== 'function') continue;
    restore.push(() => { store[name] = write; });
    store[name] = async (...args: unknown[]) => {
      writes.push(JSON.stringify([name, ...args.slice(0, 2)]));
      if (seller.chain.updates > 0) confirmed = Math.min(confirmed, writes.length);
      if (writes.length >= stopAt) throw new Error('stopped');
      return write.apply(store, args);
    };
  }
  await seller.publish(offer(version)).catch(() => undefined);
  for (const undo of restore) undo();
  return { writes, confirmed };
}

describe('an offer whose renewal stopped at a store write', () => {
  // The store that every case starts from: two versions, both complete.
  const twoVersions = async (): Promise<{ rows: Quad[]; kaId: bigint }> => {
    const seller = await startSeller();
    const { kaId } = await seller.publish(offer(1));
    await seller.publish(offer(2));
    const rows = await seller.rows();
    await seller.store.close();
    return { rows, kaId };
  };
  const restart = async (rows: Quad[], singleUpdates: boolean): Promise<Seller> => {
    const seller = await startSeller(rows);
    // The numbers of the restarted node go on after the ones it gave away.
    seller.agent.kaNumberAllocator.markReconciled();
    seller.agent.kaNumberAllocator.allocate(seller.agent.defaultAgentAddress);
    if (!singleUpdates) seller.store.replaceSubject = async () => { throw new UnsupportedTripleStoreCapabilityError('replaceSubject', 'test'); };
    return seller;
  };

  it.each([['with', true], ['without', false]] as const)('is renewed on the same asset, on a store %s single updates', async (_what, singleUpdates) => {
    const { rows, kaId } = await twoVersions();
    const whole = await restart(rows, singleUpdates);
    const { writes, confirmed } = await renewAndStop(whole, 3);
    await whole.store.close();
    // Every write to the asset's lifecycle record and every write after the confirmation, and a sample of the rest.
    // Without single updates only the lifecycle record: the update itself needs a store that has them.
    const stops = writes.map((_, index) => index + 1).filter(stop => writes[stop - 1]!.includes(lifecycle)
      || (singleUpdates && (stop >= confirmed || stop % 10 === 0)));
    expect(stops.length).toBeGreaterThan(20);

    const failed: string[] = [];
    // On a server each one takes seconds, so only every fourth.
    const onServer = sparqlEngineOf(whole.store) === 'blazegraph';
    for (const stop of onServer ? stops.filter((_, index) => index % 4 === 0) : stops) {
      const seller = await restart(rows, singleUpdates);
      await renewAndStop(seller, 3, stop);
      const next = await seller.publish(offer(4)).then(result => result.kaId === kaId ? 'same asset' : 'another asset', (error: Error) => error.message);
      if (next !== 'same asset') failed.push(`${stop}/${writes.length}: ${next} after ${writes[stop - 1]!.slice(0, 160)}`);
      else expect(await seller.published()).toEqual(seller.terms(offer(4)));
      await seller.store.close();
    }
    expect(failed).toEqual([]);
  }, 120_000);
});
