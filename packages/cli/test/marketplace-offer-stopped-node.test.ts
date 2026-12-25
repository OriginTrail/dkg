// SPDX-License-Identifier: Apache-2.0

/**
 * Renewing an offer after the node stopped in the middle of the last publish or renewal: the next renewal goes
 * through, on the same asset. Real agent, publisher and store; the chain answers without a node.
 */
import { describe, expect, it, vi } from 'vitest';
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));
import { UnsupportedTripleStoreCapabilityError, type Quad } from '@origintrail-official/dkg-storage';
import { GRAPH, META, NAME, lifecycle, offer, startSeller } from './_helpers/offer-seller.js';

type Seller = Awaited<ReturnType<typeof startSeller>>;
const DKG = 'http://dkg.io/ontology/';
const SWM_SHARE_COMPLETE = `${DKG}swmShareComplete`;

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

  it('is marked as published once, with its pointer and without the mark of a share', async () => {
    const seller = await startSeller();
    await publishWithoutLastStep(seller, 1);
    expect(await seller.agent.finishConfirmedPublish(GRAPH, NAME)).toBe(true);
    const history = await seller.agent.assertion.history(GRAPH, NAME);
    expect(history.state).toBe('published');
    expect(history.vmCurrentAssertion).toMatch(/^[0-9a-f]{64}$/);
    expect(history.vmCurrentAssertion).toBe(history.swmCurrentAssertion);
    expect((await seller.rows()).some(row => row.predicate === SWM_SHARE_COMPLETE)).toBe(false);
    const finished = await seller.everything();
    expect(await seller.agent.finishConfirmedPublish(GRAPH, NAME)).toBe(false);
    expect(await seller.everything()).toEqual(finished);
    await seller.store.close();
  });

  it.each([
    ['content is left in shared memory', async ({ store, vmGraph }: Seller) => {
      await store.insert([{ graph: (await vmGraph()).replace('_verifiable_memory', '_shared_memory'), subject: 'urn:test:left', predicate: 'urn:test:p', object: '"1"' }]);
    }],
    ['the confirmed record has another root', async (seller: Seller) => replace(seller, await ual(seller), `${DKG}merkleRoot`, `"0x${'ee'.repeat(32)}"`)],
    ['the confirmed record has another version', async (seller: Seller) => replace(seller, await ual(seller), `${DKG}assertionVersion`, '"3"^^<http://www.w3.org/2001/XMLSchema#integer>')],
    ['the record is not confirmed', async (seller: Seller) => replace(seller, await ual(seller), `${DKG}status`, '"tentative"')],
    ['the reservation names another asset', async (seller: Seller) => replace(seller, lifecycle, `${DKG}reservedUal`, `"${(await ual(seller)).replace(/\d+$/, '999')}"`)],
  ] as const)('is left as it is when %s', async (_what, change) => {
    const seller = await startSeller();
    await seller.publish(offer(1));
    await publishWithoutLastStep(seller, 2);
    await change(seller);
    const before = await seller.everything();
    expect(await seller.agent.finishConfirmedPublish(GRAPH, NAME)).toBe(false);
    expect(await seller.everything()).toEqual(before);
    await seller.store.close();
  });
});

const ual = async (seller: Seller): Promise<string> => (await seller.agent.assertion.history(GRAPH, NAME)).reservedUal;
async function replace({ store }: Seller, subject: string, predicate: string, object: string): Promise<void> {
  await store.deleteByPattern({ graph: META, subject, predicate });
  await store.insert([{ graph: META, subject, predicate, object }]);
}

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
    for (const stop of stops) {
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
