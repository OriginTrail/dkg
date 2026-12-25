// SPDX-License-Identifier: Apache-2.0
/**
 * What happens to the name of an asset when its share expires. The clean-up of
 * shared memory removes the share and leaves the author's lifecycle record,
 * which used to refuse every later change of the name.
 *
 * Hermetic: the real agent facade, publisher and clean-up over an in-memory
 * store, with a chain stub. Only the clock moves.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MemoryLayer, contextGraphSharedMemoryMetaUri, createOperationContext, createGraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { KA_VM_BROADCAST_TX, KA_VM_INCLUSION, KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { makeSwmSyncHarness } from './_helpers/swm-sync-harness.js';
import {
  AUTHOR, CG, DAY, DKG, META, NAME, START, int, openNamedShareNode, q, serveMetadata, type NamedShareNode as Node, type Seal,
} from './_helpers/named-share-node.js';

describe('the name of an expired share', () => {
  const stores: OxigraphStore[] = [];
  beforeEach(() => { vi.useFakeTimers({ toFake: ['Date'], now: START }); });
  afterEach(async () => {
    vi.useRealTimers();
    await Promise.all(stores.splice(0).map(store => store.close()));
  });
  const later = (days: number) => vi.setSystemTime(Date.now() + days * DAY);

  const open = async (subGraphName?: string) => {
    const node = await openNamedShareNode(subGraphName);
    stores.push(node.store);
    return node;
  };

  it.each([undefined, 'reports'])('can be used again (sub-graph: %s)', async (subGraphName) => {
    const node = await open(subGraphName);
    await node.create();
    const first = await node.share('first');
    later(31);
    await expect(node.expire()).resolves.toBe(1);

    await node.create();
    const second = await node.share('second');

    expect(second.kaUal).toBe(first.kaUal);
    expect(second.assertionVersion).toBe('1');
    expect(await node.rows(node.layerGraph(second, MemoryLayer.SharedWorkingMemory))).toEqual(['urn:text "second"']);
    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
  });

  it('is not freed before the share expires, nor on a node where nothing expires', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    const shared = await node.record();
    later(29);
    await expect(node.expire()).resolves.toBe(0);
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(false);

    node.agent.config.sharedMemoryTtlMs = 0;
    later(300);
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(false);
    expect(await node.record()).toEqual(shared);
  });

  it('is freed by a discard, which has nothing else left to do', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    later(31);
    await node.expire();

    await node.agent.assertion.discard(CG, NAME, node.opts);

    const history = await node.history();
    expect(history).toMatchObject({ state: 'discarded' });
    expect(history.events.at(-1)).toMatchObject({ type: 'discarded', fromLayer: 'SWM' });
    await node.create();
    expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM' });
  });

  it('is freed by a reopening of the share, which says that the share has expired', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    later(31);
    await node.expire();

    await expect(node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts)).rejects.toMatchObject({
      code: 'PULL_FROM_EMPTY_SOURCE', message: expect.stringContaining('has expired'),
    });
    await node.create();
    await node.share('second');
  });

  it('goes back to the published version when the share of a newer one expires', async () => {
    const node = await open();
    await node.create();
    const one = await node.share('one');
    await node.publish(one);
    const published = await node.record();
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const two = await node.share('two');
    expect(two.assertionVersion).toBe('2');
    later(31);
    await expect(node.expire()).resolves.toBe(1);

    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(true);

    expect(await node.history()).toMatchObject({
      state: 'published', memoryLayer: 'VM', status: 'vm-confirmed', publishedUal: one.kaUal, assertionGraph: node.layerGraph(one, MemoryLayer.VerifiableMemory),
    });
    const has = (rows: string[], predicate: string) => rows.filter(row => row.startsWith(`${predicate} `));
    for (const predicate of [
      'state', 'memoryLayer', 'assertionGraph', 'assertionVersion', 'publishedUal', 'vmCurrentAssertion', 'kaId', 'reservedUal', 'swmShareComplete',
    ]) {
      expect(has(await node.record(), predicate), predicate).toEqual(has(published, predicate));
    }
    // A new draft of it is the next version, whether it starts empty or from the published one.
    await node.create();
    await node.write('two, from scratch');
    expect((await node.finalize()).assertionVersion).toBe('2');
    await node.agent.assertion.discard(CG, NAME, node.opts);
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    const again = await node.share('two, again');
    expect(again.assertionVersion).toBe('2');
    expect(await node.rows(node.layerGraph(again, MemoryLayer.SharedWorkingMemory)))
      .toEqual(['urn:text "one"', 'urn:text "two, again"']);
  });

  /** `share` again after the expiry: it fails, and removes the completion marker on the way. */
  const shareAgain = async (node: Node) => {
    await expect(node.publisher.assertionPromote(CG, NAME, AUTHOR, node.opts)).rejects.toThrow();
    expect(await node.publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(false);
  };

  const firstVersion = async (node: Node) => {
    await node.create();
    return node.share('one');
  };
  const newerThanPublished = async (node: Node) => {
    const one = await firstVersion(node);
    await node.publish(one);
    await node.agent.assertion.pullFrom(CG, NAME, 'vm', node.opts);
    await node.share('two');
    return one;
  };
  it.each([
    { what: 'the first version', arrange: firstVersion, next: '1' },
    { what: 'a newer version than the published one', arrange: newerThanPublished, next: '2' },
  ])('is usable wherever its release was cut short: $what', async ({ arrange, next }) => {
    for (const { again, oneStep } of [{ again: false, oneStep: true }, { again: true, oneStep: true }, { again: true, oneStep: false }]) {
      let released = false;
      for (let cut = 1; !released; cut++) {
        const node = await open();
        const first = await arrange(node);
        later(31);
        await node.expire();
        if (again) await shareAgain(node);
        // A store may not be able to replace the record in one step.
        if (!oneStep) Object.assign(node.store, { replaceSubject: undefined });
        let writes = 0;
        const names = ['insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount', 'dropGraph', ...(oneStep ? ['replaceSubject'] : [])];
        const spies = (names as Array<'insert'>).map((name) => {
          const original = (node.store[name] as (...args: unknown[]) => Promise<void>).bind(node.store);
          return vi.spyOn(node.store, name).mockImplementation(async (...args) => {
            if (++writes === cut) throw new Error('the store went away');
            return original(...args);
          });
        });
        released = await node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts).catch(() => false);
        for (const spy of spies) spy.mockRestore();
        if (released) expect(writes).toBeGreaterThan(3);

        const place = `write ${cut}, one step: ${oneStep}`;
        await node.create();
        const seal = await node.share('next');
        expect(seal, place).toMatchObject({ kaUal: first.kaUal, assertionVersion: next });
        expect(await node.history(), place).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
      }
    }
  });

  it.each([
    { what: 'the first version', arrange: firstVersion },
    { what: 'a newer version than the published one', arrange: newerThanPublished },
  ])('keeps its new share when a member still serves the expired one: $what', async ({ arrange }) => {
    const node = await open();
    await arrange(node);
    const rows = async (part: string) => {
      const result = await node.store.query(`SELECT ?s ?p ?o ?g WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?g), "${part}")) }`);
      return result.type === 'bindings' ? result.bindings.map(row => q(row['s']!, row['p']!, row['o']!, row['g']!)) : [];
    };
    const [meta, data] = [await rows('/_shared_memory_meta'), await rows('/_shared_memory_snapshots/')];
    later(31);
    await node.expire();
    await node.create();
    const second = await node.share('new content');
    const head = await rows('/_shared_memory_meta');
    const content = node.layerGraph(second, MemoryLayer.SharedWorkingMemory);

    const summary = await makeSwmSyncHarness({
      ctx: createOperationContext('sync'), contextGraphId: CG, store: node.store, served: { meta, payload: [], digest: 'unused' } as never,
      ownPeerId: node.agent.peerId, verifiedDataOverride: [],
      fetchPage: async ({ phase }, page) => phase === 'data' ? { ...page, quads: data, nextOffset: data.length } : page,
    }).run();

    expect(summary).toMatchObject({ alreadyHeldAssets: 1, insertedTriples: 0 });
    expect(await rows('/_shared_memory_meta')).toEqual(head);
    // The clean-up removes a graph with the operation that its head names, and that is not the expired one.
    await expect(node.expire()).resolves.toBe(0);
    expect(await node.rows(content)).toContain('urn:text "new content"');
    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
    later(31);
    await expect(node.expire()).resolves.toBe(1);
    expect(await node.rows(content)).toEqual([]);
  });

  it('is left with the same record by a store that cannot replace it in one step', async () => {
    const records = [];
    for (const oneStep of [true, false]) {
      const node = await open();
      await newerThanPublished(node);
      later(31);
      await node.expire();
      if (!oneStep) Object.assign(node.store, { replaceSubject: undefined });
      await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(true);
      records.push(await node.record());
    }
    expect(records[0]).toContain('state "published"');
    expect(records[1]).toEqual(records[0]);
  });

  it('is freed after the expired share was tried again', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    later(31);
    await node.expire();
    await shareAgain(node);

    await node.create();
    await node.share('second');
  });

  it('is freed when the asset had private content only, if its share was completed', async () => {
    for (const completed of [true, false]) {
      const node = await open();
      await node.create();
      await node.sharePrivate('first');
      later(31);
      await node.expire();
      if (!completed) await node.publisher.clearSwmShareComplete(CG, NAME, AUTHOR);
      await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(completed);
    }
  });

  it.each([true, false])('does not bring back private content of the expired share (with public content: %s)', async (withPublic) => {
    const node = await open();
    await node.create();
    if (withPublic) await node.write('first');
    const first = await node.sharePrivate('old secret');
    const privateGraph = node.publisher.privateStore.knowledgeAssetPrivateGraphUri(CG, createGraphKnowledgeAssetScope(first.kaUal, '1'));
    expect(await node.rows(privateGraph)).toEqual(['urn:secret "old secret"']);
    later(31);
    await node.expire();

    await node.create();
    const second = await node.share('second');

    expect(second).toMatchObject({ kaUal: first.kaUal, assertionVersion: '1', privateTripleCount: 0 });
    expect(await node.rows(privateGraph)).toEqual([]);
    expect(await node.history()).toMatchObject({ state: 'promoted', memoryLayer: 'SWM' });
  });

  it('is not freed when private content only is shared again after it expired, until that share expires', async () => {
    const node = await open();
    await node.create();
    await node.sharePrivate('first');
    later(31);
    await node.expire();

    await node.publisher.assertionPromote(CG, NAME, AUTHOR, node.opts);

    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(false);
    await node.expire();
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(true);
  });

  describe('stays taken when', () => {
    const jobOf = (node: Node, seal: Seal) => kaVmPublishRequest({
      contextGraphId: CG, name: NAME, kaUal: seal.kaUal, reservedUal: seal.kaUal, assertionVersion: seal.assertionVersion,
    });
    const swmMeta = contextGraphSharedMemoryMetaUri(CG);
    const confirmed = (seal: Seal, root: string) => [
      q(seal.kaUal, `${DKG}status`, '"confirmed"', META), q(seal.kaUal, `${DKG}assertionVersion`, int(1), META),
      q(seal.kaUal, `${DKG}merkleRoot`, `"${root.repeat(32)}"`, META),
    ];
    const cases: Array<[string, (node: Node, seal: Seal) => Promise<unknown>]> = [
      ['the share is younger than the time limit', async node => { node.agent.config.sharedMemoryTtlMs = 60 * DAY; }],
      ['the record names two layers', node => node.store.insert([q(node.lifecycle, `${DKG}memoryLayer`, '"WM"', META)])],
      ['shared memory still has a head for the asset', (node, seal) => node.store.insert([
        q(`${seal.kaUal}#dkg-swm-head`, `${DKG}shareOperationId`, '"op"', swmMeta)])],
      ['shared memory still has an operation for the asset', (node, seal) => node.store.insert([
        q('urn:operation', `${DKG}kaUal`, seal.kaUal, swmMeta)])],
      ['shared memory still has the data', (node, seal) => node.store.insert([
        q('urn:report', 'urn:text', '"first"', node.layerGraph(seal, MemoryLayer.SharedWorkingMemory))])],
      ['a draft is left', (node, seal) => node.store.insert([
        q('urn:report', 'urn:text', '"draft"', node.layerGraph(seal, MemoryLayer.WorkingMemory))])],
      ['a private draft is left', node => node.publisher.privateStore.storeKnowledgeAssetPrivateDraftTriples(
        CG, AUTHOR, NAME, [q('urn:report', 'urn:secret', '"draft"')])],
      ['a version is confirmed that the record does not name', (node, seal) => node.store.insert(confirmed(seal, 'ab'))],
      ['another version is confirmed than the record names', (node, seal) => node.store.insert([
        ...confirmed(seal, 'ab'), q(node.lifecycle, `${DKG}vmCurrentAssertion`, `"${'cd'.repeat(32)}"`, META)])],
      ['the record names two published versions', (node, seal) => node.store.insert([
        ...confirmed(seal, 'ab'), ...['ab', 'cd'].map(root => q(node.lifecycle, `${DKG}vmCurrentAssertion`, `"${root.repeat(32)}"`, META))])],
      ['a share of it is unfinished', async (node) => {
        Object.assign(node.publisher, { promoteOwnershipReader: async () => ({ jobId: 'share-1' }) });
      }],
      ['a publish of it is queued', (node, seal) => new TripleStoreAsyncLiftPublisher(node.store).enqueueKnowledgeAssetVmPublish(
        { ...jobOf(node, seal), agentAddress: AUTHOR })],
      ['a publish of it is queued for the default agent', (node, seal) => new TripleStoreAsyncLiftPublisher(node.store)
        .enqueueKnowledgeAssetVmPublish(jobOf(node, seal))],
      ['the transaction of a failed publish is unaccounted for', async (node, seal) => {
        const queue = new TripleStoreAsyncLiftPublisher(node.store);
        const id = await queue.enqueueKnowledgeAssetVmPublish({ ...jobOf(node, seal), agentAddress: AUTHOR });
        await queue.claimNext('wallet-1');
        await queue.update(id, 'validated', { validation: KA_VM_VALIDATION });
        await queue.update(id, 'broadcast', { broadcast: KA_VM_BROADCAST_TX });
        await queue.update(id, 'included', { broadcast: KA_VM_BROADCAST_TX, inclusion: KA_VM_INCLUSION });
        await queue.recordPublishFailure(id, {
          error: new Error('on-chain confirmation mismatch'), failedFromState: 'included', errorPayloadRef: 'urn:error' });
      }],
      ['the time of the share cannot be read', async node => {
        await node.store.deleteByPattern({ graph: META, subject: node.lifecycle, predicate: `${DKG}promoteOperationIntent` });
        await node.store.insert([q(node.lifecycle, `${DKG}promoteOperationIntent`, '"{}"', META)]);
      }],
    ];
    it.each(cases)('%s', async (_, arrange) => {
      const node = await open();
      await node.create();
      const seal = await node.share('first');
      later(31);
      await node.expire();
      await arrange(node, seal);
      const before = await node.rows(META);

      await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(false);
      await expect(node.create()).rejects.toThrow();

      expect(await node.rows(META)).toEqual(before);
    });
  });

  it('stays taken while a publish of it runs', async () => {
    const node = await open();
    await node.create();
    await node.share('first');
    later(31);
    await node.expire();
    const during: boolean[] = [];
    Object.assign(node.agent, {
      admitConfirmedCatalogPublicationV1: () => false,
      resolveFinalizedAssertionPublishAuthor: async () => AUTHOR,
    });
    const query = node.store.query.bind(node.store);
    vi.spyOn(node.store, 'query').mockImplementation(async (sparql, options) => {
      if (options?.source === 'agent.vmPublish.seal') during.push(await node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts));
      return query(sparql, options);
    });

    await expect(node.agent.publishFromFinalizedAssertion(CG, NAME)).rejects.toThrow('No quads in shared memory');

    expect(during).toEqual([false]);
    await expect(node.agent.assertion.releaseExpiredShare(CG, NAME, node.opts)).resolves.toBe(true);
  });

  it.each(['expired', 'reopened'])('survives a sync with a member that kept the old record (%s share)', async (how) => {
    const node = await open();
    const member = new OxigraphStore();
    stores.push(member);
    await node.create();
    await node.share('first');
    await member.insert(await serveMetadata(node.store));
    if (how === 'expired') {
      later(31);
      await node.expire();
      await node.create();
    } else {
      await node.agent.assertion.pullFrom(CG, NAME, 'swm', node.opts);
    }

    await node.agent.insertSyncedQuadsAndInvalidateListCache(await serveMetadata(member));

    expect(await node.history()).toMatchObject({ state: 'created', memoryLayer: 'WM' });
    const second = await node.share('second');
    expect(await node.rows(node.layerGraph(second, MemoryLayer.SharedWorkingMemory))).toContain('urn:text "second"');
    expect((await node.record()).filter(row => /^(state|memoryLayer) /.test(row))).toEqual(['memoryLayer "SWM"', 'state "promoted"']);
  });
});
