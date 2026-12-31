// SPDX-License-Identifier: Apache-2.0
/** Which rows of a synced page of metadata a node leaves out because they are about its own assets. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DKGAgentBase } from '../src/dkg-agent-base.js';
import {
  assertionLifecycleUri, contextGraphAssertionUri, contextGraphDataUri, contextGraphMetaUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { findOwnAsset, withoutOwnAssetRecords } from '../src/sync/own-asset-records.js';

const CG = '0x8ba1f109551bD432803012645Ac136ddd64DBA72/records';
const META = contextGraphMetaUri(CG);
const OWN = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
const OTHER = '0xF39fd6e51aad88F6F4ce6aB8827279cffFb92266';
const DKG = 'http://dkg.io/ontology/';
const q = (subject: string, name: string, object: string, graph = META): Quad => ({ subject, predicate: `${DKG}${name}`, object, graph });

describe('withoutOwnAssetRecords', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });
  const nodeWith = async (...rows: Quad[]) => {
    const store = new OxigraphStore();
    stores.push(store);
    if (rows.length > 0) await store.insert(rows);
    return store;
  };
  const kept = async (store: OxigraphStore, page: Quad[], own: Array<string | undefined> = [OWN]) => (await withoutOwnAssetRecords(store, page, () => own)).quads;
  /** What a member serves of one asset: the record, an event of it, and its seal. */
  const served = (author: string, subGraphName?: string, name = 'report') => {
    const record = assertionLifecycleUri(CG, author, name, subGraphName);
    return {
      record: [q(record, 'state', '"promoted"'), q(record, 'memoryLayer', '"SWM"')],
      event: [q(`${record}/event/op-1`, 'shareOperationId', '"op-1"')],
      seal: [q(contextGraphAssertionUri(CG, author, name, subGraphName), 'assertionMerkleRoot', '"ab"')],
    };
  };
  const all = (asset: ReturnType<typeof served>) => [...asset.record, ...asset.event, ...asset.seal];
  const draft = (author: string, subGraphName?: string, name = 'report') => {
    const record = assertionLifecycleUri(CG, author, name, subGraphName);
    return [q(record, 'state', '"created"'), q(record, 'memoryLayer', '"WM"')];
  };

  it.each([undefined, 'reports'])('leaves out what this node has a record of (sub-graph: %s)', async (subGraphName) => {
    const asset = served(OWN, subGraphName);
    expect(await kept(await nodeWith(...draft(OWN, subGraphName)), all(asset))).toEqual([]);
    // An address is the same address in any case.
    expect(await kept(await nodeWith(...draft(OWN, subGraphName)), all(asset), [OWN.toLowerCase()])).toEqual([]);
  });

  it('takes the records of other authors, and of its own assets that it has no record of', async () => {
    const node = await nodeWith(...draft(OWN), ...draft(OTHER));
    expect(await kept(node, all(served(OTHER)))).toEqual(all(served(OTHER)));
    const lost = all(served(OWN, undefined, 'lost'));
    expect(new Set(await kept(node, [...all(served(OWN)), ...lost]))).toEqual(new Set(lost));
    // The same name in a sub-graph is another asset.
    expect(new Set(await kept(node, all(served(OWN, 'reports'))))).toEqual(new Set(all(served(OWN, 'reports'))));
  });

  it('takes the rest of an asset that it is getting back when a page ended inside it', async () => {
    const { record, seal } = served(OWN);
    const restoring = await nodeWith(...record);
    expect(await kept(restoring, seal)).toEqual(seal);
    // A seal that is held already is not joined by another one.
    await restoring.insert(seal);
    expect(await kept(restoring, seal)).toEqual([]);
    // A draft without a seal is not sealed by a member.
    expect(await kept(await nodeWith(...draft(OWN)), seal)).toEqual([]);
  });

  it('leaves every other row of the page as it is, and reads nothing for a page without own records', async () => {
    const node = await nodeWith(...draft(OWN));
    const rest = [
      q(contextGraphDataUri(CG), 'accessPolicy', '"public"'),
      q(`did:dkg:mock:31337/${OWN.toLowerCase()}/1`, 'status', '"confirmed"'),
      q(assertionLifecycleUri(CG, OWN, 'report'), 'state', '"promoted"', contextGraphDataUri(CG)),
      q(assertionLifecycleUri('another-graph', OWN, 'report'), 'state', '"promoted"'),
    ];
    const query = vi.spyOn(node, 'query');
    expect(await kept(node, rest, [OWN, undefined])).toBe(rest);
    expect(query).not.toHaveBeenCalled();
    expect(await kept(node, [...rest, ...all(served(OWN))])).toEqual(rest);
  });

  it('takes a record that it is getting back again as long as its state is missing, and puts the state last', async () => {
    const { record, event, seal } = served(OWN);
    const page = [...record, ...event, ...seal];
    const node = await nodeWith();
    const taken = await kept(node, page);
    expect(taken).toEqual([...page.filter(row => row !== record[0]), record[0]]);
    await node.insert(taken.slice(0, -1));
    expect(await kept(node, page)).toEqual(taken);
    await node.insert(taken.slice(-1));
    expect(await kept(node, page)).toEqual([]);
    // A discarded asset is in no layer. It is held all the same.
    expect(await kept(await nodeWith(q(record[0]!.subject, 'state', '"discarded"')), page)).toEqual([]);
  });

  it('takes the events that are missing of the share it has, and none of another one', async () => {
    const { record, event, seal } = served(OWN);
    const named = (share: string) => q(record[0]!.subject, 'shareOperationId', `"${share}"`);
    const written = [q(`${record[0]!.subject}/event/op-0`, 'quadCount', '"1"'), q(`${record[0]!.subject}/event/op-0`, 'assertionGraph', META)];
    const events = [...written, ...event];
    const page = [...record, named('op-1'), ...events, ...seal];

    // The first page ended inside the first event. The next one has nothing but events, or a later one has it all.
    const node = await nodeWith(...record, named('op-1'), written[0]!, ...seal);
    for (const rest of [events, page]) expect(await kept(node, rest)).toEqual(events.slice(1));
    expect(await kept(node, written)).toEqual(written.slice(1));
    await node.insert(events.slice(1));
    expect(await kept(node, page)).toEqual([]);

    expect(await kept(await nodeWith(...record, named('op-2'), ...seal), page)).toEqual([]);
  });

  it('leaves out the event of a share that the same wallet made on another node', async () => {
    const { record, event, seal } = served(OWN);
    const subject = record[0]!.subject;
    const named = (share: string) => q(subject, 'shareOperationId', `"${share}"`);
    const elsewhere = [q(`${subject}/event/op-2`, 'shareOperationId', '"op-2"'), q(`${subject}/event/op-2`, 'quadCount', '"1"')];
    // The member holds both shares, so its record names both.
    const page = [...record, named('op-1'), named('op-2'), ...event, ...elsewhere, ...seal];
    expect(await kept(await nodeWith(...record, named('op-1'), ...seal), page)).toEqual(event);
    expect(await kept(await nodeWith(...record, named('op-1'), ...seal), elsewhere)).toEqual([]);
    expect(await kept(await nodeWith(...record, named('op-2'), ...seal), page)).toEqual(elsewhere);
  });

  it.each([undefined, 'reports'])('names the assets that the member has as published in a version that is not recorded here (sub-graph: %s)', async (subGraphName) => {
    const name = 'report:part-2';
    const { record } = served(OWN, subGraphName, name);
    const version = (root: string) => q(record[0]!.subject, 'vmCurrentAssertion', `"${root}"`);
    const published = [...record, version('ab')];
    const asset = { contextGraphId: CG, agentAddress: OWN, name, subGraphName };
    const elsewhere = async (rows: Quad[], page: Quad[]) => (await withoutOwnAssetRecords(await nodeWith(...rows), page, () => [OWN])).publishedElsewhere;
    expect(await elsewhere(record, published)).toEqual([asset]);
    expect(await elsewhere(record, record)).toEqual([]);
    // Whatever its author has done with the asset since.
    expect(await elsewhere(draft(OWN, subGraphName, name), published)).toEqual([asset]);
    expect(await elsewhere([...record, version('cd')], published)).toEqual([asset]);
    // Named already, but still shared: the state is written last, so that write was cut short.
    expect(await elsewhere([...record, version('0xAB')], published)).toEqual([asset]);
    const recorded = record.map(quad => quad.predicate.endsWith('/state') ? { ...quad, object: '"published"' } : quad);
    expect(await elsewhere([...recorded, version('0xAB')], published)).toEqual([]);
    expect(await elsewhere([...recorded, version('cd')], published)).toEqual([asset]);
    expect(await elsewhere([], published)).toEqual([]);
  });

  it('reads the records of a large page in groups', async () => {
    const names = Array.from({ length: 300 }, (_, index) => `report-${index}`);
    const node = await nodeWith(...names.slice(0, 299).flatMap(name => draft(OWN, undefined, name)));
    const query = vi.spyOn(node, 'query');
    const page = names.flatMap(name => served(OWN, undefined, name).record);
    expect(new Set(await kept(node, page))).toEqual(new Set(served(OWN, undefined, 'report-299').record));
    expect(query).toHaveBeenCalledTimes(3);
  });
});

