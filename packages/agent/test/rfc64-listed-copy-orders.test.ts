// SPDX-License-Identifier: Apache-2.0
/**
 * Listed shares beside what else happens to a graph and its assets: the
 * registration of the graph, shares that arrive directly before or after the
 * list, a list that is refused, a copy that cannot be removed, and a round that
 * ends early. In every order a share stays for its own time, and not longer.
 */
import { OxigraphStore, type TripleStore } from '@origintrail-official/dkg-storage';
import { describe, expect, it, vi } from 'vitest';

import type { Rfc64PersistenceV1 } from '../src/rfc64/persistence-v1.js';
import {
  DAY, REGISTERED, REMOVED, SCOPE, SHARED_META, acceptRegistration, author, both, finished, graphOf, hold, listsOf, member, quad, ualOf,
  type Member,
} from './support/listed-copy-nodes.js';

const MONTH = 30 * DAY;
const longAgo = () => new Date(Date.now() - 40 * DAY);

/** From here on, the reads that `fails` picks fail; ends with the function it returns. */
function failReads(store: TripleStore, fails: (source: string | undefined, text: string) => boolean): () => void {
  const query = store.query.bind(store);
  const spy = vi.spyOn(store, 'query').mockImplementation(async (text, options) => {
    if (fails(options?.source, text)) throw new Error('the store is busy');
    return query(text, options);
  });
  return () => spy.mockRestore();
}

describe('a graph that is registered after its first shares', () => {
  it.each([['before', true], ['only after', false]])('ends the shares of the lists from before and after, with a round %s the registration', async (_when, roundBefore) => {
    const from = await author();
    const node = await member(from.agent);
    const [before, after] = [await listsOf(from.agent, SCOPE), await listsOf(from.agent, REGISTERED)];
    const [one, two] = [await finished(1, 'one'), await finished(2, 'two')];
    await node.receive(await before(one));
    if (roundBefore) await node.cleanUp(DAY);
    acceptRegistration(node);
    await node.receive(await after(one), undefined, REGISTERED);
    await node.receive(await after(one, two), undefined, REGISTERED);
    expect(await node.cleanUp(DAY)).toEqual([]);
    expect(await node.has()).toEqual(both(1, 2));

    expect(await node.cleanUp()).toEqual([REMOVED(2)]);
    expect([await node.has(), node.states()]).toEqual([both(), { 1: 'expired', 2: 'expired' }]);
    await node.receive(await after(one, two, await finished(3, 'three')), undefined, REGISTERED);
    expect(await node.has()).toEqual(both(3));
  }, 60_000);

  it('ends them as well when the author never makes a list for the registered graph', async () => {
    const from = await author();
    const node = await member(from.agent);
    await node.receive(await (await listsOf(from.agent, SCOPE))(await finished(1, 'one')));
    acceptRegistration(node);
    expect(await node.cleanUp()).toEqual([REMOVED(1)]);
    expect(await node.has()).toEqual(both());
  }, 60_000);
});

