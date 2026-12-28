// SPDX-License-Identifier: Apache-2.0

/** A new draft on a name that has an asset: a publisher that stops at any store write never loses the asset's number. */
import { describe, expect, it } from 'vitest';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { OxigraphStore, UnsupportedTripleStoreCapabilityError, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { resetAssertionLifecycle } from '../src/assertion-lifecycle-reset.js';
import { DKGPublisher } from '../src/index.js';
import { AGENT, CG, DKG, NAME, q } from './_helpers/assertion-pull.js';
import { META, allRows, publishedAsset } from './_helpers/published-asset.js';

const PROV = 'http://www.w3.org/ns/prov#';
const SUBJECT = 'urn:test:asset';
const GRAPH = 'urn:test:meta';
const row = (field: string, object: string, subject = SUBJECT) => q(subject, `${DKG}${field}`, object, GRAPH);

const KEPT = [row('kaId', '"7"'), row('reservedUal', '"did:dkg:test/7"'), row('assertionVersion', '"3"'), row('vmCurrentAssertion', `"${'ab'.repeat(32)}"`)];
const OLD = [
  row('state', '"published"'), row('memoryLayer', '"VM"'), row('publishedUal', '"did:dkg:test/7"'),
  q(SUBJECT, `${PROV}wasGeneratedBy`, `${SUBJECT}/published`, GRAPH), q(`${SUBJECT}/published`, `${DKG}when`, '"earlier"', GRAPH),
  q(`${SUBJECT}/created`, `${PROV}generated`, SUBJECT, GRAPH),
];
const OTHERS = [
  // Not linked to the asset, or not under its name, or another asset with a similar name.
  row('note', '"unlinked"', `${SUBJECT}/unknown`), q('urn:test:other', `${PROV}used`, SUBJECT, GRAPH), row('kaId', '"8"', `${SUBJECT}-2`),
];
const CREATED = [
  row('state', '"created"'), row('memoryLayer', '"WM"'), q(SUBJECT, `${PROV}wasGeneratedBy`, `${SUBJECT}/new`, GRAPH),
  row('when', '"now"', `${SUBJECT}/new`), row('memoryLayer', '"WM"', 'urn:test:draft'),
];
const sorted = (quads: readonly Quad[]) => [...quads].map(quad => JSON.stringify([quad.graph, quad.subject, quad.predicate, quad.object])).sort();

function withoutSingleUpdates(store: TripleStore): void {
  store.replaceSubject = async () => { throw new UnsupportedTripleStoreCapabilityError('replaceSubject', 'test'); };
}

/** The store fails from its `stopAt`-th write on. Returns how many writes there were. */
function stopStoreAt(store: TripleStore, stopAt: number): { writes: () => number; restart: () => void } {
  const target = store as unknown as Record<string, unknown>;
  const undo: (() => void)[] = [];
  let writes = 0;
  for (const name of ['insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount', 'createGraph', 'dropGraph', 'update', 'replaceGraph', 'replaceSubject']) {
    const write = target[name];
    if (typeof write !== 'function') continue;
    target[name] = async (...args: unknown[]) => {
      if (++writes >= stopAt) throw new Error('stopped');
      return write.apply(store, args);
    };
    undo.push(() => { target[name] = write; });
  }
  return { writes: () => writes, restart: () => { for (const back of undo) back(); } };
}

describe.each([['with', true], ['without', false]] as const)('starting a lifecycle record anew, on a store %s single updates', (_what, singleUpdates) => {
  async function start() {
    const store = new OxigraphStore();
    if (!singleUpdates) withoutSingleUpdates(store);
    await store.insert([...KEPT, ...OLD, ...OTHERS]);
    const reset = async () => resetAssertionLifecycle(store, {
      graph: GRAPH, subject: SUBJECT, kept: KEPT, created: CREATED,
      previous: (await allRows(store)).filter(({ subject }) => subject === SUBJECT).map(({ predicate, object }) => ({ p: predicate, o: object })),
    });
    return { store, reset };
  }

  it('leaves what is kept and what is new, and nothing of the last draft or publish', async () => {
    const { store, reset } = await start();
    await reset();
    expect(sorted(await allRows(store))).toEqual(sorted([...KEPT, ...CREATED, ...OTHERS]));
  });

  it('has what is kept in the store after a stop at any write, and the next reset completes it', async () => {
    const whole = await start();
    const count = stopStoreAt(whole.store, Infinity);
    await whole.reset();
    expect(count.writes()).toBeGreaterThan(singleUpdates ? 3 : 5);

    for (let stopAt = 1; stopAt <= count.writes(); stopAt++) {
      const { store, reset } = await start();
      const stop = stopStoreAt(store, stopAt);
      await expect(reset()).rejects.toThrow('stopped');
      stop.restart();

      const left = sorted(await allRows(store));
      expect(left).toEqual(expect.arrayContaining(sorted([...KEPT, ...OTHERS])));
      const has = (quad: Quad) => left.includes(sorted([quad])[0]!);
      const [state, layer, ual] = OLD as [Quad, Quad, Quad];
      // A record that was only partly reset has no state, so it can't pass for a published asset; its layer goes last.
      if (!has(ual)) expect(has(state)).toBe(false);
      if (has(ual)) expect(has(layer)).toBe(true);

      await reset();
      expect(sorted(await allRows(store))).toEqual(sorted([...KEPT, ...CREATED, ...OTHERS]));
    }
  });

  it('gives a new draft of a published asset the same number after a stop at any write', async () => {
    const drafted = async () => {
      const asset = await publishedAsset();
      await asset.publisher.assertionReopenEmpty(CG, NAME, AGENT);
      if (!singleUpdates) withoutSingleUpdates(asset.store);
      const kept = async () => (await allRows(asset.store)).filter(({ graph, subject, predicate }) => graph === META && subject === asset.lifecycle
        && ['kaId', 'reservedUal', 'assertionVersion', 'vmCurrentAssertion'].includes(predicate.slice(DKG.length)));
      return { ...asset, kept };
    };
    const whole = await drafted();
    const count = stopStoreAt(whole.store, Infinity);
    const graph = await whole.publisher.assertionCreate(CG, NAME, AGENT);
    expect(count.writes()).toBeGreaterThanOrEqual(3);

    for (let stopAt = 1; stopAt <= count.writes(); stopAt++) {
      const { publisher, store, kept } = await drafted();
      const before = await kept();
      expect(before).toHaveLength(4);
      const stop = stopStoreAt(store, stopAt);
      await expect(publisher.assertionCreate(CG, NAME, AGENT)).rejects.toThrow('stopped');
      stop.restart();
      expect(await kept()).toEqual(before);

      const restarted = new DKGPublisher({ store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair() });
      expect(await restarted.assertionCreate(CG, NAME, AGENT)).toBe(graph);
      expect(await kept()).toEqual(before);
    }
  });
});
