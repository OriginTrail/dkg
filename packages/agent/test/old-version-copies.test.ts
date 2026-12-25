import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, StoreSchedulerBusyError, activeDefaultStoreWorkPriority, type Quad } from '@origintrail-official/dkg-storage';
import { clearOldVersionCopies, OLD_VERSION_COPIES_PAGE, OLD_VERSION_COPIES_STEP } from '../src/internal/old-version-copies.js';
import { createVmRecoveryHostHarness } from './_helpers/vm-recovery-host.js';

const DKG = 'http://dkg.io/ontology/';
const CG = 'did:dkg:context-graph:old-copies';
const COPIES = `${CG}/context/42`;
const AUTHOR = '0x1111111111111111111111111111111111111111';
const NAME = 'http://schema.org/name';
const ual = (number: number) => `did:dkg:otp:2043/${AUTHOR}/${number}`;

/** An asset in version 2 with the copy of version 1 that a release up to 10.2.5 left. */
function updatedAsset(number: number, graph = CG, copies = COPIES): Quad[] {
  const assertionGraph = `${graph}/_verifiable_memory/${AUTHOR}/${number}`;
  const statement = (value: string, held: string): Quad => ({ subject: `urn:asset:${number}`, predicate: NAME, object: `"${value}"`, graph: held });
  const root = (quad: Quad) => `"${Buffer.from(computeFlatKCRootV10([quad], [])).toString('hex')}"`;
  const [old, current] = [statement('old', copies), statement('new', assertionGraph)];
  const rows = { contentScopeVersion: '"2"', assertionVersion: '"2"', assertionGraph, merkleRoot: root(current) };
  return [
    old, current,
    ...Object.entries(rows).map(([name, object]) => ({ subject: ual(number), predicate: DKG + name, object, graph: `${graph}/_meta` })),
    { subject: ual(number), predicate: `${DKG}merkleRoot`, object: root(old), graph: `${copies}/_meta` },
  ];
}