describe('findOwnAsset', () => {
  it.each(['first', 'last'])('finds an asset that names the version while its record still has the state before, which the store returns %s', async (at) => {
    const store = new OxigraphStore();
    try {
      const [ual, root] = [`did:dkg:31337/${OWN.toLowerCase()}/1`, 'ab'.repeat(32)];
      const record = assertionLifecycleUri(CG, OWN, 'report');
      const before = q(record, 'state', '"promoted"');
      await store.insert([q(record, 'reservedUal', `"${ual}"`), q(record, 'vmCurrentAssertion', `"${root}"`), q(record, 'state', '"published"'), before]);
      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementation(async (...args) => {
        const result = await query(...args);
        if (result.type !== 'bindings') return result;
        const isBefore = (row: Record<string, string>) => Number(row['state'] === before.object);
        return { ...result, bindings: [...result.bindings].sort((a, b) => (isBefore(b) - isBefore(a)) * (at === 'first' ? 1 : -1)) };
      });
      const find = () => findOwnAsset(store, { contextGraphId: CG, ual, merkleRoot: `0x${root}` }, () => [OWN]);

      expect(await find()).toMatchObject({ contextGraphId: CG, agentAddress: OWN, name: 'report' });

      await store.delete([before]);
      expect(await find()).toBeUndefined();
    } finally { await store.close(); }
  });
});

