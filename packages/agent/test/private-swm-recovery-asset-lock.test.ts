// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { resolveKnowledgeAssetWorkspaceHead, swmKaWriteLockKey, withKeyedLocks } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { createSwmRecoveryMutationRuntimeV1 } from '../src/sync/requester/swm-recovery-apply.js';
import { CG, DKG, recoverySession, shareOf, shownShare, type RecoveryShare } from './_helpers/private-recovery.js';

afterEach(() => { vi.restoreAllMocks(); });

const headOf = ({ ual }: RecoveryShare) => `${ual}#dkg-swm-head`;
const rowsOf = async (store: OxigraphStore, { metaGraph }: RecoveryShare) => {
  const read = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${metaGraph}> { ?s ?p ?o } }`);
  return read.type === 'bindings' ? read.bindings.map(row => [row['s'], row['p'], row['o']].join(' ')).sort() : [];
};
const setTime = async (store: OxigraphStore, { stored }: RecoveryShare, year: string) => {
  const rows = stored.filter(({ predicate }) => predicate === `${DKG}publishedAt`);
  await store.delete(rows);
  await store.insert(rows.map(row => ({ ...row, object: row.object.replace('2026', year) })));
};

describe.each([['the root graph', undefined], ['a sub-graph', 'reports']])('the rows of an asset in a private recovery, in %s', (_where, sub) => {
  const recover = (store: OxigraphStore, served: RecoveryShare, writeLocks = new Map<string, Promise<void>>()) =>
    recoverySession(store, [served], sub, { writeLocks }).recoverPrivateTarget({ remotePeerId: 'peer-source', contextGraphId: CG });

  /** A live share that waits for the asset's lock, and lands as soon as the recovery lets go of it. */
  function landLiveShare(store: OxigraphStore, share: RecoveryShare, writeLocks: Map<string, Promise<void>>) {
    let landing: Promise<void> | undefined;
    let landed = false;
    const [remove, insert] = [store.deleteByPattern.bind(store), store.insert.bind(store)];
    const land = () => withKeyedLocks(writeLocks, [swmKaWriteLockKey(CG, sub, share.ual)], async () => {
      landed = true;
      await store.dropGraph(share.swm);
      await remove({ graph: share.metaGraph, subject: headOf(share) });
      await insert(share.stored);
    });
    vi.spyOn(store, 'deleteByPatternWithoutCount').mockImplementation(async (pattern, ...rest) => {
      if (pattern.subject === headOf(share)) landing ??= land();
      await remove(pattern, ...rest);
    });
    vi.spyOn(store, 'insert').mockImplementation(async (quads: Quad[], ...rest) => {
      await new Promise(resolve => { setImmediate(resolve); });
      if (landed) await landing;
      return insert(quads, ...rest);
    });
    return async () => { expect(landing).toBeDefined(); await landing; };
  }

  it.each([
    ['a new asset', () => []],
    ['an asset that is here without its head', (theirs: RecoveryShare) => theirs.stored.filter(({ graph }) => graph === theirs.swm)],
  ])('go in before a live share can land: %s', async (_name, before) => {
    const [store, writeLocks] = [new OxigraphStore(), new Map<string, Promise<void>>()];
    const theirs = await shareOf(1, 'theirs', sub);
    const live = await shareOf(1, 'live', sub, '2026-12-28T00:00:00Z');
    await store.insert(before(theirs));
    const landed = landLiveShare(store, live, writeLocks);
    await recover(store, theirs, writeLocks);
    await landed();
    expect(await shownShare(store, live)).toEqual(['live 1', 'live-1']);
    await store.close();
  });

  it('go on naming the operation under which this node has the same content', async () => {
    const [store, next] = [new OxigraphStore(), new OxigraphStore()];
    const theirs = await shareOf(1, 'theirs', sub);
    const ownId = (term: string) => term.replace('theirs-1', 'own-1');
    const own = (await shareOf(1, 'theirs', sub, '2026-12-20T00:00:00Z')).stored.map(row => ({ ...row, subject: ownId(row.subject), object: ownId(row.object) }));
    await store.insert(own);
    for (let round = 0; round < 2; round += 1) {
      const writes = [vi.spyOn(store, 'insert'), vi.spyOn(store, 'deleteByPattern'), vi.spyOn(store, 'deleteByPatternWithoutCount')];
      expect(await recover(store, theirs)).toMatchObject({ completed: true, alreadyHeldGraphs: 1 });
      if (round === 1) for (const write of writes) expect(write).not.toHaveBeenCalled();
      vi.restoreAllMocks();
      // A queued publish asks for its operation in the head as it is resolved here.
      const head = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal: theirs.ual, subGraphName: sub });
      expect(head?.shareOperationIds).toEqual(['own-1']);
    }
    // A node that asks this one for the asset gets a head with its operation.
    const read = await store.query(`SELECT ?s ?p ?o WHERE { GRAPH <${theirs.metaGraph}> { ?s ?p ?o } }`);
    const meta = read.type === 'bindings' ? read.bindings.map(row => ({ subject: row['s']!, predicate: row['p']!, object: row['o']!, graph: theirs.metaGraph })) : [];
    expect(await recover(next, { ...theirs, meta })).toMatchObject({ completed: true, replacedGraphs: 1 });
    expect(await shownShare(next, theirs)).toEqual(['theirs 1', 'own-1']);
    await Promise.all([store.close(), next.close()]);
  });

  it.each([['a new asset', false], ['an asset that was here', true]])('do not come back without content when the clean-up removes %s before the end of the round', async (_name, held) => {
    const [store, writeLocks] = [new OxigraphStore(), new Map<string, Promise<void>>()];
    const theirs = await shareOf(1, 'theirs', sub);
    if (held) await store.insert(theirs.stored);
    const mutation = createSwmRecoveryMutationRuntimeV1({ store, recordDrops: () => undefined, invalidateListContextGraphsCache: () => undefined });
    let cleaned = false;
    const session = recoverySession(store, [theirs], sub, { writeLocks, recoveryMutation: { ...mutation, ensureContextGraph: async (id) => {
      await mutation.ensureContextGraph(id);
      if (cleaned || (await shownShare(store, theirs)).length === 0) return;
      cleaned = true;
      await withKeyedLocks(writeLocks, [swmKaWriteLockKey(CG, sub, theirs.ual)], async () => {
        await store.dropGraph(theirs.swm);
        for (const subject of new Set(theirs.meta.map(row => row.subject))) await store.deleteByPattern({ graph: theirs.metaGraph, subject });
      });
    } } });
    expect(await session.recoverPrivateTarget({ remotePeerId: 'peer-source', contextGraphId: CG })).toMatchObject({ completed: true, alreadyHeldGraphs: 0, leftForPublish: 1 });
    expect(cleaned).toBe(true);
    expect(await rowsOf(store, theirs)).toEqual([]);
    expect(await recover(store, theirs, writeLocks)).toMatchObject({ completed: true, leftForPublish: 0 });
    expect(await shownShare(store, theirs)).toEqual(['theirs 1', 'theirs-1']);
    await store.close();
  });

  it.each([['a new asset', false], ['an asset that was here', true]])('leave no record beside the missing content when the clean-up removes %s before the end of the round', async (_name, held) => {
    const [store, writeLocks] = [new OxigraphStore(), new Map<string, Promise<void>>()];
    const theirs = await shareOf(1, 'theirs', sub);
    if (held) await store.insert(theirs.stored);
    const mutation = createSwmRecoveryMutationRuntimeV1({ store, recordDrops: () => undefined, invalidateListContextGraphsCache: () => undefined });
    let cleaned = false;
    const session = recoverySession(store, [theirs], sub, { writeLocks, recoveryMutation: { ...mutation, ensureContextGraph: async (id) => {
      await mutation.ensureContextGraph(id);
      if (cleaned || (await shownShare(store, theirs)).length === 0) return;
      cleaned = true;
      await withKeyedLocks(writeLocks, [swmKaWriteLockKey(CG, sub, theirs.ual)], async () => {
        await store.dropGraph(theirs.swm);
        for (const subject of new Set(theirs.meta.map(row => row.subject))) await store.deleteByPattern({ graph: theirs.metaGraph, subject });
      });
    } } });
    expect(await session.recoverPrivateTarget({ remotePeerId: 'peer-source', contextGraphId: CG })).toMatchObject({ completed: true });
    expect(cleaned).toBe(true);
    expect(await rowsOf(store, theirs)).toEqual([]);
    await store.close();
  });

  it('are written once, and not again while they are all here', async () => {
    const store = new OxigraphStore();
    const theirs = await shareOf(1, 'theirs', sub, '2026-12-27T00:00:00.120Z');
    await recover(store, theirs);
    const held = await rowsOf(store, theirs);
    expect(held).toHaveLength(theirs.meta.length);
    const writes = (['insert', 'deleteByPattern', 'deleteByPatternWithoutCount', 'replaceGraph', 'update'] as const).map(name => vi.spyOn(store, name));
    expect(await recover(store, theirs)).toMatchObject({ completed: true, alreadyHeldGraphs: 1 });
    for (const write of writes) expect(write).not.toHaveBeenCalled();
    expect(await rowsOf(store, theirs)).toEqual(held);
    await store.close();
  });

  it.each([
    ['one is missing', async (store: OxigraphStore, { stored }: RecoveryShare) => { await store.delete(stored.filter(({ predicate }) => predicate === `${DKG}publisherPeerId`)); }],
    ['one has another value', async (store: OxigraphStore, { stored }: RecoveryShare) => {
      const rows = stored.filter(({ predicate }) => predicate === `${DKG}publisherPeerId`);
      await store.delete(rows);
      await store.insert(rows.map(row => ({ ...row, object: '"peer-other"' })));
    }],
    ['the operation has a later time', (store: OxigraphStore, share: RecoveryShare) => setTime(store, share, '2027')],
  ])('are written again when %s', async (_name, change) => {
    const store = new OxigraphStore();
    const theirs = await shareOf(1, 'theirs', sub);
    await recover(store, theirs);
    const held = await rowsOf(store, theirs);
    await change(store, theirs);
    expect(await rowsOf(store, theirs)).not.toEqual(held);
    await recover(store, theirs);
    expect(await rowsOf(store, theirs)).toEqual(held);
    await store.close();
  });

  it('keep an earlier time that the operation has here, without another write', async () => {
    const store = new OxigraphStore();
    const theirs = await shareOf(1, 'theirs', sub);
    await recover(store, theirs);
    await setTime(store, theirs, '2025');
    const held = await rowsOf(store, theirs);
    const insert = vi.spyOn(store, 'insert');
    await recover(store, theirs);
    expect(insert.mock.calls.flatMap(([quads]) => quads).filter(({ graph }) => graph === theirs.metaGraph)).toEqual([]);
    expect(await rowsOf(store, theirs)).toEqual(held);
    await store.close();
  });
});
