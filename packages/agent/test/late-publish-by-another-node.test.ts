// SPDX-License-Identifier: Apache-2.0
/**
 * Another node publishes the asset while a transaction of this node for the same version is not settled. The version is
 * here before this node knows how its own transaction or publish ends. Without either: own-asset-published-elsewhere.
 */
import { createRpcTimeoutError } from '@origintrail-official/dkg-chain';
import {
  ASSERTION_PUBLISH_RECEIPT_PREDICATES, contextGraphAssertionUri, createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, MemoryLayer,
  type ContextGraphIdV1, type EvmAddressV1, type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import { assertionLifecycleWriteLockKey } from '@origintrail-official/dkg-publisher';
import { GraphManager, PrivateContentStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AssertionFinalizeResult } from '../src/assertion-finalize-types.js';
import type { DKGAgent } from '../src/dkg-agent.js';
import { expiredInventoryRowsV1 } from '../src/internal/expired-inventory-row.js';
import { isAnyPublishOpen } from '../src/internal/open-publish-wait.js';
import { keepTransaction, readRecords } from '../src/late-publish-store.js';
import { hasOpenPublish, isPublishOpen, settleBeforeReplacing, settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { storeKnowledgeAssetThroughSync } from './_helpers/synced-knowledge-asset.js';
import { timerTurn } from './_helpers/timer-turn.js';
import { MINUTE, RECORDS, WAIT_MS, contextGraphId, latePublishFixture, name, replacedBy, txHash, wallet } from './_helpers/late-publish.js';

describe('a version that another node publishes while this node waits for its own transaction', () => {
  const late = latePublishFixture();
  const {
    later, records, META, ownSettings, seal, sealAndShare, reopen, edit, reconcile, expectNextPublishIsUpdate, sharedAsset, startNode, timedOutPublish, expectRecorded,
  } = late;
  let { store, chain } = late;
  beforeEach(() => { ({ store, chain } = late); });

  /** The publish again: it signs its transaction again, and a minute later a faster one in its place. */
  const publishWithTwoTransactions = async (node: Pick<Awaited<ReturnType<typeof timedOutPublish>>, 'send' | 'publish'>) => {
    chain.answers.set(txHash, { status: 'reverted' });
    node.send.mockImplementationOnce(async (...[, , options]) => {
      await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
      later(MINUTE);
      await options!.onPhase?.(`chain:txreplaced:tx-${replacedBy}`, 'start');
      throw createRpcTimeoutError(`tx ${replacedBy} timed out waiting for a receipt`, { txHash: replacedBy });
    });
    await expect(node.publish()).rejects.toMatchObject({ txHash: replacedBy });
  };

  /** The first version as another node has published it, with other content. A sync has brought it. */
  const publishElsewhere = async (sealed: AssertionFinalizeResult) => ({ ...sealed, merkleRoot: await storeKnowledgeAssetThroughSync({
    store, contextGraphId, scope: createGraphKnowledgeAssetScope(sealed.kaUal, 1),
    triples: [{ subject: 'urn:asset', predicate: 'urn:label', object: '"elsewhere"', graph: '' }],
  }) });

  it.each(['is still shared', 'is a draft with other content'])(
    'is recorded as the publish of another node when its own transaction fails later, while it %s', async (own) => {
      const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
      const isEdited = own !== 'is still shared';
      if (isEdited) {
        await reopen(node);
        await edit(node);
      }
      // The version is on the chain, by another transaction. The one of this node still waits.
      chain.confirm(sealed);
      chain.answers.set(txHash, { status: 'pending-mempool' });
      await reconcile(node, sealed);
      await timerTurn(node.agent);
      expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));

      chain.answers.set(txHash, { status: 'reverted' });
      await timerTurn(node.agent);

      expect(await records()).toEqual([]);
      expect(node.send).toHaveBeenCalledOnce();
      if (isEdited) await expectNextPublishIsUpdate(node, sealed);
      else await expectRecorded(node, sealed);
    });

  it('is recorded as it is, and not as the version of its own transaction that fails later, when it has other content', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    const scope = createGraphKnowledgeAssetScope(sealed.kaUal, 1);
    const elsewhere = await publishElsewhere(sealed);
    chain.confirm(elsewhere);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await node.agent.recordVersionConfirmed({ contextGraphId, ual: sealed.kaUal });
    await timerTurn(node.agent);
    expect(await records()).toHaveLength(1);
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));

    // No sync after that: this alone has to find the other version.
    chain.answers.set(txHash, { status: 'reverted' });
    await timerTurn(node.agent);

    expect(await records()).toEqual([]);
    expect(await node.history()).toMatchObject({
      state: 'promoted', memoryLayer: 'SWM', vmCurrentAssertion: ethers.hexlify(elsewhere.merkleRoot).slice(2),
      swmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2),
    });
    const own = await store.query(`SELECT ?label WHERE { GRAPH <${
      knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, scope)}> { <urn:asset> <urn:label> ?label } }`);
    expect(own).toMatchObject({ bindings: [{ label: '"first"' }] });
    await reopen(node);
    await edit(node);
    await expectNextPublishIsUpdate(node, elsewhere);
  });

  it('is recorded without another sync when it is a later version, and the private part of the one that this node published is gone', async () => {
    const { sealed, ...node } = await timedOutPublish();
    await setPrivatePart('other');
    const scope = createGraphKnowledgeAssetScope(sealed.kaUal, 2);
    const later = await storeKnowledgeAssetThroughSync({
      store, contextGraphId, scope, triples: [{ subject: 'urn:asset', predicate: 'urn:label', object: '"elsewhere"', graph: '' }],
    });
    chain.confirm(sealed);
    chain.readKnowledgeAssetVersionSnapshot = async () => ({
      latestRoot: ethers.hexlify(later), rootCount: 2n, latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 9,
    });

    await timerTurn(node.agent);

    // Its own transaction is mined, but nothing comes of it any more, so it holds nothing back.
    expect(await records()).toEqual([]);
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: ethers.hexlify(later).slice(2) });
  });

  it('is recorded once the publish of this node has failed before it signed anything', async () => {
    const { sealed, ...node } = await sharedAsset({ withPrivatePart: false });
    node.send.mockImplementationOnce(async () => {
      chain.confirm(sealed);
      await reconcile(node, sealed);
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      throw new Error('no node takes the transaction');
    });

    await expect(node.publish()).rejects.toThrow('no node takes the transaction');

    // There is no transaction to ask about, and no other sync.
    await node.agent['workLifetime'].drain();
    await expectRecorded(node, sealed);
  });

  it.each([true, false])('is recorded when the publish is tried again, finds that its transaction has failed, and then has nothing to send (the look after that works: %s)', async (works) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    chain.answers.set(txHash, { status: 'reverted' });

    const read = chain.readKnowledgeAssetVersionSnapshot;
    if (!works) Object.assign(chain, { readKnowledgeAssetVersionSnapshot: async () => { throw new Error('the chain is not reachable'); } });
    // The shared copy was cleared away with the published version.
    await expect(node.publish()).rejects.toThrow('No quads in shared memory');
    await node.agent['workLifetime'].drain();
    expect(node.send).toHaveBeenCalledOnce();
    expect(await node.history()).toMatchObject({ state: works ? 'published' : 'promoted' });

    // The failed transaction is what the timer comes back for, also after a restart.
    expect(await records()).toHaveLength(1);
    Object.assign(chain, { readKnowledgeAssetVersionSnapshot: read });
    if (!works) Object.assign(node, await startNode());
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it('is recorded before edited content gets its number, also while no node knows the transaction', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    await reopen(node);
    await edit(node);
    chain.confirm(sealed);
    await reconcile(node, sealed);
    chain.answers.delete(txHash);
    later(3 * MINUTE);

    await expectNextPublishIsUpdate(node, sealed);

    // It is kept, because only it brings the access settings.
    expect(await records()).toHaveLength(1);
    chain.confirm(sealed);
    await timerTurn(node.agent);
    expect(await records()).toEqual([]);
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'public', publisherPeerId: 'peer', allowedPeers: [] });
    expect(await node.agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name)).toMatchObject({ assertionVersion: '2' });
  });

  it.each([
    ['another node publishes it', true],
    ['the timer asks again', false],
  ])('is recorded although its transaction is still open after a quarter of an hour, when %s, and gets its access settings once that is mined', async (_when, isPublishedLate) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    if (isPublishedLate) later(16 * MINUTE);
    await reconcile(node, sealed);
    if (!isPublishedLate) {
      // Its own transaction could still record it, so far.
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      later(16 * MINUTE);
      await timerTurn(node.agent);
    }
    expect(await node.history()).toMatchObject({ state: 'published' });
    expect(await records()).toHaveLength(1);

    chain.confirm(sealed);
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'public', publisherPeerId: 'peer', allowedPeers: [] });
  });

  /** What the private part of the asset says now. Another value than "hidden" is that of other content. */
  const setPrivatePart = (value: string) => store.update!(
    `DELETE { GRAPH ?g { ?s <urn:secret> ?o } } INSERT { GRAPH ?g { ?s <urn:secret> "${value}" } } WHERE { GRAPH ?g { ?s <urn:secret> ?o } }`);

  it.each([
    ['', false], [', also when the node has restarted since', true],
  ])('is not recorded by a sync while the private part of its confirmed transaction is missing, however long ago that was%s', async (_when, isRestarted) => {
    const { sealed, ...first } = await timedOutPublish();
    await setPrivatePart('other');
    chain.confirm(sealed);
    later(16 * MINUTE);
    const node = isRestarted ? await startNode() : first;
    if (!isRestarted) await timerTurn(node.agent);
    // The sync brings the public part. Had it recorded the version, the timer would no longer look for the private one.
    await reconcile(node, sealed);
    for (const turn of ['the next one', 'another one']) {
      await timerTurn(node.agent);
      await node.agent.recordVersionConfirmed({ contextGraphId, ual: sealed.kaUal });
      expect(await node.history(), turn).toMatchObject({ state: 'promoted' });
      expect(await node.history(), turn).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
      expect(await records(), turn).toHaveLength(1);
    }
    await expect(node.publish()).rejects.toThrow('no longer holds the private part of the published version');

    await setPrivatePart('hidden');
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it.each(['its receipt cannot be read', 'the store does not tell what is here'])(
    'is not recorded by a sync while a transaction is confirmed that no node knew before, whose private part is missing, when %s', async (problem) => {
      const { sealed, ...node } = await timedOutPublish();
      later(3 * MINUTE);
      await settleUnconfirmedPublishes(node.agent); // No node knows it, so new content no longer waits for it.
      await setPrivatePart('other');
      chain.confirm(sealed);
      const confirmed = chain.answers.get(txHash)!;
      if (problem === 'its receipt cannot be read') {
        chain.answers.set(txHash, { ...confirmed, canonicalReceipt: undefined } as typeof confirmed);
        vi.spyOn(chain, 'resolveCanonicalFinalizationReceipt').mockRejectedValue(new Error('the node is busy'));
      } else {
        vi.spyOn(node.agent.assertion, 'history').mockRejectedValueOnce(new Error('the store is busy'));
      }
      await timerTurn(node.agent);
      await reconcile(node, sealed);
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));

      chain.answers.set(txHash, confirmed);
      await setPrivatePart('hidden');
      await timerTurn(node.agent);
      await expectRecorded(node, sealed);
    });

  describe('once new content no longer waits for its transaction, and the private part of that is missing', () => {
    const letGo = async (because: 'no node knows it' | 'it stays open') => {
      const node = await timedOutPublish();
      if (because === 'it stays open') chain.answers.set(txHash, { status: 'pending-mempool' });
      later((because === 'it stays open' ? 16 : 3) * MINUTE);
      await timerTurn(node.agent);
      await setPrivatePart('other');
      const answer = chain.answers.get(txHash) ?? { status: 'not-found' as const };
      chain.confirm(node.sealed);
      const confirmed = chain.answers.get(txHash)!;
      chain.answers.set(txHash, answer);
      return { ...node, confirmed };
    };

    it.each([
      ['no node knows it', 'confirmed'], ['no node knows it', 'pending-awaiting-confirmation'], ['it stays open', 'confirmed'],
      // An adapter that can't tell the two pending answers apart gives this one, also once the transaction is mined.
      ['no node knows it', 'pending-mempool'], ['it stays open', 'pending-mempool'],
    ] as const)('is not recorded by a sync when %s, but it is mined before the timer asks again: %s', async (because, status) => {
      const { sealed, confirmed, ...node } = await letGo(because);
      chain.answers.set(txHash, status === 'confirmed' ? confirmed : { status });
      const asked = vi.spyOn(chain, 'resolvePublishTransaction');
      await reconcile(node, sealed);
      expect(asked).toHaveBeenCalledWith(txHash, { signal: expect.any(AbortSignal) });
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));

      chain.answers.set(txHash, confirmed);
      await timerTurn(node.agent);
      await expect(node.publish()).rejects.toThrow('no longer holds the private part of the published version');
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      await setPrivatePart('hidden');
      await timerTurn(node.agent);
      await expectRecorded(node, sealed);
    });

    it('is not recorded by a sync when it is mined while the chain tells which version is the current one', async () => {
      // Asked before that, the chain would not know the transaction, and nothing would hold the version back.
      const { sealed, confirmed, ...node } = await letGo('no node knows it');
      const answer = chain.readKnowledgeAssetVersionSnapshot.bind(chain);
      vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot').mockImplementationOnce(async (...question) => {
        chain.answers.set(txHash, confirmed);
        return answer(...question);
      });
      await reconcile(node, sealed);
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));

      await setPrivatePart('hidden');
      await timerTurn(node.agent);
      await expectRecorded(node, sealed);
    });

    it.each([
      ['whether another name claims it', 'agent.ownAssetRecords.byUal', 'is mined', 'is still shared'],
      ['whether another name claims it', 'agent.ownAssetRecords.byUal', 'is mined', 'is a draft with other content'],
      ['whether its shared copy is here', 'agent.finishConfirmedPublish.sharedCopy', 'is mined', 'is still shared'],
      ['whether its shared copy is here', 'agent.finishConfirmedPublish.sharedCopy', 'is mined, and has not gone on from there', 'is still shared'],
      ['whether its shared copy is here', 'agent.finishConfirmedPublish.sharedCopy', 'waits for its block', 'is still shared'],
    ])('is not recorded by a sync when, while the store is asked %s (%s), the timer learns that its transaction %s, and the asset %s', async (_what, source, found, asset) => {
      const { sealed, confirmed, ...node } = await letGo('no node knows it');
      if (asset !== 'is still shared') {
        await setPrivatePart('hidden');
        await reopen(node);
        await edit(node);
        await setPrivatePart('other');
      }
      const chainIsAsked = vi.spyOn(chain, 'resolvePublishTransaction');
      const { promise: isHeld, resolve: held } = Promise.withResolvers<void>();
      const { promise: mayGoOn, resolve: goOn } = Promise.withResolvers<void>();
      const query = store.query.bind(store);
      let turn: Promise<void> | undefined;
      let holdsTimer = false;
      const queries = vi.spyOn(store, 'query').mockImplementation(async (text, options) => {
        if (holdsTimer && chainIsAsked.mock.calls.length > 1) {
          holdsTimer = false;
          held();
          await mayGoOn;
        }
        const rows = await query(text, options);
        // The chain has just told the sync that no node knows the transaction.
        if (!turn && options?.source === source && chainIsAsked.mock.calls.length > 0) {
          holdsTimer = found.endsWith('from there');
          chain.answers.set(txHash, found === 'waits for its block' ? { status: 'pending-mempool' } : confirmed);
          turn = settleUnconfirmedPublishes(node.agent);
          await (holdsTimer ? isHeld : turn);
        }
        return rows;
      });
      await reconcile(node, sealed);
      expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
      goOn();
      expect(turn).toBeDefined();
      await turn;
      queries.mockRestore();
      expect(await hasOpenPublish(node.agent, sealed.kaUal)).toBe(true);

      chain.answers.set(txHash, confirmed);
      await setPrivatePart('hidden');
      await timerTurn(node.agent);
      expect(await node.history()).toMatchObject({ vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
      expect(await records()).toEqual([]);
    });

    it('is recorded with one look while the node finds transactions of other assets open all the time', async () => {
      const { sealed, ...node } = await letGo('no node knows it');
      const [own] = await readRecords(store, sealed.kaUal);
      const kaUal = sealed.kaUal.replace(/\d+$/, '999');
      await keepTransaction(store, { txHash: replacedBy, signedAtMs: Date.now(), request: { ...own!.request, kaUal } });
      chain.answers.set(replacedBy, { status: 'pending-mempool' });
      const query = store.query.bind(store);
      let looks = 0;
      const queries = vi.spyOn(store, 'query').mockImplementation(async (text, options) => {
        const rows = await query(text, options);
        if (options?.source === 'agent.finishConfirmedPublish.sharedCopy' && ++looks < 5) {
          await expect(settleBeforeReplacing(node.agent, kaUal)).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash: replacedBy });
        }
        return rows;
      });
      await reconcile(node, sealed);
      queries.mockRestore();
      expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
      expect(looks).toBe(1);
    });

    it('is not recorded by a sync that the chain tells of no transaction while the timer has found it mined and goes on with it', async () => {
      const { sealed, confirmed, ...node } = await letGo('no node knows it');
      chain.answers.set(txHash, confirmed);
      const { promise: isHeld, resolve: held } = Promise.withResolvers<void>();
      const { promise: mayGoOn, resolve: goOn } = Promise.withResolvers<void>();
      const chainIsAsked = vi.spyOn(chain, 'resolvePublishTransaction');
      const query = store.query.bind(store);
      let isFirst = true;
      vi.spyOn(store, 'query').mockImplementation(async (text, options) => {
        if (isFirst && chainIsAsked.mock.calls.length > 0) {
          isFirst = false;
          held();
          await mayGoOn;
        }
        return query(text, options);
      });
      const turn = settleUnconfirmedPublishes(node.agent);
      await isHeld;
      chain.answers.set(txHash, { status: 'not-found' }); // From an endpoint that is behind.
      await reconcile(node, sealed);
      expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
      goOn();
      await turn;
      expect(await hasOpenPublish(node.agent, sealed.kaUal)).toBe(true);

      chain.answers.set(txHash, confirmed);
      await setPrivatePart('hidden');
      await timerTurn(node.agent);
      await expectRecorded(node, sealed);
    });

    it('keeps the transaction that no node has known for a week, when it is mined while the timer looks at the version of the other node', async () => {
      const { sealed, confirmed, ...node } = await letGo('it stays open');
      await reconcile(node, sealed);
      later(8 * 24 * 60 * MINUTE);
      chain.answers.set(txHash, { status: 'not-found' });
      const answer = chain.readKnowledgeAssetVersionSnapshot.bind(chain);
      const looked = vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot').mockImplementationOnce(async (...question) => {
        chain.answers.set(txHash, confirmed);
        return answer(...question);
      });
      const restarted = await startNode();
      await timerTurn(restarted.agent);
      expect(looked).toHaveBeenCalledOnce();
      expect(await restarted.history()).toMatchObject({ state: 'promoted' });
      expect(await records()).toHaveLength(1);

      await setPrivatePart('hidden');
      for (let turn = 0; turn < 10; turn++) await timerTurn(restarted.agent); // It asks about old ones only every tenth time.
      await expectRecorded(restarted, sealed);
      expect(await ownSettings(sealed.kaUal)).toMatchObject({ accessPolicy: 'ownerOnly', publisherPeerId: 'peer' });
    });

    it.each(['confirmed', 'pending-mempool'] as const)(
      'keeps the transaction that no node has known for a week, when the timer finds it before its earlier look at the asset has ended: %s', async (status) => {
        const { sealed, confirmed, ...node } = await letGo('it stays open');
        later(8 * 24 * 60 * MINUTE);
        chain.answers.set(txHash, { status: 'not-found' });
        const { promise: looked, resolve: goOn } = Promise.withResolvers<boolean>();
        const look = vi.spyOn(node.agent, 'recordVersionConfirmed').mockImplementationOnce(() => looked);
        /** It asks about old ones only every tenth time. */
        const tenTurns = async () => { for (let turn = 0; turn < 10; turn++) await settleUnconfirmedPublishes(node.agent); };
        await tenTurns();
        await vi.waitFor(() => expect(look).toHaveBeenCalledOnce(), WAIT_MS);
        chain.answers.set(txHash, status === 'confirmed' ? confirmed : { status });
        await tenTurns();
        goOn(true);
        await node.agent['workLifetime'].drain();
        expect(await records()).toHaveLength(1);

        chain.answers.set(txHash, confirmed);
        await setPrivatePart('hidden');
        await tenTurns();
        await node.agent['workLifetime'].drain();
        await expectRecorded(node, sealed);
      });

    it.each([
      ['the timer', 'looks for it in the store', 'confirmed'], ['the timer', 'looks for it in the store', 'pending-mempool'],
      ['the timer', 'deletes it', 'confirmed'], ['the timer', 'deletes it', 'pending-mempool'],
      ['a sync', 'looks for it in the store', 'confirmed'], ['a sync', 'deletes it', 'confirmed'], ['a sync', 'deletes it', 'pending-mempool'],
    ] as const)('keeps the transaction that no node has known for a week, when %s finds it while its clean-up %s: %s', async (who, step, status) => {
      const { sealed, confirmed, ...node } = await letGo('it stays open');
      later(8 * 24 * 60 * MINUTE);
      chain.answers.set(txHash, { status: 'not-found' });
      vi.spyOn(node.agent, 'recordVersionConfirmed').mockResolvedValueOnce(true);
      const { promise: isThere, resolve: arrives } = Promise.withResolvers<void>();
      const { promise: mayGoOn, resolve: goOn } = Promise.withResolvers<void>();
      const [query, remove] = [store.query.bind(store), store.deleteByPatternWithoutCount.bind(store)];
      const held = async () => { arrives(); await mayGoOn; };
      if (step === 'deletes it') {
        vi.spyOn(store, 'deleteByPatternWithoutCount').mockImplementationOnce(async (pattern) => {
          expect(pattern).toMatchObject({ graph: RECORDS });
          await held();
          return remove(pattern);
        });
      } else {
        let holds = true;
        vi.spyOn(store, 'query').mockImplementation(async (text, ...options) => {
          const found = await query(text, ...options);
          if (holds && text.includes(`<${RECORDS}>`) && text.includes(sealed.kaUal!)) {
            holds = false;
            await held();
          }
          return found;
        });
      }
      const tenTurns = async () => { for (let turn = 0; turn < 10; turn++) await settleUnconfirmedPublishes(node.agent); };
      await tenTurns();
      await isThere;

      chain.answers.set(txHash, status === 'confirmed' ? confirmed : { status });
      // The last question before that is known. For a confirmed one the timer asks whether a newer version is why it can't be recorded.
      const last = who === 'the timer' && status === 'confirmed' ? vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot') : vi.spyOn(chain, 'resolvePublishTransaction');
      const found = who === 'the timer' ? tenTurns() : reconcile(node, sealed);
      await vi.waitFor(() => expect(last).toHaveBeenCalled(), WAIT_MS);
      await new Promise((resolve) => { setImmediate(resolve); });
      goOn();
      await found;
      await node.agent['workLifetime'].drain();
      expect(await records()).toHaveLength(1);

      chain.answers.set(txHash, confirmed);
      await setPrivatePart('hidden');
      await tenTurns();
      await node.agent['workLifetime'].drain();
      await expectRecorded(node, sealed);
    });

    it.each([
      ['a sync', 'confirmed'], ['a sync', 'pending-mempool'], ['new content', 'confirmed'], ['new content', 'pending-mempool'],
      ['a sync', 'confirmed', 'the store fails then'], ['new content', 'confirmed', 'the store fails then'],
    ] as const)(
      'keeps the transaction that no node has known for a week, when %s hears of it only after a turn of the timer has found it deleted: %s %s', async (who, status, failure?) => {
        const { sealed, confirmed, ...node } = await letGo('it stays open');
        later(8 * 24 * 60 * MINUTE);
        chain.answers.set(txHash, { status: 'not-found' });
        const { promise: isLookedAt, resolve: cleanUp } = Promise.withResolvers<boolean>();
        vi.spyOn(node.agent, 'recordVersionConfirmed').mockReturnValueOnce(isLookedAt);
        const tenTurns = async () => { for (let turn = 0; turn < 10; turn++) await settleUnconfirmedPublishes(node.agent); };
        await tenTurns();

        const { promise: mayAnswer, resolve: answer } = Promise.withResolvers<void>();
        const resolve = chain.resolvePublishTransaction!.bind(chain);
        const asked = vi.spyOn(chain, 'resolvePublishTransaction').mockImplementationOnce(async (...args) => {
          await mayAnswer;
          return resolve(...args);
        });
        const found = who === 'a sync' ? reconcile(node, sealed) : settleBeforeReplacing(node.agent, sealed.kaUal).catch(() => undefined);
        await vi.waitFor(() => expect(asked).toHaveBeenCalled(), WAIT_MS);
        cleanUp(true);
        await vi.waitFor(async () => expect(await records()).toEqual([]), WAIT_MS);
        await tenTurns();
        chain.answers.set(txHash, status === 'confirmed' ? confirmed : { status });
        const insert = store.insert.bind(store);
        const inserts = vi.spyOn(store, 'insert').mockImplementation(async (quads, ...options) => {
          if (failure && quads.some(({ graph }) => graph === RECORDS)) throw new Error('the disk is full');
          return insert(quads, ...options);
        });
        answer();
        await found;
        await node.agent['workLifetime'].drain();
        inserts.mockRestore();
        expect(await records()).toHaveLength(failure ? 0 : 1);
        expect(await readRecords(store, sealed.kaUal)).toHaveLength(1);
        await settleUnconfirmedPublishes(node.agent);
        expect(await records(), 'the timer has stored it').toHaveLength(1);

        chain.answers.set(txHash, confirmed);
        await setPrivatePart('hidden');
        await tenTurns();
        await node.agent['workLifetime'].drain();
        await expectRecorded(node, sealed);
      });

    it('takes no answer about a transaction that is over from a chain adapter that goes on after the question has ended', async () => {
      const { sealed, confirmed, ...node } = await letGo('it stays open');
      later(8 * 24 * 60 * MINUTE);
      chain.answers.set(txHash, { status: 'not-found' });
      vi.spyOn(node.agent, 'recordVersionConfirmed').mockResolvedValue(false);
      for (let turn = 0; turn < 10; turn++) await timerTurn(node.agent);
      chain.answers.set(txHash, confirmed);
      const ask = (signal: AbortSignal) => isPublishOpen(node.agent, sealed.kaUal, vi.fn(), async (_, question) => (await question(signal))()!);
      const { promise: mayAnswer, resolve: answer } = Promise.withResolvers<void>();
      const resolve = chain.resolvePublishTransaction!.bind(chain);
      const asked = vi.spyOn(chain, 'resolvePublishTransaction').mockImplementationOnce(async (...args) => {
        await mayAnswer;
        return resolve(...args);
      });
      const question = new AbortController();
      const late = ask(question.signal);
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce());
      question.abort();
      answer();
      await late;
      expect(await hasOpenPublish(node.agent, sealed.kaUal)).toBe(false);
      await ask(new AbortController().signal);
      expect(await hasOpenPublish(node.agent, sealed.kaUal)).toBe(true);
    });

    it('is recorded, and nothing kept, when the transaction that no node has known for a week is mined before its clean-up succeeds', async () => {
      const { sealed, confirmed, ...node } = await letGo('it stays open');
      later(8 * 24 * 60 * MINUTE);
      chain.answers.set(txHash, { status: 'not-found' });
      const look = vi.spyOn(node.agent, 'recordVersionConfirmed').mockResolvedValue(false);
      const tenTurns = async () => { for (let turn = 0; turn < 10; turn++) await timerTurn(node.agent); };
      await tenTurns();
      expect(look).toHaveBeenCalled();
      expect(await records()).toHaveLength(1);

      chain.answers.set(txHash, confirmed);
      await setPrivatePart('hidden');
      await tenTurns();
      await expectRecorded(node, sealed);
    });

    it.each(['reverted', 'unrecognized', 'not-found'] as const)('is recorded by a sync when the chain says that it is %s', async (status) => {
      const { sealed, ...node } = await letGo('no node knows it');
      chain.answers.set(txHash, { status });
      await reconcile(node, sealed);
      expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    });

    it.each([[txHash, replacedBy], [replacedBy, txHash]])('is not recorded by a sync when one of its two transactions is mined: %s, not %s', async (mined, unknown) => {
      const { sealed, ...node } = await timedOutPublish();
      later(3 * MINUTE);
      node.send.mockImplementationOnce(async (...[, , options]) => {
        await options!.onPhase?.(`chain:txsigned:tx-${replacedBy}`, 'start');
        throw createRpcTimeoutError(`tx ${replacedBy} timed out waiting for a receipt`, { txHash: replacedBy });
      });
      await expect(node.publish()).rejects.toMatchObject({ txHash: replacedBy });
      later(3 * MINUTE);
      await timerTurn(node.agent);
      expect(await records()).toHaveLength(2);
      await setPrivatePart('other');
      chain.confirm(sealed);
      chain.answers.set(mined, { status: 'pending-awaiting-confirmation' }).set(unknown, { status: 'not-found' });

      await reconcile(node, sealed);
      expect(await node.history()).toMatchObject({ state: 'promoted' });

      chain.answers.set(mined, { status: 'not-found' });
      await node.agent.recordVersionConfirmed({ contextGraphId, ual: sealed.kaUal });
      expect(await node.history()).toMatchObject({ state: 'published' });
    });

    it('has shares wait again for a transaction that no node knew for a quarter of an hour, once a sync finds it open', async () => {
      const { sealed, ...node } = await timedOutPublish();
      later(16 * MINUTE);
      await timerTurn(node.agent);
      await setPrivatePart('other');
      const isOpen = () => isAnyPublishOpen(node.agent, contextGraphId, sealed.kaUal);
      expect(await isOpen()).toBe(false);

      chain.confirm(sealed);
      chain.answers.set(txHash, { status: 'pending-mempool' });
      await reconcile(node, sealed);
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      expect(await isOpen()).toBe(true);
    });

    it('is recorded by the next sync when the chain does not answer the first one', async () => {
      const { sealed, ...node } = await letGo('no node knows it');
      vi.spyOn(chain, 'resolvePublishTransaction').mockRejectedValueOnce(new Error('the node is busy'));
      await reconcile(node, sealed);
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      await node.agent.recordVersionConfirmed({ contextGraphId, ual: sealed.kaUal });
      expect(await node.history()).toMatchObject({ state: 'published' });
    });
  });

  it('is recorded by a sync a quarter of an hour after its transaction, when the private part of that is here', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    later(16 * MINUTE);
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'published' });
    expect(await records()).toHaveLength(1);
  });

  describe('while its own transaction is open and a draft with another private part is there', () => {
    async function draftBeside() {
      const { sealed, ...node } = await timedOutPublish();
      later(16 * MINUTE); // New content no longer waits for the transaction.
      await reopen(node);
      await node.agent.assertion.write(contextGraphId, name, { public: { '@id': 'urn:asset', 'urn:label': 'second' },
        private: { '@id': 'urn:asset', 'urn:secret': 'edited' } } as never);
      const isMined = () => chain.confirm(sealed);
      isMined();
      chain.answers.set(txHash, { status: 'pending-mempool' });
      const secrets = new PrivateContentStore(store, new GraphManager(store));
      const secretsOf = async (version: number) => (await secrets.getKnowledgeAssetPrivateTriples(
        contextGraphId, createGraphKnowledgeAssetScope(sealed.kaUal, version))).map(({ object }) => object);
      return { ...node, sealed, isMined, secretsOf, root: ethers.hexlify(sealed.merkleRoot).slice(2) };
    }

    it('is recorded with its private part: a finalize that comes after the look at that waits, and writes the next version', async () => {
      const { sealed, secretsOf, root, ...node } = await draftBeside();
      const write = node.agent['publishedNamedKaVmLifecycleWriter'];
      const [reached, goOn] = [Promise.withResolvers<void>(), Promise.withResolvers<void>()];
      Object.assign(node.agent, { publishedNamedKaVmLifecycleWriter: async (...input: Parameters<typeof write>) => {
        reached.resolve();
        await goOn.promise;
        return write(...input);
      } });
      const recording = reconcile(node, sealed);
      await reached.promise;
      const locks = node.agent['writeLocks'];
      const key = assertionLifecycleWriteLockKey(contextGraphId, name, wallet.address);
      const held = locks.get(key);
      expect(held, 'the lock of the asset').toBeDefined();
      const sealing = seal(node);
      await vi.waitFor(() => expect(locks.get(key), 'the finalize is in the queue').not.toBe(held), WAIT_MS);
      expect(await secretsOf(1)).toEqual(['"hidden"']);
      expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));

      goOn.resolve();
      await Promise.all([recording, sealing]);
      expect(await node.history()).toMatchObject({ vmCurrentAssertion: root });
      expect(await secretsOf(1)).toEqual(['"hidden"']);
      expect(await secretsOf(2)).toContain('"edited"');
    });

    it('is not recorded once that is finalized under its number, until its own private part is back', async () => {
      const { sealed, isMined, secretsOf, root, ...node } = await draftBeside();
      await seal(node);
      expect(await secretsOf(1)).toContain('"edited"');
      await reconcile(node, sealed);
      expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
      expect(await records()).toHaveLength(1);

      isMined();
      await setPrivatePart('hidden');
      await timerTurn(node.agent);
      expect(await node.history()).toMatchObject({ vmCurrentAssertion: root });
      expect(await records()).toEqual([]);
    });
  });

  it.each(['reverted', 'not-found'] as const)('is recorded without the private part once its own transaction is no longer open, and without another sync: %s', async (status) => {
    const { sealed, ...node } = await timedOutPublish();
    await setPrivatePart('other');
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    later(16 * MINUTE);
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    // It can be mined already, and be what has published the version.
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    // So it was another node.
    chain.answers.set(txHash, { status });
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  it.each([
    ['reverted', 'nobody'], ['not-found', 'nobody'], ['reverted', 'the timer'], ['not-found', 'the timer'],
  ] as const)('is recorded by the time that who replaces the content learns that no transaction of this node has published it: %s, and %s has found that out before', async (status, before) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    chain.answers.set(txHash, { status });
    later(3 * MINUTE);
    // Long enough for whoever doesn't wait for the chain to read the asset as it was.
    const read = chain.readKnowledgeAssetVersionSnapshot.bind(chain);
    const reads = vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot').mockImplementation(async (...args) => {
      await new Promise(resolve => { setTimeout(resolve, 100); });
      return read(...args);
    });

    if (before === 'the timer') await settleUnconfirmedPublishes(node.agent); // What it looks at beside other work is not done yet.
    expect(await node.agent.settleOpenPublish(sealed.kaUal)).toBe(false);

    // It looks at the asset again right away, without another sync, and must not take it for one that is only shared.
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    expect(reads).toHaveBeenCalledTimes(before === 'the timer' ? 2 : 1);
  });

  describe.each(['which version is the current one', 'whether its transaction is mined'])('while the chain does not tell %s', (question) => {
    it.each(['a turn of the timer', 'who replaces the content'])('does not keep %s waiting when the node stops, and is recorded later', async (who) => {
      const { sealed, ...node } = await timedOutPublish();
      // Without it here, the chain is asked about the transaction as well.
      if (question === 'whether its transaction is mined') await setPrivatePart('other');
      chain.confirm(sealed);
      chain.answers.set(txHash, { status: 'pending-mempool' });
      await reconcile(node, sealed);
      chain.answers.set(txHash, { status: 'not-found' });
      later(3 * MINUTE);
      const lifetime = node.agent['workLifetime'];
      const settling = () => (who === 'a turn of the timer'
        ? settleUnconfirmedPublishes(node.agent, lifetime.signal) : node.agent.settleOpenPublish(sealed.kaUal));
      const warn = vi.spyOn(node.agent['log'], 'warn');
      const limit = vi.spyOn(AbortSignal, 'timeout').mockReturnValue(new AbortController().signal); // It would end the wait too.
      const [asked, ended] = [vi.fn(), vi.fn()];
      const noAnswer = (signal?: AbortSignal) => new Promise<never>((_, reject) => {
        asked();
        signal!.addEventListener('abort', () => { ended(); reject(signal!.reason); });
      });
      if (question === 'which version is the current one') {
        vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot').mockImplementationOnce((_id, options) => noAnswer(options?.signal));
      } else {
        // The first answer is that new content no longer waits for the transaction.
        vi.spyOn(chain, 'resolvePublishTransaction').mockResolvedValueOnce({ status: 'not-found' })
          .mockImplementationOnce((_hash: string, options?: { signal?: AbortSignal }) => noAnswer(options?.signal));
      }

      const settled = settling();
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce(), WAIT_MS);
      if (who === 'a turn of the timer') await settled; // It doesn't wait for this in the first place.
      lifetime.close(new Error('the node stops'));
      expect(await settled).toBe(who === 'a turn of the timer' ? undefined : false);
      await lifetime.drain();
      expect(ended, 'the adapter is told').toHaveBeenCalledOnce();
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      expect(await records()).toHaveLength(1);
      expect(warn).not.toHaveBeenCalled();

      limit.mockRestore();
      lifetime.open();
      await timerTurn(node.agent);
      expect(await node.history()).toMatchObject({ state: 'published' });
    });
  });

  it('does not keep a turn of the timer waiting for what became of its transaction when the node stops', async () => {
    const { sealed, ...node } = await timedOutPublish();
    const lifetime = node.agent['workLifetime'];
    const asked = vi.fn();
    const { promise: noAnswer, reject: end } = Promise.withResolvers<never>();
    vi.spyOn(chain, 'resolvePublishTransaction').mockImplementationOnce((_hash: string, options?: { signal?: AbortSignal }) => {
      asked();
      options?.signal?.addEventListener('abort', () => end(options.signal!.reason));
      return noAnswer;
    });
    let hasEnded = false;
    const turn = settleUnconfirmedPublishes(node.agent, lifetime.signal).then(() => { hasEnded = true; });
    try {
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce(), WAIT_MS);
      expect(hasEnded).toBe(false);
      lifetime.close(new Error('the node stops'));
      await vi.waitFor(() => expect(hasEnded).toBe(true), WAIT_MS);
    } finally {
      end(new Error('the test is over'));
      await turn;
    }
    expect(await records()).toHaveLength(1);

    lifetime.open();
    chain.confirm(sealed);
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it('is recorded once, and its failed transaction forgotten by the next turn when the store did not delete it', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    chain.answers.set(txHash, { status: 'reverted' });
    const written = vi.spyOn(node.agent as unknown as { publishedNamedKaVmLifecycleWriter(input: unknown): Promise<unknown> }, 'publishedNamedKaVmLifecycleWriter');
    const remove = store.deleteByPatternWithoutCount.bind(store);
    let failures = 1;
    vi.spyOn(store, 'deleteByPatternWithoutCount').mockImplementation(async (pattern) => {
      if (pattern.graph === RECORDS && failures-- > 0) throw new Error('store is busy');
      return remove(pattern);
    });
    await timerTurn(node.agent);
    expect(failures).toBe(0);
    expect(await records()).toHaveLength(1);
    const history = await node.history();
    expect(history).toMatchObject({ state: 'published' });
    expect(written).toHaveBeenCalledOnce();

    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
    expect(await node.history()).toEqual(history);
    expect(written).toHaveBeenCalledOnce();
  });

  it.each(['reverted', 'pending-mempool'] as const)(
    'keeps neither the expired share nor its name nor its place in the list while it cannot be recorded, unless its own transaction can still be mined: %s', async (status) => {
      const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
      chain.confirm(await publishElsewhere(sealed));
      vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot').mockRejectedValue(new Error('not in this adapter'));
      chain.answers.set(txHash, { status });
      later(31 * 24 * 60 * MINUTE);
      const isFree = ({ agent }: { agent: DKGAgent }) => agent.assertion.releaseExpiredShare(contextGraphId, name, { onlyTell: true });
      const row = { assertionCoordinate: name, assertionVersion: '1', kaUal: sealed.kaUal } as unknown as SwmAuthorInventoryRowV1;
      const canLeaveTheList = ({ agent }: { agent: DKGAgent }) => expiredInventoryRowsV1({
        store, publisher: agent['publisher'], writeLocks: new Map(), sharedMemoryTtlMs: undefined, hasOpenPublish: kaUal => hasOpenPublish(agent, kaUal),
      }, contextGraphId as ContextGraphIdV1, wallet.address.toLowerCase() as EvmAddressV1)!.isGone(row);
      const isOver = status === 'reverted';
      // Nobody has asked the chain yet.
      expect(await node.agent.cleanupExpiredSharedMemory()).toBe(0);
      expect(await isFree(node)).toBe(false);
      await timerTurn(node.agent);
      expect(await records()).toHaveLength(1);
      expect(await node.agent.cleanupExpiredSharedMemory()).toBe(isOver ? 1 : 0);
      expect([await isFree(node), await canLeaveTheList(node)]).toEqual([isOver, isOver]);

      // The first turn after a restart learns it from the chain again.
      const restarted = await startNode();
      expect([await isFree(restarted), await canLeaveTheList(restarted)]).toEqual([false, false]);
      await timerTurn(restarted.agent);
      expect(await records()).toHaveLength(1);
      expect([await isFree(restarted), await canLeaveTheList(restarted)]).toEqual([isOver, isOver]);

      const shared = knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, createGraphKnowledgeAssetScope(sealed.kaUal, 1));
      expect(await store.hasGraph(shared)).toBe(!isOver);
      if (isOver) await restarted.agent.assertion.create(contextGraphId, name);
    });

  it('is recorded, and its own transaction forgotten, when no node has known that for a week', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    chain.answers.set(txHash, { status: 'not-found' });
    later(6 * 24 * 60 * MINUTE);
    await timerTurn(node.agent);
    expect(await records()).toHaveLength(1);
    later(2 * 24 * 60 * MINUTE);
    const restarted = await startNode();
    await timerTurn(restarted.agent);
    await expectRecorded(restarted, sealed);
  });

  it('is still recorded after a restart, when the node stopped after the timer had learned that its transaction failed', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    chain.answers.set(txHash, { status: 'reverted' });
    const asked = vi.fn();
    vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot').mockImplementationOnce((_id, options) => new Promise((_, reject) => {
      asked();
      options!.signal!.addEventListener('abort', () => reject(options!.signal!.reason));
    }));
    await settleUnconfirmedPublishes(node.agent);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce(), WAIT_MS);
    node.agent['workLifetime'].close();
    await node.agent['workLifetime'].drain();
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    const restarted = await startNode();
    await timerTurn(restarted.agent);
    await expectRecorded(restarted, sealed);
  });

  it('is recorded in the turn that finds the transaction of this node mined and overtaken, also when other content has replaced its private part', async () => {
    const { sealed, ...node } = await timedOutPublish();
    later(16 * MINUTE);
    await reopen(node);
    await edit(node);
    await setPrivatePart('other');
    await sealAndShare(node);
    chain.confirm(sealed);
    const merkleRoot = await storeKnowledgeAssetThroughSync({ store, contextGraphId, scope: createGraphKnowledgeAssetScope(sealed.kaUal, 2),
      triples: [{ subject: 'urn:asset', predicate: 'urn:label', object: '"of another node"', graph: '' }] });
    chain.readKnowledgeAssetVersionSnapshot = async () => ({ latestRoot: ethers.hexlify(merkleRoot), rootCount: 2n,
      latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 9 });
    node.agent.onVersionConfirmed({ contextGraphId, ual: sealed.kaUal, merkleRoot: ethers.hexlify(merkleRoot) });
    await node.agent['workLifetime'].drain();
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));

    await timerTurn(node.agent);

    expect(await records()).toEqual([]);
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: ethers.hexlify(merkleRoot).slice(2) });
    await reopen(node);
    await edit(node);
    expect(await sealAndShare(node)).toMatchObject({ assertionVersion: '3' });
  });

  it('says so when a transaction that is settled cannot be forgotten, and forgets it at the next turn', async () => {
    const { ...node } = await timedOutPublish();
    chain.answers.set(txHash, { status: 'reverted' });
    const debug = vi.spyOn(node.agent['log'], 'debug');
    const remove = vi.spyOn(store, 'deleteByPatternWithoutCount').mockRejectedValueOnce(new Error('the store is busy'));
    await timerTurn(node.agent);
    remove.mockRestore();
    expect(debug.mock.calls.map(([, message]) => message)).toContainEqual(expect.stringMatching(new RegExp(`${txHash} is asked about again: the store is busy`)));
    expect(await records()).toHaveLength(1);

    await timerTurn(node.agent);
    expect(await records()).toEqual([]);
  });

  it('does not keep the timer from the transaction of another asset while the chain does not tell which version is the current one', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    chain.answers.set(txHash, { status: 'not-found' });
    later(3 * MINUTE);
    const { assertion } = node.agent;
    await assertion.create(contextGraphId, 'other');
    await assertion.write(contextGraphId, 'other', { public: { '@id': 'urn:other', 'urn:label': 'other' } } as never);
    const other = await sealAndShare(node, 'other');
    node.send.mockImplementationOnce(async (...[, , options]) => {
      await options!.onPhase?.(`chain:txsigned:tx-${replacedBy}`, 'start');
      throw createRpcTimeoutError(`tx ${replacedBy} timed out waiting for a receipt`, { txHash: replacedBy });
    });
    await expect(node.publish('other')).rejects.toMatchObject({ txHash: replacedBy });
    const current = chain.readKnowledgeAssetVersionSnapshot.bind(chain);
    chain.confirm(other, other.merkleRoot, replacedBy);
    const currentOther = chain.readKnowledgeAssetVersionSnapshot.bind(chain);
    const { promise: answered, resolve: answer } = Promise.withResolvers<void>();
    const asked = vi.fn();
    chain.readKnowledgeAssetVersionSnapshot = async (kaId, options) => {
      if (kaId !== sealed.reservedKaId) return currentOther(kaId, options);
      asked();
      await answered;
      return current(kaId, options);
    };

    let turns = 0;
    const turn = settleUnconfirmedPublishes(node.agent).then(() => { turns++; });
    try {
      await vi.waitFor(() => expect(turns).toBe(1), WAIT_MS);
      expect(await node.history('other')).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(other.merkleRoot).slice(2) });
      await vi.waitFor(() => expect(asked).toHaveBeenCalledOnce(), WAIT_MS);
      expect(await node.history()).toMatchObject({ state: 'promoted' });
    } finally {
      answer();
      await turn;
    }
    await node.agent['workLifetime'].drain();
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
  });

  /** What an endpoint tells that is behind, or on another fork. */
  const outdatedViews: Record<string, { rootCount: bigint; latestRoot: string }> = {
    'the chain does not have it yet': { rootCount: 0n, latestRoot: ethers.ZeroHash },
    'the chain has other content under its number': { rootCount: 1n, latestRoot: `0x${'77'.repeat(32)}` },
  };
  it.each([
    'the chain does not answer', 'the record of the asset cannot be read', 'the record of the asset cannot be written', ...Object.keys(outdatedViews),
  ])('is recorded by the next turn of the timer, without another sync, when at the first one %s', async (failure) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    chain.answers.set(txHash, { status: 'reverted' });
    const failed = vi.fn(() => { throw new Error('busy'); });
    const view = outdatedViews[failure];
    if (view) failed.mockReturnValueOnce({ latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 5, ...view } as never);
    if (failure.startsWith('the chain')) vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot').mockImplementationOnce(async () => failed());
    else if (failure.endsWith('written')) vi.spyOn(node.agent, 'publishedNamedKaVmLifecycleWriter').mockImplementationOnce(async () => failed());
    else {
      const query = store.query.bind(store);
      vi.spyOn(store, 'query').mockImplementation(async (sparql, options) => {
        if (options?.source === 'agent.ownAssetRecords.byUal' && failed.mock.calls.length === 0) failed();
        return query(sparql, options);
      });
    }
    await timerTurn(node.agent);
    expect(failed).toHaveBeenCalledOnce();
    expect(await records()).toHaveLength(1);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it('is not recorded, and its failed transaction forgotten, when the chain already has a later version, which is recorded once a sync brings it', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    chain.answers.set(txHash, { status: 'reverted' });
    let latestRoot = `0x${'77'.repeat(32)}`;
    chain.readKnowledgeAssetVersionSnapshot = async () => ({
      latestRoot, rootCount: 2n, latestAuthor: wallet.address, latestPublisher: wallet.address, blockNumber: 9,
    });
    const warn = vi.spyOn(node.agent['log'], 'warn');
    await timerTurn(node.agent);
    expect(await records()).toEqual([]);
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    expect(warn).not.toHaveBeenCalled();

    latestRoot = ethers.hexlify(await storeKnowledgeAssetThroughSync({
      store, contextGraphId, scope: createGraphKnowledgeAssetScope(sealed.kaUal, 2),
      triples: [{ subject: 'urn:asset', predicate: 'urn:label', object: '"elsewhere"', graph: '' }],
    }));
    node.agent.onVersionConfirmed({ contextGraphId, ual: sealed.kaUal, merkleRoot: latestRoot });
    await node.agent['workLifetime'].drain();
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: latestRoot.slice(2) });
  });

  it('is recorded after a restart with a chain adapter that can tell which version is the current one, without another sync', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    chain.answers.set(txHash, { status: 'reverted' });
    const read = chain.readKnowledgeAssetVersionSnapshot;
    Object.assign(chain, { readKnowledgeAssetVersionSnapshot: undefined });
    const warn = vi.spyOn(node.agent['log'], 'warn');
    for (const turn of [1, 2]) {
      await timerTurn(node.agent);
      expect(await records(), 'the failed transaction is what the timer comes back for').toHaveLength(1);
      expect(await node.history()).toMatchObject({ state: 'promoted' });
      expect(warn.mock.calls.map(([, line]) => line)).toEqual(Array.from({ length: turn }, () => expect.stringContaining('the chain adapter of this node cannot tell')));
    }

    Object.assign(chain, { readKnowledgeAssetVersionSnapshot: read });
    const restarted = await startNode();
    await timerTurn(restarted.agent);
    await expectRecorded(restarted, sealed);
  });

  it('is not recorded while a transaction is open that was signed again under its hash while the timer still looked at the failed one', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    const signedAt = async () => (await readRecords(store, sealed.kaUal)).map(({ signedAtMs }) => signedAtMs);
    const [first] = await signedAt();
    chain.answers.set(txHash, { status: 'reverted' });
    const { promise: looked, resolve: goOn } = Promise.withResolvers<boolean>();
    const look = vi.spyOn(node.agent, 'recordVersionConfirmed').mockImplementationOnce(() => looked);
    await settleUnconfirmedPublishes(node.agent);
    await vi.waitFor(() => expect(look).toHaveBeenCalledOnce(), WAIT_MS);

    later(MINUTE);
    await expect(node.publish()).rejects.toMatchObject({ txHash });
    chain.answers.set(txHash, { status: 'pending-mempool' });
    const again = await signedAt();
    expect(again).toEqual([expect.any(Number)]);
    expect(again[0]).toBeGreaterThan(first!);
    goOn(true);
    await node.agent['workLifetime'].drain();

    expect(await signedAt()).toEqual(again);
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    chain.answers.set(txHash, { status: 'reverted' });
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it('is not recorded while the later signing of a transaction is open, when the timer forgets the failed one beside it', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    const [failed] = await readRecords(store, sealed.kaUal);
    chain.answers.set(txHash, { status: 'reverted' });
    const { promise: looked, resolve: goOn } = Promise.withResolvers<boolean>();
    const look = vi.spyOn(node.agent, 'recordVersionConfirmed').mockImplementationOnce(() => looked);
    await settleUnconfirmedPublishes(node.agent);
    await vi.waitFor(() => expect(look).toHaveBeenCalledOnce(), WAIT_MS);

    later(MINUTE);
    const again = { ...failed!, signedAtMs: Date.now() };
    await keepTransaction(store, again);
    const kept = await readRecords(store, sealed.kaUal);
    expect(kept).toHaveLength(2);
    expect(kept).toEqual(expect.arrayContaining([failed, again]));
    chain.answers.set(txHash, { status: 'pending-mempool' });
    goOn(true);
    await node.agent['workLifetime'].drain();
    expect(await readRecords(store, sealed.kaUal)).toEqual([again]);

    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    chain.answers.set(txHash, { status: 'reverted' });
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it('is not recorded while a second transaction for it is open, although the first one has failed', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.answers.set(txHash, { status: 'pending-mempool' });
    later(16 * MINUTE);
    node.send.mockImplementationOnce(async (...[, , options]) => {
      await options!.onPhase?.(`chain:txsigned:tx-${replacedBy}`, 'start');
      throw createRpcTimeoutError(`tx ${replacedBy} timed out waiting for a receipt`, { txHash: replacedBy });
    });
    await expect(node.publish()).rejects.toMatchObject({ txHash: replacedBy });
    expect(await records()).toHaveLength(2);
    chain.confirm(sealed);
    chain.answers.set(txHash, { status: 'reverted' }).set(replacedBy, { status: 'pending-mempool' });
    await reconcile(node, sealed);

    await timerTurn(node.agent);
    expect(await records()).toHaveLength(1);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    chain.answers.set(replacedBy, { status: 'reverted' });
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it.each([['first', txHash, replacedBy], ['second', replacedBy, txHash]])('is not recorded while one of its two transactions is open, although no node knows the %s one', async (_which, unknown, open) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    await publishWithTwoTransactions(node);
    chain.confirm(sealed);
    chain.answers.delete(unknown);
    chain.answers.set(open, { status: 'pending-mempool' });
    later(5 * MINUTE);
    await reconcile(node, sealed);

    // Both stay kept: an unknown transaction can turn up again.
    await timerTurn(node.agent);
    expect(await records()).toHaveLength(2);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    later(15 * MINUTE);
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  it('is recorded before edited content gets its number, also while no node knows either of two transactions', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    await publishWithTwoTransactions(node);
    await reopen(node);
    await edit(node);
    chain.confirm(sealed);
    chain.answers.clear();
    await reconcile(node, sealed);
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
    later(3 * MINUTE);

    await expectNextPublishIsUpdate(node, sealed);
    expect(await records()).toHaveLength(2); // Either can still turn up.
  });

  it.each(['is found after all', 'is signed and sent again'])('is not recorded while a transaction is open that no node knew before and that %s', async (how) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.answers.clear();
    later(3 * MINUTE);
    await timerTurn(node.agent);
    const isFound = how === 'is found after all';
    if (isFound) {
      chain.answers.set(txHash, { status: 'pending-mempool' });
      await timerTurn(node.agent);
    } else {
      node.send.mockImplementationOnce(async (...[, , options]) => {
        await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
        throw createRpcTimeoutError(`tx ${txHash} timed out waiting for a receipt`, { txHash });
      });
      await expect(node.publish()).rejects.toMatchObject({ txHash });
    }
    chain.confirm(sealed);
    chain.answers.clear();
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'promoted' });

    later(3 * MINUTE);
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  /** An asset whose publish has a confirmed transaction, and what the recovery of its job gets. */
  async function publishJob() {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    const recovery = vi.spyOn(node.agent, 'finalizeRecoveredQueuedKnowledgeAssetVmPublish').mockRejectedValueOnce(new Error('stopped'));
    await timerTurn(node.agent);
    // A job keeps no transaction beside itself.
    await store.deleteByPattern({ graph: RECORDS });
    return { node, sealed, input: recovery.mock.calls[0]![0] };
  }
  /** The transactions that the asset itself has as its receipt. */
  const receipt = () => store.query(`SELECT ?tx WHERE { GRAPH <${META}> {
    <${contextGraphAssertionUri(contextGraphId, wallet.address, name)}> <${ASSERTION_PUBLISH_RECEIPT_PREDICATES.PUBLISHED_AT_TX}> ?tx } }`);

  it('is recorded before the recovery of its queue job, which then adds its receipt', async () => {
    const { node, sealed, input } = await publishJob();
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'published' });
    expect(await receipt()).toMatchObject({ bindings: [] });

    await node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(input);

    await expectRecorded(node, sealed);
    expect(await receipt()).toMatchObject({ bindings: [{ tx: `"${txHash}"` }] });
  });

  it('does not keep the recovery of its queue job from its lock while a sync waits for the chain', async () => {
    const { node, sealed, input } = await publishJob();
    const reads = vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot');
    const answer = chain.readKnowledgeAssetVersionSnapshot.bind(chain);
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const asked = new Promise<void>(resolve => {
      reads.mockImplementationOnce(async (...question) => { resolve(); await slow; return answer(...question); });
    });
    const looked = reconcile(node, sealed);
    await asked;

    await node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(input);

    const isRecorded = async () => {
      expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
      expect(await receipt()).toMatchObject({ bindings: [{ tx: `"${txHash}"` }] });
    };
    await isRecorded();
    release();
    await looked;
    await isRecorded();
  });

  it.each([['names its author', wallet.address], ['is of the default agent', undefined]])(
    'is left to the recovery of its queue job, which tries only once for the lock of the asset, for a job that %s', async (_job, agentAddress) => {
      const { node, sealed, input } = await publishJob();
      const { agent } = node;
      const recover = () => agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish({ ...input, request: { ...input.request, agentAddress } });
      // The first attempt confirms the version here, and stops before it records it. The next one says that it is confirmed.
      vi.spyOn(agent, '_writeQueuedKnowledgeAssetVmPublishReceipt').mockRejectedValueOnce(new Error('store is busy'));
      await expect(recover()).rejects.toThrow('store is busy');
      expect(await receipt()).toMatchObject({ bindings: [] });
      const handler = agent.getOrCreateFinalizationHandler();
      const confirm = handler.handleChainReconciledKC.bind(handler);
      const looked = vi.spyOn(agent, 'recordPublishesElsewhere');
      const during = vi.fn();
      vi.spyOn(handler, 'handleChainReconciledKC').mockImplementationOnce(async (...version) => {
        // A look that has the lock of the asset asks the chain, and gets no answer until the recovery has ended.
        const reads = vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot');
        const asked = new Promise<void>(resolve => {
          reads.mockImplementationOnce(() => { resolve(); return recovered.then(() => null); });
        });
        const outcome = await confirm(...version);
        await Promise.race([asked, agent['workLifetime'].drain()]);
        during({ looks: looked.mock.calls.length, chainReads: reads.mock.calls.length, state: (await node.history())!.state });
        return outcome;
      });
      const recovered: Promise<unknown> = recover().catch((error: unknown) => error);

      expect(await recovered).toBeUndefined();

      // The look saw that the recovery has the asset, and left it alone.
      expect(during.mock.calls).toEqual([[{ looks: 1, chainReads: 0, state: 'promoted' }]]);
      expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
      expect(await receipt()).toMatchObject({ bindings: [{ tx: `"${txHash}"` }] });
      await agent['workLifetime'].drain();
    });

  it('is recorded without another sync when the recovery of its queue job has said that it is here, and then fails', async () => {
    const { node, sealed, input } = await publishJob();
    const { agent } = node;
    const recover = () => agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(input);
    const looked = vi.spyOn(agent, 'recordPublishesElsewhere');
    const during = vi.fn();
    vi.spyOn(agent, '_writeQueuedKnowledgeAssetVmPublishReceipt')
      // The first attempt confirms the version here, and only the next one says that it is confirmed.
      .mockRejectedValueOnce(new Error('store is busy'))
      .mockImplementationOnce(async () => {
        await agent['workLifetime'].drain();
        during({ looks: looked.mock.calls.length, state: (await node.history())!.state });
        throw new Error('store is busy again');
      });
    await expect(recover()).rejects.toThrow('store is busy');
    await agent['workLifetime'].drain();
    expect(looked).not.toHaveBeenCalled();

    await expect(recover()).rejects.toThrow('store is busy again');
    expect(during.mock.calls).toEqual([[{ looks: 1, state: 'promoted' }]]);

    await agent['workLifetime'].drain();
    expect(looked).toHaveBeenCalledTimes(2);
    expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    expect(await receipt()).toMatchObject({ bindings: [] });

    await recover();
    await expectRecorded(node, sealed);
    expect(await receipt()).toMatchObject({ bindings: [{ tx: `"${txHash}"` }] });
  });
});