describe('a synced page about root-scoped assets', () => {
  it('is stored without access settings, and an asset with settings keeps its members', async () => {
    const store = new OxigraphStore();
    try {
      const [own, other] = [`did:dkg:31337/${OWN.toLowerCase()}/1`, `did:dkg:31337/${OTHER.toLowerCase()}/2`];
      const stored = [q(own, 'rootEntity', 'urn:member:1'), q(own, 'accessPolicy', '"ownerOnly"')];
      await store.insert(stored);
      const rows = (asset: string) => [q(asset, 'status', '"confirmed"'), q(asset, 'rootEntity', 'urn:member:2')];

      const node = {
        store, localAgents: new Map(), node: { peerId: 'own-peer' }, oversizeTombstoneLog: { record: vi.fn() }, invalidateListContextGraphsCache: vi.fn(),
      };
      await (DKGAgentBase.prototype as unknown as { insertSyncedQuadsAndInvalidateListCache(quads: Quad[]): Promise<void> })
        .insertSyncedQuadsAndInvalidateListCache.call(node, [own, other].flatMap((asset) => (
          [...rows(asset), q(asset, 'accessPolicy', '"public"'), q(asset, 'allowedPeer', '"other-peer"')]
        )));

      const found = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${META}> { ?s ?p ?o } }`);
      const now = found.type === 'bindings' ? found.bindings.map(({ s, p, o }) => `${s} ${p} ${o}`) : [];
      expect(new Set(now)).toEqual(new Set([...stored, rows(own)[0]!, ...rows(other)].map(({ subject, predicate, object }) => `${subject} ${predicate} ${object}`)));
    } finally { await store.close(); }
  });
});