describe('an asset whose earlier share arrived directly', () => {
  /** The earlier share directly and by list, then `later`, when the limit of the earlier one is over. */
  async function withEarlierShare(later: (from: Awaited<ReturnType<typeof author>>, node: Member) => Promise<unknown>) {
    const from = await author();
    const node = await member(from.agent);
    const finishedAt = longAgo();
    const list = await from.share(1, 'earlier', finishedAt);
    await hold(node.agent, 1, 'earlier', finishedAt);
    await node.receive(list);
    await later(from, node);
    return { from, node };
  }
  const heads = ({ store }: Member) => store.query(`ASK { GRAPH <${SHARED_META}> { <${ualOf(1)}#dkg-swm-head> ?p ?o } }`);

  it.each([['with', true], ['without', false]])('keeps a later one that came by list, %s a round between them, until its own time is over', async (_with, roundBetween) => {
    const { node } = await withEarlierShare(async (from, member) => {
      if (roundBetween) await member.cleanUp(60 * DAY);
      await member.receive(await from.share(1, 'later'));
    });
    await node.cleanUp(MONTH);
    expect([await node.text(1), await node.has(), node.states()]).toEqual([['"later"'], both(1), { 1: 'here' }]);
    // The expired one leaves no record that the kept content would not match.
    expect(await heads(node)).toMatchObject({ value: false });

    expect(await node.cleanUp()).toEqual([REMOVED(1)]);
    expect([await node.has(), node.states()]).toEqual([both(), { 1: 'expired' }]);
  }, 60_000);

  it('loses the earlier one when that arrived after the later list', async () => {
    const { node } = await withEarlierShare(async (from, member) => {
      await member.receive(await from.share(1, 'later'));
      const seals = await member.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <did:dkg:context-graph:${SCOPE.contextGraphId}/_meta> { ?s ?p ?o } }`);
      await hold(member.agent, 1, 'earlier', longAgo());
      // The seal of the later list stays where it was.
      if (seals.type === 'quads') await member.store.insert(seals.quads.map(row => ({ ...row, graph: `did:dkg:context-graph:${SCOPE.contextGraphId}/_meta` })));
    });
    expect(await node.text(1)).toEqual(['"earlier"']);
    await node.cleanUp(MONTH);
    expect(await node.store.hasGraph(graphOf(1))).toBe(false);
  }, 60_000);

  it('stays as it is when its records cannot be read', async () => {
    const { node } = await withEarlierShare(async (from, member) => member.receive(await from.share(1, 'later')));
    const end = failReads(node.store, source => source === 'agent.sharedMemorySync.storedHeadProof.resolveHead');
    await node.cleanUp(MONTH);
    end();
    expect([await node.text(1), await heads(node)]).toMatchObject([['"later"'], { value: true }]);
  }, 60_000);

  it.each([
    ['its lists cannot be compared', (source: string | undefined) => source === 'agent.listedCopies.described', false],
    ['the store refuses three graphs in a row', (source: string | undefined, text: string) => source === 'agent.swmCleanup.expiredOperations' && text.includes('/busy-'), true],
  ])('does not come back with the next list when the round ends early because %s', async (_why, fails, withOtherGraphs) => {
    const { from, node } = await withEarlierShare(async () => undefined);
    if (withOtherGraphs) {
      await node.store.insert([1, 2, 3].flatMap(n => [
        quad('did:dkg:context-graph:ontology', `did:dkg:context-graph:zz/busy-${n}`, 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', 'https://dkg.network/ontology#ContextGraph'),
        quad(`did:dkg:context-graph:zz/busy-${n}/_shared_memory_meta`, 'urn:test:operation', 'urn:test:is', '"there"'),
      ]));
    }
    const end = failReads(node.store, fails);
    // The graphs that a round did not come to are the first ones of the next.
    await node.cleanUp(60 * DAY);
    expect(await node.cleanUp(MONTH)).toEqual(expect.arrayContaining([expect.stringContaining('the store is busy')]));
    end();
    expect(await node.store.hasGraph(graphOf(1))).toBe(false);
    await node.cleanUp(MONTH);
    expect(node.states()).toEqual({ 1: 'expired' });
    await node.receive(await from.share(2, 'other'));
    expect(await node.has()).toEqual(both(2));
  }, 60_000);
});

describe('a round over the copies of one list', () => {
  it('goes on with the others when one can never be removed, and leaves no mark on those it did not begin', async () => {
    const from = await author();
    const node = await member(from.agent);
    await from.share(1, 'one');
    await from.share(2, 'two');
    await node.receive(await from.share(3, 'three'));
    const end = failReads(node.store, (source, text) => source === 'rfc64-public-catalog-transition-snapshot' && text.includes(`${graphOf(1)}>`));
    await node.cleanUp();
    expect([await node.has(), node.states()]).toEqual([both(1, 2, 3), { 1: 'leaving', 2: 'here', 3: 'here' }]);
    await node.cleanUp();
    expect([await node.has(), node.states()]).toEqual([both(1), { 1: 'leaving', 2: 'expired', 3: 'expired' }]);
    end();
    expect(await node.cleanUp()).toEqual([REMOVED(1)]);
    expect([await node.has(), node.states()]).toEqual([both(), { 1: 'expired', 2: 'expired', 3: 'expired' }]);
  }, 60_000);

  it('removes a copy that a refused list has put back, in the next round', async () => {
    const from = await author();
    const node = await member(from.agent);
    await from.share(1, 'one');
    await node.receive(await from.share(2, 'two'));
    await node.cleanUp(DAY);
    const without = await from.without(1);
    await expect(node.receive(without, async () => {
      await node.cleanUp();
      throw new Error('refused');
    })).rejects.toThrow();
    expect((await node.has()).content).toEqual([1]);
    expect(await node.cleanUp()).toEqual([REMOVED(1)]);
    expect([await node.has(), node.states()]).toEqual([both(), { 1: 'expired', 2: 'expired' }]);
  }, 60_000);

  it('does not read the list when the rest of the clean-up has all of its assets', async () => {
    const from = await author();
    const node = await member(from.agent);
    const list = await from.share(1, 'one');
    await hold(node.agent, 1, 'one', new Date());
    await node.receive(list);
    // An operation from a node whose clock is ahead is not due yet.
    await node.store.insert([quad(SHARED_META, 'urn:test:operation', 'http://dkg.io/ontology/kaUal', ualOf(1))]);
    await node.cleanUp(DAY);
    const holder = node.agent as unknown as { rfc64PersistenceV1: Rfc64PersistenceV1 };
    const persistence = holder.rfc64PersistenceV1;
    const { inventory, controlObjects, kaBundles, listedArrivals } = persistence;
    const reads: string[] = [];
    // Any reading of a list begins with one of its objects.
    holder.rfc64PersistenceV1 = { inventory, kaBundles, listedArrivals, controlObjects: new Proxy({ ...controlObjects }, {
      get: (target, name, receiver) => { reads.push(String(name)); return Reflect.get(target, name, receiver) as unknown; },
    }) } as unknown as Rfc64PersistenceV1;
    await node.cleanUp();
    await node.cleanUp();
    holder.rfc64PersistenceV1 = persistence;
    expect([node.states(), reads]).toEqual([{ 1: 'here' }, []]);
  }, 60_000);

  it('gives timers and requests a turn between two removals', async () => {
    const from = await author();
    // One in this process: answers over the network give turns of their own.
    const node = await member(from.agent, { store: new OxigraphStore() });
    await from.share(1, 'one');
    await from.share(2, 'two');
    await node.receive(await from.share(3, 'three'));
    await node.cleanUp(DAY);
    const turns: number[] = [];
    let turn = 0;
    let counting = true;
    const count = () => { turn += 1; if (counting) setImmediate(count); };
    const query = node.store.query.bind(node.store);
    vi.spyOn(node.store, 'query').mockImplementation(async (text, options) => {
      if (options?.source === 'rfc64-public-catalog-transition-snapshot') turns.push(turn);
      return query(text, options);
    });
    // Every look at the clock takes longer than one slice.
    let clock = performance.now();
    const now = vi.spyOn(performance, 'now').mockImplementation(() => clock += 100);
    setImmediate(count);
    await node.cleanUp();
    counting = false;
    now.mockRestore();
    const perCopy = [...new Set(turns)];
    expect(await node.has()).toEqual(both());
    expect(perCopy).toHaveLength(3);
  }, 60_000);
});