describe('clearing old copies of updated assets', () => {
  let store: OxigraphStore;
  let log: { info: ReturnType<typeof vi.fn>; warn: ReturnType<typeof vi.fn> };
  beforeEach(() => { store = new OxigraphStore(); log = { info: vi.fn(), warn: vi.fn() }; });
  afterEach(() => { vi.restoreAllMocks(); });

  /** A node after a start: it remembers nothing but what is in the store. */
  const start = () => {
    const agent = {};
    return (isCurrent = () => true) => clearOldVersionCopies({ agent, store, log }, 'old-copies', '42', isCurrent);
  };
  const copiesLeft = async () => (await store.countQuads(COPIES)) + (await store.countQuads(`${COPIES}/_meta`));
  const messages = (level: 'info' | 'warn') => log[level].mock.calls.map(call => call[1] as string);

  it('takes small steps, goes on after a restart, and asks nothing more once it is through', async () => {
    const count = OLD_VERSION_COPIES_STEP.copies * 2 + 1;
    await store.insert(Array.from({ length: count }, (_, index) => updatedAsset(index + 1)).flat());
    const lanes = new Set<unknown>();
    const remove = store.delete.bind(store);
    store.delete = async quads => { lanes.add(activeDefaultStoreWorkPriority()); await remove(quads); };

    await start()();
    expect(await copiesLeft()).toBe(2 * (OLD_VERSION_COPIES_STEP.copies + 1));
    const step = start();
    await step();
    expect(await copiesLeft()).toBe(2);
    await step();
    expect(await copiesLeft()).toBe(0);
    expect(lanes).toEqual(new Set(['background']));
    for (let number = 1; number <= count; number += 1) {
      const held = await store.query(`SELECT ?name WHERE { GRAPH ?g { <urn:asset:${number}> <${NAME}> ?name } }`);
      expect(held.type === 'bindings' && held.bindings).toEqual([{ name: '"new"' }]);
    }
    expect(messages('info')).toEqual([`Old copies of updated assets in "old-copies": ${OLD_VERSION_COPIES_STEP.copies + 1} removed`]);

    const [query, hasGraph] = [vi.spyOn(store, 'query'), vi.spyOn(store, 'hasGraph')];
    await step();
    expect(query).not.toHaveBeenCalled();
    expect(hasGraph).not.toHaveBeenCalled();
    await start()();
    expect(query).not.toHaveBeenCalled();
    expect(hasGraph).toHaveBeenCalledOnce();
  });

  it('leaves what it cannot confirm and what the asset may still need, and says so once per start', async () => {
    await store.insert([...updatedAsset(1), ...updatedAsset(2), ...updatedAsset(3),
      { subject: 'urn:asset:1', predicate: 'urn:note', object: '"from another asset"', graph: COPIES }]);
    // Asset 3 lost its own statement.
    await store.dropGraph(`${CG}/_verifiable_memory/${AUTHOR}/3`);
    const line = `Old copies of updated assets in "old-copies": 1 removed, 2 left, because they can't be confirmed or are still needed. `
      + `The verifiable-memory view can show earlier values for ${ual(1)}. The stored statements don't give the Merkle root of ${ual(3)}`;
    const step = start();
    await step();
    await step();
    expect(await store.countQuads(COPIES)).toBe(3);
    expect(messages('info')).toEqual([line]);

    await start()();
    expect(messages('info')).toEqual([line, line.replace('1 removed', '0 removed')]);
    expect(await store.countQuads(COPIES)).toBe(3);
  });

  it('finds a copy that became an old one after the graph was through', async () => {
    await store.insert(updatedAsset(1));
    await start()();
    expect(await copiesLeft()).toBe(0);
    // A later update could not remove its copy, or a release up to 10.2.5 ran in between.
    await store.insert(updatedAsset(2));
    await start()();
    expect(await copiesLeft()).toBe(0);
  });

  it('gets past the copies that stay when they fill a whole page', async () => {
    const list = vi.spyOn(store, 'query');
    const stay = Array.from({ length: OLD_VERSION_COPIES_PAGE + 1 }, (_, index) => index + 1);
    await store.insert(stay.flatMap(number => updatedAsset(number)));
    await store.insert(stay.map(number => ({ subject: `urn:asset:${number}`, predicate: 'urn:note', object: '"from another asset"', graph: COPIES })));
    await store.insert(updatedAsset(stay.length + 1));
    const step = start();
    for (let pass = 0; pass < stay.length && messages('info').length === 0; pass += 1) await step();
    expect(messages('info')[0]).toMatch(`: 1 removed, ${stay.length} left,`);
    expect(messages('info')[0]).toMatch(/ and 496 more$/);
    expect(list.mock.calls.filter(([, options]) => options?.source === 'publisher.oldVersionCopies.page')).toHaveLength(2);
  });

  it('asks the store once and writes nothing for a graph without copies', async () => {
    const [query, insert] = [vi.spyOn(store, 'query'), vi.spyOn(store, 'insert')];
    const step = start();
    await step();
    await step();
    expect(query.mock.calls.length + insert.mock.calls.length).toBe(0);
    expect(log.info).not.toHaveBeenCalled();
  });

  it('skips a copy after three failures, and tries it again after the next start', async () => {
    await store.insert([...updatedAsset(1), ...updatedAsset(2)]);
    const remove = store.delete.bind(store);
    store.delete = async quads => {
      if (quads.some(quad => quad.subject === ual(1))) throw new Error('no answer');
      await remove(quads);
    };
    const step = start();
    for (let pass = 0; pass < 3; pass += 1) {
      expect(log.warn).not.toHaveBeenCalled();
      await expect(step()).resolves.toBeUndefined();
    }
    expect(messages('warn')).toEqual([`Could not remove the old copy of ${ual(1)}; tried again after the next start: no answer`]);
    await step();
    expect(await copiesLeft()).toBe(2);

    store.delete = remove;
    await start()();
    expect(await copiesLeft()).toBe(0);
  });

  it('gives up on a graph until the next start when the store cannot list its copies', async () => {
    await store.insert(updatedAsset(1));
    const query = vi.spyOn(store, 'query').mockRejectedValue(new Error('took too long'));
    const step = start();
    for (let pass = 0; pass < 5; pass += 1) await step();
    expect(query).toHaveBeenCalledTimes(3);
    expect(messages('warn')).toEqual(['Could not clear old copies in "old-copies"; tried again after the next start: took too long']);
  });

  it('waits for a busy store as long as it takes', async () => {
    await store.insert(updatedAsset(1));
    const query = vi.spyOn(store, 'query').mockRejectedValue(new StoreSchedulerBusyError('queue_full', 'background', 'query'));
    const step = start();
    for (let pass = 0; pass < 5; pass += 1) await step();
    expect(log.warn).not.toHaveBeenCalled();
    query.mockRestore();
    await step();
    expect(await copiesLeft()).toBe(0);
  });

  it('stops between two copies when the pass is over', async () => {
    await store.insert([...updatedAsset(1), ...updatedAsset(2)]);
    let current = true;
    const remove = store.delete.bind(store);
    store.delete = async quads => { await remove(quads); current = false; };
    await start()(() => current);
    expect(await copiesLeft()).toBe(2);
  });
});

it('is a part of the VM reconcile pass of a subscribed graph', async () => {
  const localCgId = `${AUTHOR}/with-old-copies`;
  const h = await createVmRecoveryHostHarness({
    name: 'OldVersionCopies', localCgId, peers: ['12D3KooWOldCopiesCore'], targetCount: 0,
    targetForOrdinal: () => { throw new Error('the graph has no assets on chain'); }, onFetch: () => 'found',
  });
  const agent = h.agent as unknown as {
    store: OxigraphStore; subscribedContextGraphs: Map<string, object>;
    ensureVmReconcileScheduling(): { dispatch(id: string, source: 'live'): Promise<unknown>; close(): Promise<void> };
  };
  const onChainId = h.contextGraphId.toString();
  agent.subscribedContextGraphs.set(localCgId, { subscribed: true, synced: false, syncMode: 'always-on', onChainId });
  h.chainAdapter.getContextGraphLiveAuthority = async () => ({ active: true, accessPolicy: 0, participantAgents: [] });
  h.chainAdapter.getContextGraphKCCount = async () => 0n;
  const graph = `did:dkg:context-graph:${localCgId}`;
  const copies = `${graph}/context/${onChainId}`;
  await agent.store.insert(updatedAsset(1, graph, copies));
  const runtime = agent.ensureVmReconcileScheduling();
  try {
    await runtime.dispatch(localCgId, 'live');
    expect([await agent.store.countQuads(copies), await agent.store.countQuads(`${copies}/_meta`)]).toEqual([0, 0]);
    expect(await agent.store.countQuads(`${graph}/_verifiable_memory/${AUTHOR}/1`)).toBe(1);
  } finally {
    await runtime.close();
    await h.agent.stop();
  }
});
