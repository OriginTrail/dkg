// SPDX-License-Identifier: Apache-2.0
/** What a node stores of a synced page of metadata that is about its own assets. */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  assertionLifecycleUri, contextGraphAssertionUri, contextGraphDataUri, contextGraphMetaUri,
} from '@origintrail-official/dkg-core';
import { assertionLifecycleWriteLockKey, withKeyedLocks } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { insertKeepingOwnAssetRecords } from '../src/sync/own-asset-records.js';

const CG = '0x8ba1f109551bD432803012645Ac136ddd64DBA72/records';
const META = contextGraphMetaUri(CG);
const OWN = '0x19E7E376E7C213B7E7e7e46cc70A5dD086DAff2A';
const OTHER = '0xF39fd6e51aad88F6F4ce6aB8827279cffFb92266';
const DKG = 'http://dkg.io/ontology/';
const q = (subject: string, name: string, object: string, graph = META): Quad => ({ subject, predicate: `${DKG}${name}`, object, graph });

describe('insertKeepingOwnAssetRecords', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });
  const nodeWith = async (...rows: Quad[]) => {
    const store = new OxigraphStore();
    stores.push(store);
    if (rows.length > 0) await store.insert(rows);
    return store;
  };
  /** Take in a page, and return the rows that were stored. */
  const take = (store: OxigraphStore, page: Quad[], { own = [OWN], locks = new Map(), insert = quads => store.insert(quads) }: {
    own?: Array<string | undefined>; locks?: Map<string, Promise<void>>; insert?: (quads: Quad[]) => Promise<void>;
  } = {}) => {
    const insertRows = async (quads: Quad[]) => { await insert(quads); return quads; };
    return insertKeepingOwnAssetRecords({ store, writeLocks: locks, ownAuthors: () => own }, page, insertRows, insertRows);
  };
  const isSame = (rows: Quad[], expected: Quad[]) => {
    expect(rows).toHaveLength(expected.length);
    expect(rows).toEqual(expect.arrayContaining(expected));
  };
  /** What a member serves of one asset: the record, an event of it, and its seal. */
  const served = (author: string, subGraphName?: string, name = 'report') => {
    const record = assertionLifecycleUri(CG, author, name, subGraphName);
    return {
      record: [q(record, 'state', '"promoted"'), q(record, 'memoryLayer', '"SWM"'), q(record, 'swmCurrentAssertion', '"ab"')],
      event: [q(`${record}/event/op-1`, 'shareOperationId', '"op-1"')],
      seal: [q(contextGraphAssertionUri(CG, author, name, subGraphName), 'assertionMerkleRoot', '"ab"')],
    };
  };
  const all = (asset: ReturnType<typeof served>) => [...asset.record, ...asset.event, ...asset.seal];
  const draft = (author: string, subGraphName?: string, name = 'report') => {
    const record = assertionLifecycleUri(CG, author, name, subGraphName);
    return [q(record, 'state', '"created"'), q(record, 'memoryLayer', '"WM"')];
  };
  const rowsOf = async (store: OxigraphStore, name: string, subject = assertionLifecycleUri(CG, OWN, 'report')) => {
    const result = await store.query(`SELECT ?o WHERE { GRAPH <${META}> { <${subject}> <${DKG}${name}> ?o } }`);
    return result.type === 'bindings' ? result.bindings.map(row => row['o']).sort() : [];
  };

  it.each([undefined, 'reports'])('leaves out what this node has a record of (sub-graph: %s)', async (subGraphName) => {
    const asset = served(OWN, subGraphName);
    expect(await take(await nodeWith(...draft(OWN, subGraphName)), all(asset))).toEqual([]);
    // An address is the same address in any case.
    expect(await take(await nodeWith(...draft(OWN, subGraphName)), all(asset), { own: [OWN.toLowerCase()] })).toEqual([]);
  });

  it('leaves out what is about a discarded asset, which is in no layer', async () => {
    const node = await nodeWith(q(assertionLifecycleUri(CG, OWN, 'report'), 'state', '"discarded"'));
    expect(await take(node, all(served(OWN)))).toEqual([]);
    expect(await take(node, served(OWN).seal)).toEqual([]);
  });

  it('takes the records of other authors, and of its own assets that it has no record of', async () => {
    const node = await nodeWith(...draft(OWN), ...draft(OTHER));
    isSame(await take(node, all(served(OTHER))), all(served(OTHER)));
    const lost = all(served(OWN, undefined, 'lost'));
    isSame(await take(node, [...all(served(OWN)), ...lost]), lost);
    // The same name in a sub-graph is another asset.
    isSame(await take(node, all(served(OWN, 'reports'))), all(served(OWN, 'reports')));
  });

  it('takes the seal of an asset that it is getting back when a page ended before it', async () => {
    const { record, seal } = served(OWN);
    const restoring = await nodeWith();
    isSame(await take(restoring, record), record);
    expect(await take(restoring, seal)).toEqual(seal);
    // A seal that is held already is not joined by another one.
    expect(await take(restoring, seal)).toEqual([]);
    // A draft without a seal is not sealed by a member.
    expect(await take(await nodeWith(...draft(OWN)), seal)).toEqual([]);
  });

  it('completes a record at the next sync, wherever the write of it was cut short', async () => {
    const rest = [q(contextGraphDataUri(CG), 'accessPolicy', '"public"')];
    const page = [...rest, ...all(served(OWN))];
    // The store takes this part of a batch, then goes away.
    for (const part of [0, 0.5]) {
      let cut = 0;
      for (let whole = false; !whole; cut++) {
        const node = await nodeWith();
        let writes = 0;
        const insert = async (quads: Quad[]) => {
          if (writes++ < cut) return node.insert(quads);
          await node.insert(quads.slice(0, Math.ceil(quads.length * part)));
          throw new Error('the store went away');
        };
        whole = await take(node, page, { insert }).then(() => true, () => false);
        await take(node, page);
        for (const { subject, predicate, object } of page) {
          expect(await rowsOf(node, predicate.slice(DKG.length), subject), `cut at write ${cut}`).toEqual([object]);
        }
      }
      // The other rows, the record without its place, and the place.
      expect(cut).toBe(4);
    }
  });

  it('does not complete what is left of a record with another one', async () => {
    const record = assertionLifecycleUri(CG, OWN, 'report');
    for (const [name, left] of [['swmCurrentAssertion', '"cd"'], ['state', '"created"'], ['memoryLayer', '"WM"']] as const) {
      const node = await nodeWith(q(record, name, left));
      expect(await take(node, all(served(OWN))), name).toEqual([]);
      expect(await rowsOf(node, name)).toEqual([left]);
    }
    for (const [name, left] of [['swmCurrentAssertion', '"ab"'], ['state', '"promoted"'], ['memoryLayer', '"SWM"']] as const) {
      isSame(await take(await nodeWith(q(record, name, left)), all(served(OWN))), all(served(OWN)));
    }
  });

  it.each(['the whole record', 'its seal only'])('leaves the name to its author, who creates the asset while a page with %s comes in', async (what) => {
    const page = what === 'its seal only' ? served(OWN).seal : all(served(OWN));
    const node = await nodeWith();
    const locks = new Map<string, Promise<void>>();
    let taking!: Promise<Quad[]>;
    await withKeyedLocks(locks, [assertionLifecycleWriteLockKey(CG, 'report', OWN)], async () => {
      const query = vi.spyOn(node, 'query');
      taking = take(node, page, { locks });
      await vi.waitFor(() => expect(query).toHaveBeenCalledOnce());
      await query.mock.results[0]!.value;
      // It waits, however much time the author takes.
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(query).toHaveBeenCalledOnce();
      await node.insert(draft(OWN));
    });
    expect(await taking).toEqual([]);
    expect(await rowsOf(node, 'state')).toEqual(['"created"']);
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
    expect(await take(node, rest, { own: [OWN, undefined] })).toBe(rest);
    expect(query).not.toHaveBeenCalled();
    expect(await take(node, [...rest, ...all(served(OWN))])).toEqual(rest);
  });

  it('does not ask who its authors are for a page without records', async () => {
    const node = await nodeWith();
    const ownAuthors = vi.fn(() => [OWN]);
    const insert = async (quads: Quad[]) => quads;
    const page = [q(contextGraphDataUri(CG), 'accessPolicy', '"public"'), q('urn:row', 'state', '"promoted"')];
    await insertKeepingOwnAssetRecords({ store: node, writeLocks: new Map(), ownAuthors }, page, insert, insert);
    expect(ownAuthors).not.toHaveBeenCalled();
    await insertKeepingOwnAssetRecords({ store: node, writeLocks: new Map(), ownAuthors }, all(served(OTHER)), insert, insert);
    expect(ownAuthors).toHaveBeenCalledOnce();
  });

  it('reads the records of a large page in groups, and only the missing ones again', async () => {
    const names = Array.from({ length: 300 }, (_, index) => `report-${index}`);
    const node = await nodeWith(...names.slice(0, 299).flatMap(name => draft(OWN, undefined, name)));
    const query = vi.spyOn(node, 'query');
    const page = names.flatMap(name => served(OWN, undefined, name).record);
    isSame(await take(node, page), served(OWN, undefined, 'report-299').record);
    expect(query).toHaveBeenCalledTimes(4);
  });
});
