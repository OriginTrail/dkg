// SPDX-License-Identifier: Apache-2.0
/**
 * Members share assets, and the curator can be the one who publishes them. The
 * author's node learns of it from a sync or from the finalization that it
 * applies, and its own record of the asset has to say so.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ASSERTION_SEAL_PREDICATES, DKGEvent, MemoryLayer, TypedEventBus, contextGraphAssertionUri, createOperationContext } from '@origintrail-official/dkg-core';
import { assertionLifecycleWriteLockKey, whileVmPublishRuns, withKeyedLocks } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import { SwmSubstrateMethods } from '../src/dkg-agent-swm-substrate.js';
import { VERIFIABLE_MEMORY_FINALIZED, settleOwnPublishes, settlingOwnPublishes } from '../src/own-publish-settlement.js';
import { createGraphFinalizationFixture, reconcileGraphScoped, CG as FINALIZED_CG, UAL as FINALIZED_UAL } from './_helpers/graph-finalization-fixture.js';
import {
  AUTHOR, CG, DAY, DKG, META, NAME, START, openNamedShareNode, q, serveMetadata, type NamedShareNode as Node, type Seal,
} from './_helpers/named-share-node.js';

const ownAssetHost = (node: Node) => (DKGAgentBase as any).ownAssetHost(node.agent);
const PROV_REVISION = 'http://www.w3.org/ns/prov#wasRevisionOf';
const HEX = (seal: Seal) => ethers.hexlify(seal.merkleRoot).slice(2);

describe('the author\'s record of an asset that another node publishes', () => {
  const nodes: Node[] = [];
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: START }); });
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(nodes.splice(0).map(node => node.store.close()));
  });
  const open = async (subGraphName?: string) => {
    const node = await openNamedShareNode(subGraphName);
    nodes.push(node);
    return node;
  };
  /** The curator's node, which has everything that the author has shared, and publishes it. */
  const publishedByCurator = async (author: Node, seal: Seal, subGraphName?: string): Promise<Quad[]> => {
    const curator = await open(subGraphName);
    const all = await author.store.query('SELECT ?s ?p ?o ?g WHERE { GRAPH ?g { ?s ?p ?o } }');
    if (all.type !== 'bindings') throw new Error('expected rows');
    await curator.store.insert(all.bindings.map(row => q(row['s']!, row['p']!, row['o']!, row['g']!)));
    await curator.publish(seal);
    return serveMetadata(curator.store);
  };
  const has = async (node: Node, ...predicates: string[]) =>
    (await node.record()).filter(row => predicates.includes(row.split(' ')[0]!));
  const place = (node: Node) => has(node, 'state', 'memoryLayer');

  /** A sync stores a confirmed asset by itself, and then does what is left to do for it. */
  const storeAsset = async (node: Node, seal: Seal) => {
    await node.confirm(seal);
    const asset = { contextGraphId: CG, ual: seal.kaUal, assertionVersion: BigInt(seal.assertionVersion), merkleRootHex: HEX(seal),
      dataQuads: [], metadataQuads: [], metaGraph: META, assertionGraph: node.layerGraph(seal, MemoryLayer.VerifiableMemory) };
    await (DKGAgentBase as any).createDurableRecoveryCapabilities(node.agent).reconcile(asset, createOperationContext('sync'));
  };
  const storeRecords = (node: Node, page: Quad[]) => node.agent.insertSyncedQuadsAndInvalidateListCache(page) as Promise<void>;
  /** What a sync can bring: a member may have the asset and still the author's old record. */
  const ways: Array<[string, (node: Node, seal: Seal, page: Quad[]) => Promise<void>]> = [
    ['the asset only', storeAsset],
    ['the record after the asset, which was here', async (node, seal, page) => { await node.confirm(seal); await storeRecords(node, page); }],
    ['the asset after the record', async (node, seal, page) => { await storeRecords(node, page); await storeAsset(node, seal); }],
  ];

  describe.each(ways)('after a sync of %s', (_, take) => {
    it.each([undefined, 'reports'])('says that it is published (sub-graph: %s)', async (subGraphName) => {
      const node = await open(subGraphName);
      await node.create();
      const one = await node.share('one');
      const page = await publishedByCurator(node, one, subGraphName);

      // The second sync has nothing to change.
      for (let round = 0; round < 2; round++) {
        await take(node, one, page);
        expect(await node.history()).toMatchObject({
          state: 'published', memoryLayer: 'VM', status: 'vm-confirmed', publishedUal: one.kaUal,
          assertionGraph: node.layerGraph(one, MemoryLayer.VerifiableMemory),
        });
        expect(await place(node)).toEqual(['memoryLayer "VM"', 'state "published"']);
        expect(await has(node, 'vmCurrentAssertion', 'swmShareComplete', 'assertionVersion')).toEqual([
          expect.stringContaining('assertionVersion "1"'), `vmCurrentAssertion "${HEX(one)}"`]);
      }
      const query = vi.spyOn(node.store, 'query');
      await settleOwnPublishes(ownAssetHost(node), CG, [one.kaUal]);
      expect(query).toHaveBeenCalledOnce();
    });

    it('keeps the draft that the author has reopened, which is the next version', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      const page = await publishedByCurator(node, one);
      await node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts);

      await take(node, one, page);

      expect(await place(node)).toEqual(['memoryLayer "WM"', 'state "created"']);
      expect(await node.share('two')).toMatchObject({ kaUal: one.kaUal, assertionVersion: '2' });
    });
  });

  /** The curator publishes now, and the author's node hears of it when the result is called. */
  type Publish = (node: Node, seal: Seal) => Promise<() => Promise<void>>;
  const viaSync: Publish = async (node, seal) => {
    const page = await publishedByCurator(node, seal);
    return async () => {
      await storeAsset(node, seal);
      await storeRecords(node, page);
    };
  };
  const viaFinalization: Publish = async (node, seal) => async () => {
    await node.confirm(seal);
    await settleOwnPublishes(ownAssetHost(node), CG, [seal.kaUal]);
  };
  describe.each([{ way: 'a sync', publish: viaSync }, { way: 'a finalization', publish: viaFinalization }])('from $way', ({ publish }) => {
    it('says that its next version is published too', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      await (await publish(node, one))();
      expect(await node.history()).toMatchObject({ status: 'vm-confirmed' });
      await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
      const two = await node.share('two');
      expect(two.assertionVersion).toBe('2');

      await (await publish(node, two))();

      expect(await node.history()).toMatchObject({ state: 'published', memoryLayer: 'VM', status: 'vm-confirmed' });
      expect(await has(node, 'vmCurrentAssertion', 'assertionVersion', PROV_REVISION)).toEqual([
        expect.stringContaining('assertionVersion "2"'), `${PROV_REVISION} ${node.lifecycle}#assertion-${HEX(one)}`, `vmCurrentAssertion "${HEX(two)}"`]);
      await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
      expect((await node.share('three')).assertionVersion).toBe('3');
    });

    it('leaves the name free that the author has discarded after the share expired, for the next version', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      const learn = await publish(node, one);
      vi.setSystemTime(Date.now() + 31 * DAY);
      await node.expire();
      await node.agent.assertion.discard(CG, NAME, node.opts);

      await learn();

      expect(await node.history()).toMatchObject({ state: 'discarded', status: 'vm-confirmed', publishedUal: one.kaUal });
      await node.create();
      expect(await node.share('two')).toMatchObject({ kaUal: one.kaUal, assertionVersion: '2' });
    });

    it('keeps a later share of the author, and makes the one after it the next version', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      const shared = await node.store.query('SELECT ?s ?p ?o ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), "_shared_memory")) }');
      const other = { ...one, merkleRoot: ethers.getBytes(`0x${'cd'.repeat(32)}`) };

      await (await publish(node, other))();

      expect(await place(node)).toEqual(['memoryLayer "SWM"', 'state "promoted"']);
      expect(await has(node, 'vmCurrentAssertion', 'swmCurrentAssertion')).toEqual([
        `swmCurrentAssertion "${HEX(one)}"`, `vmCurrentAssertion "${'cd'.repeat(32)}"`]);
      // The curator had published another share, so this one is still in shared memory.
      if (shared.type === 'bindings') await node.store.insert(shared.bindings.map(row => q(row['s']!, row['p']!, row['o']!, row['g']!)));
      await node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts);
      expect(await node.share('two')).toMatchObject({ kaUal: one.kaUal, assertionVersion: '2' });
    });

    it('is repaired when an earlier sync has added the published state to it', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      await node.store.insert([
        q(node.lifecycle, `${DKG}state`, '"published"', META), q(node.lifecycle, `${DKG}memoryLayer`, '"VM"', META),
        q(node.lifecycle, `${DKG}vmCurrentAssertion`, `"${HEX(one)}"`, META), q(node.lifecycle, `${DKG}publishedUal`, `"${one.kaUal}"`, META),
      ]);

      await (await publish(node, one))();

      expect(await place(node)).toEqual(['memoryLayer "VM"', 'state "published"']);
      await expect(node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts)).resolves.toBeDefined();
    });

    it('stays shared when the next version has the content of the published one', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      await node.publish(one);
      await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
      const two = await node.finalize();
      await node.promote();
      expect(two).toMatchObject({ assertionVersion: '2', merkleRoot: one.merkleRoot });

      await (await publish(node, one))();

      expect(await place(node)).toEqual(['memoryLayer "SWM"', 'state "promoted"']);
    });

    it.each([
      { what: 'seal', row: q(contextGraphAssertionUri(CG, AUTHOR, NAME), ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT, `"${'cd'.repeat(32)}"`, META) },
      { what: 'state, of a draft', row: undefined },
    ])('is not said to be published with a second $what', async ({ row }) => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      await node.store.insert([row ?? q(node.lifecycle, `${DKG}state`, '"created"', META)]);
      const before = await place(node);

      await (await publish(node, one))();

      expect(await place(node)).toEqual(before);
    });

    it('names the published version when the author has gone on from it, so the name is free after the next share expires', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      await node.publish(one);
      await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
      const two = await node.share('two');
      const learn = await publish(node, two);
      await node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts);

      await learn();

      expect(await place(node)).toEqual(['memoryLayer "WM"', 'state "created"']);
      expect(await has(node, 'vmCurrentAssertion', PROV_REVISION)).toEqual([
        `${PROV_REVISION} ${node.lifecycle}#assertion-${HEX(one)}`, `vmCurrentAssertion "${HEX(two)}"`]);
      const written = [vi.spyOn(node.store, 'insert'), vi.spyOn(node.store, 'delete')];
      await settleOwnPublishes(ownAssetHost(node), CG, [two.kaUal]);
      for (const write of written) expect(write).not.toHaveBeenCalled();
      expect((await node.share('three')).assertionVersion).toBe('3');
      vi.setSystemTime(Date.now() + 31 * DAY);
      await expect(node.expire()).resolves.toBe(1);
      await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
      const reopened = await node.agent.assertion.query(CG, NAME, node.opts) as Quad[];
      expect(reopened.map(row => row.object).sort()).toEqual(['"one"', '"two"']);
    });

    it('makes a draft that was never finalized the next version', async () => {
      const before = await open();
      await before.create();
      const one = await before.share('one');
      // The author lost the store, and made the asset again.
      const node = await open();
      await node.create();
      expect(await has(node, 'assertionVersion')).toEqual([]);
      await node.confirm(one);
      await settleOwnPublishes(ownAssetHost(node), CG, [one.kaUal]);
      expect(await node.share('two')).toMatchObject({ kaUal: one.kaUal, assertionVersion: '2' });
    });

    it('is left to a publish of this node that runs, or that has recorded its result', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      const shared = await node.record();
      const lock = assertionLifecycleWriteLockKey(CG, NAME, AUTHOR);
      const locked = vi.spyOn(node.agent.writeLocks as Map<string, Promise<void>>, 'set');
      const learn = await publish(node, one);
      await whileVmPublishRuns(node.publisher, lock, learn);
      expect(await node.record()).toEqual(shared);
      expect(locked).not.toHaveBeenCalledWith(lock, expect.anything());
      // It can also begin while the settlement waits for the lock.
      let publishing!: Promise<void>;
      await withKeyedLocks(node.agent.writeLocks, [lock], async () => {
        locked.mockClear();
        const settling = settleOwnPublishes(ownAssetHost(node), CG, [one.kaUal]);
        await vi.waitFor(() => expect(locked).toHaveBeenCalledWith(lock, expect.anything()));
        publishing = whileVmPublishRuns(node.publisher, lock, () => settling);
      });
      await publishing;
      expect(await node.record()).toEqual(shared);

      await node.publish(one);
      const published = await node.record();
      await (await publish(node, one))();
      expect(await node.record()).toEqual(published);
    });
  });

  it('says that it is published after a sync that stores the asset with the other rows', async () => {
    const node = await open();
    await node.create();
    const one = await node.share('one');
    await node.confirm(one);
    const asset = (await node.store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { <${one.kaUal}> ?p ?o } }`)) as { bindings: Array<Record<string, string>> };
    await node.store.deleteByPattern({ graph: META, subject: one.kaUal });
    await storeRecords(node, asset.bindings.map(row => q(one.kaUal, row['p']!, row['o']!, META)));
    expect(await place(node)).toEqual(['memoryLayer "VM"', 'state "published"']);
  });

  it('keeps the version of a draft that was sealed after the published one had come in', async () => {
    const node = await open();
    await node.create();
    await node.publish(await node.share('one'));
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const two = await node.share('two');
    await node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts);
    await node.confirm(two);
    await node.write('three');
    expect((await node.finalize()).assertionVersion).toBe('3');

    await settleOwnPublishes(ownAssetHost(node), CG, [two.kaUal]);

    expect(await has(node, 'vmCurrentAssertion', 'assertionVersion')).toEqual([
      expect.stringContaining('assertionVersion "3"'), `vmCurrentAssertion "${HEX(two)}"`]);
  });

  it('keeps the newer version that this node has published when its store still has the older one as confirmed', async () => {
    const node = await open();
    await node.create();
    const one = await node.share('one');
    await node.publish(one);
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const two = await node.share('two');
    await node.publish(two, one);
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const record = await node.record();

    await node.confirm(one);
    await settleOwnPublishes(ownAssetHost(node), CG, [one.kaUal]);

    expect(await node.record()).toEqual(record);
    expect(await has(node, 'vmCurrentAssertion')).toEqual([`vmCurrentAssertion "${HEX(two)}"`]);
  });

  it('names a newer version that has the content of an older one again', async () => {
    const node = await open();
    await node.create();
    const one = await node.share('one');
    await node.publish(one);
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const two = await node.share('two');
    await node.publish(two, one);
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);

    await node.confirm({ ...one, assertionVersion: '3' });
    await settleOwnPublishes(ownAssetHost(node), CG, [one.kaUal]);

    expect(await has(node, 'vmCurrentAssertion')).toEqual([`vmCurrentAssertion "${HEX(one)}"`]);
  });

  it('says that it is published when it named a version that cannot be read', async () => {
    const node = await open();
    await node.create();
    const one = await node.share('one');
    await node.store.insert([q(node.lifecycle, `${DKG}vmCurrentAssertion`, '"unreadable"', META)]);
    await storeAsset(node, one);
    expect(await place(node)).toEqual(['memoryLayer "VM"', 'state "published"']);
    expect(await has(node, 'vmCurrentAssertion', PROV_REVISION)).toEqual([`vmCurrentAssertion "${HEX(one)}"`]);
  });

  it('changes nothing without a confirmed version here', async () => {
    const node = await open();
    await node.create();
    const one = await node.share('one');
    const shared = await node.rows(META);
    const claim = [q(node.lifecycle, `${DKG}publishedUal`, `"${one.kaUal}"`, META), q(node.lifecycle, `${DKG}state`, '"published"', META)];
    await node.agent.insertSyncedQuadsAndInvalidateListCache(claim);
    expect(await node.rows(META)).toEqual(shared);
  });

  it('is not looked for when the published assets are of others', async () => {
    const node = await open();
    await node.create();
    await node.share('one');
    const query = vi.spyOn(node.store, 'query');
    const others = [`did:dkg:mock:31337/0x${'ab'.repeat(20)}/1`, 'urn:not-an-asset'];
    await settleOwnPublishes(ownAssetHost(node), CG, others);
    expect(query).not.toHaveBeenCalled();
  });

  it('waits for a change of the author that has begun', async () => {
    const node = await open();
    await node.create();
    const one = await node.share('one');
    await node.confirm(one);
    let settling!: Promise<void>;
    await withKeyedLocks(node.agent.writeLocks, [assertionLifecycleWriteLockKey(CG, NAME, AUTHOR)], async () => {
      const query = vi.spyOn(node.store, 'query');
      settling = settleOwnPublishes(ownAssetHost(node), CG, [one.kaUal]);
      await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
      await query.mock.results[0]!.value;
      expect(await place(node)).toEqual(['memoryLayer "SWM"', 'state "promoted"']);
      await node.store.deleteByPattern({ graph: META, subject: node.lifecycle, predicate: `${DKG}state` });
      await node.store.insert([q(node.lifecycle, `${DKG}state`, '"created"', META)]);
    });
    await settling;
    expect(await place(node)).toEqual(['memoryLayer "SWM"', 'state "created"']);
  });

  describe('on the bus', () => {
    const event = { layers: ['vm'], operation: VERIFIABLE_MEMORY_FINALIZED, contextGraphId: CG };

    it('is settled when a version is finalized', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      await node.confirm(one);
      const bus = new TypedEventBus();
      const warn = vi.fn();
      expect(settlingOwnPublishes(bus, { ...ownAssetHost(node), warn })).toBe(bus);
      const query = vi.spyOn(node.store, 'query');
      for (const data of [undefined, { ...event }, { ...event, ual: one.kaUal, operation: 'other' }]) bus.emit(DKGEvent.MEMORY_GRAPH_CHANGED, data);
      expect(query).not.toHaveBeenCalled();
      bus.emit(DKGEvent.MEMORY_GRAPH_CHANGED, { ...event, ual: one.kaUal });
      await vi.waitFor(async () => expect(await node.history()).toMatchObject({ status: 'vm-confirmed' }));
      expect(warn).not.toHaveBeenCalled();
    });

    it('says so when that fails', async () => {
      const node = await open();
      await node.create();
      const one = await node.share('one');
      const warn = vi.fn();
      const bus = settlingOwnPublishes(new TypedEventBus(), { ...ownAssetHost(node), warn });
      vi.spyOn(node.store, 'query').mockRejectedValue(new Error('the store went away'));
      bus.emit(DKGEvent.MEMORY_GRAPH_CHANGED, { ...event, ual: one.kaUal });
      await vi.waitFor(() => expect(warn).toHaveBeenCalledWith(expect.stringMatching(/does not say yet .*the store went away/)));
    });

    it('is told which asset the finalization handler of the agent has finalized', async () => {
      const fixture = createGraphFinalizationFixture();
      const { message } = await fixture.stageGraph();
      const bus = new TypedEventBus();
      const events: unknown[] = [];
      bus.on(DKGEvent.MEMORY_GRAPH_CHANGED, data => events.push(data));
      const handler = fixture.makePublicReconcileHandler(message);
      Object.assign(handler, { eventBus: bus });
      await reconcileGraphScoped(handler, message);
      expect(events).toContainEqual(expect.objectContaining({
        operation: VERIFIABLE_MEMORY_FINALIZED, contextGraphId: FINALIZED_CG, ual: FINALIZED_UAL }));
      await fixture.store.close();

      const node = await open();
      const eventBus = new TypedEventBus();
      const on = vi.spyOn(eventBus, 'on');
      Object.assign(node.agent, { eventBus, finalizationHandler: undefined, finalizationRuntime: undefined,
        contextGraphMetaProjection: { markDirtyFromQuads: vi.fn() } });
      SwmSubstrateMethods.prototype.getOrCreateFinalizationHandler.call(node.agent);
      SwmSubstrateMethods.prototype.getOrCreateFinalizationHandler.call(node.agent);
      expect(on.mock.calls.filter(([name]) => name === DKGEvent.MEMORY_GRAPH_CHANGED)).toHaveLength(1);
    });
  });
});
