// SPDX-License-Identifier: Apache-2.0
/** The timer and whoever replaces the content ask the chain about one transaction, and the older answer comes last. */
import { createRpcTimeoutError, type PublishTransactionResolution } from '@origintrail-official/dkg-chain';
import { PrivateContentStore } from '@origintrail-official/dkg-storage';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { dropNotes, watchOpen } from '../src/internal/settled-publish-look.js';
import { hasOpenPublish, settleBeforeReplacing, settleUnconfirmedPublishes } from '../src/late-publish-record.js';
import { readAllRecords } from '../src/late-publish-store.js';
import { MINUTE, WAIT_MS, contextGraphId, latePublishFixture, replacedBy, txHash } from './_helpers/late-publish.js';
import { timerTurn } from './_helpers/timer-turn.js';

vi.mock('../src/internal/settled-publish-look.js', async (importOriginal) => {
  const look = await importOriginal<typeof import('../src/internal/settled-publish-look.js')>();
  return { ...look, dropNotes: vi.fn(look.dropNotes) };
});

describe('an answer of the chain that comes after a newer one', () => {
  const late = latePublishFixture();
  const { later, records, reconcile, timedOutPublish, expectRecorded, failCatalogUpdateOnce } = late;
  let { store, chain } = late;
  beforeEach(() => { ({ store, chain } = late); });

  /** The next question waits, and is answered later. The ones after it get the chain's answer. */
  function delayNextAnswer() {
    let answer!: (resolution: PublishTransactionResolution) => void;
    const asked = vi.spyOn(chain, 'resolvePublishTransaction')
      .mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    return { asked, isWaiting: () => vi.waitFor(() => expect(asked).toHaveBeenCalledOnce(), WAIT_MS), answer: (resolution: PublishTransactionResolution) => answer(resolution) };
  }
  const setPrivatePart = (value: string) => store.update!(
    `DELETE { GRAPH ?g { ?s <urn:secret> ?o } } INSERT { GRAPH ?g { ?s <urn:secret> "${value}" } } WHERE { GRAPH ?g { ?s <urn:secret> ?o } }`);

  it('does not make the timer forget a transaction that whoever replaces the content has found pending', async () => {
    const { sealed, ...node } = await timedOutPublish();
    later(8 * 24 * 60 * MINUTE);
    const { asked, isWaiting, answer } = delayNextAnswer();
    const turn = settleUnconfirmedPublishes(node.agent);
    await isWaiting();
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await expect(settleBeforeReplacing(node.agent, sealed.kaUal)).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash });
    answer({ status: 'not-found' });
    await turn;
    await node.agent['workLifetime'].drain();
    expect(asked).toHaveBeenCalledTimes(3);
    expect(await records()).toHaveLength(1);
    expect(await hasOpenPublish(node.agent, sealed.kaUal)).toBe(true);

    chain.confirm(sealed);
    for (let next = 0; next < 10; next++) await timerTurn(node.agent); // It asks about old ones only every tenth time.
    await expectRecorded(node, sealed);
  });

  it('is still awaited when the store has not taken it back, and the same transaction is signed again and refused', async () => {
    const { sealed, ...node } = await timedOutPublish();
    later(16 * MINUTE);
    const { isWaiting, answer } = delayNextAnswer();
    const first = await readAllRecords(store);
    const replaces = settleBeforeReplacing(node.agent, sealed.kaUal).catch((error: Error) => error);
    await isWaiting();
    chain.answers.set(txHash, { status: 'reverted' });
    await timerTurn(node.agent);
    expect(await records()).toEqual([]);
    const inserts = vi.spyOn(store, 'insert').mockRejectedValue(new Error('the disk is full'));
    answer({ status: 'pending-mempool' });
    expect(await replaces).toMatchObject({ message: 'the disk is full' });
    inserts.mockRestore();

    chain.answers.set(txHash, { status: 'pending-mempool' });
    const refusal = Object.assign(new Error('insufficient funds for gas * price + value: balance 1, tx cost 2, overshot 1'), { code: 'INSUFFICIENT_FUNDS' });
    node.send.mockImplementationOnce(async (...[, , options]) => {
      await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
      throw refusal;
    });
    await expect(node.publish()).rejects.toBe(refusal);
    expect(await readAllRecords(store), 'the earlier signing is the one that stays').toEqual(first);
    chain.confirm(sealed);
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it('does not make the node forget that the transaction is confirmed, when it had been pending for long before', async () => {
    const { sealed, ...node } = await timedOutPublish();
    later(16 * MINUTE);
    await setPrivatePart('other'); // That of what was published is missing, so it cannot be recorded.
    const { asked, isWaiting, answer } = delayNextAnswer();
    const turn = settleUnconfirmedPublishes(node.agent);
    await isWaiting();
    chain.confirm(sealed);
    await settleBeforeReplacing(node.agent, sealed.kaUal).catch(() => undefined);
    answer({ status: 'pending-mempool' });
    await turn;
    await node.agent['workLifetime'].drain();
    expect(asked).toHaveBeenCalledTimes(3);

    // An endpoint that is behind does not know the transaction. The node knows better, and does not ask.
    chain.answers.set(txHash, { status: 'not-found' });
    await reconcile(node, sealed);
    expect(await node.history()).toMatchObject({ state: 'promoted' });
    expect(asked).toHaveBeenCalledTimes(3);

    await setPrivatePart('hidden');
    chain.confirm(sealed);
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it('does not end the clean-up of a failed transaction that is mined meanwhile, when only its catalog update is still open', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.answers.set(txHash, { status: 'reverted' });
    let goOn = () => {};
    const look = vi.spyOn(node.agent, 'recordVersionConfirmed')
      .mockReturnValueOnce(new Promise((resolve) => { goOn = () => resolve(true); }));
    await settleUnconfirmedPublishes(node.agent);
    await vi.waitFor(() => expect(look).toHaveBeenCalledOnce());
    expect(await hasOpenPublish(node.agent, sealed.kaUal)).toBe(false);

    chain.confirm(sealed);
    failCatalogUpdateOnce(node);
    await expect(settleBeforeReplacing(node.agent, sealed.kaUal), 'the asset is recorded').resolves.toBe(true);
    goOn();
    await node.agent['workLifetime'].drain();
    expect(await records()).toHaveLength(1);
    expect(await hasOpenPublish(node.agent, sealed.kaUal)).toBe(true);

    await timerTurn(node.agent);
    expect(node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish, 'the catalog update is made').toHaveBeenCalledTimes(2);
    await expectRecorded(node, sealed);
  });

  it('leaves no note in memory about a transaction once it is recorded', async () => {
    const { sealed, ...node } = await timedOutPublish();
    const [record] = await readAllRecords(store);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await timerTurn(node.agent);
    const [runtime] = vi.mocked(dropNotes).mock.lastCall!;
    const isNoted = watchOpen(runtime, record!);
    await timerTurn(node.agent);
    chain.confirm(sealed);
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
    const isStillNoted = watchOpen(runtime, record!);
    expect([isNoted(), isStillNoted()]).toEqual([false, true]); // Found open since the first look.

    await timerTurn(node.agent);
    expect(isStillNoted()).toBe(false);
    expect(runtime.released.size).toBe(0);
  });

  it('does not let new content in while the timer has found the transaction pending', async () => {
    const { sealed, ...node } = await timedOutPublish();
    later(5 * MINUTE);
    const { asked, isWaiting, answer } = delayNextAnswer();
    const replaces = settleBeforeReplacing(node.agent, sealed.kaUal);
    replaces.catch(() => {}); // Looked at below.
    await isWaiting();
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await timerTurn(node.agent);
    answer({ status: 'not-found' });
    await expect(replaces).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash });
    expect(asked).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['the only one, whose private part it reads', 1, txHash, 3], ['the last of two', 2, txHash, 3], ['one that it has looked at before that', 2, replacedBy, 3],
    ['one that is too old to wait for, so the version is recorded', 1, txHash, 16],
  ])('looks again when a sync has the store read about a transaction and it is found open meanwhile: %s', async (_which, read, foundOpen, minutes) => {
    const { sealed, ...node } = await timedOutPublish();
    later(minutes * MINUTE);
    if (read === 2) {
      node.send.mockImplementationOnce(async (...[, , options]) => {
        await options!.onPhase?.(`chain:txsigned:tx-${replacedBy}`, 'start');
        throw createRpcTimeoutError(`tx ${replacedBy} timed out waiting for a receipt`, { txHash: replacedBy });
      });
      await expect(node.publish()).rejects.toMatchObject({ txHash: replacedBy });
      later(3 * MINUTE);
    }
    await timerTurn(node.agent); // No node knows any of them.
    expect(await hasOpenPublish(node.agent, sealed.kaUal)).toBe(true);
    chain.confirm(sealed);
    chain.answers.clear();

    // Once the sync knows that the version is the current one, it looks at the transactions for the last time.
    const current = vi.spyOn(chain, 'readKnowledgeAssetVersionSnapshot');
    const looksItself = vi.spyOn(node.agent, 'recordVersionConfirmed').mockResolvedValue(false); // The timer: this is about the sync.
    const readPart = PrivateContentStore.prototype.getKnowledgeAssetPrivateTriples;
    const found = vi.fn();
    let reads = 0;
    const reading = vi.spyOn(PrivateContentStore.prototype, 'getKnowledgeAssetPrivateTriples').mockImplementation(async function (this: PrivateContentStore, ...args) {
      if (current.mock.calls.length > 0 && ++reads === read) {
        chain.answers.set(foundOpen, { status: 'pending-mempool' });
        await settleUnconfirmedPublishes(node.agent);
        found();
      }
      return readPart.apply(this, args);
    });
    try {
      await reconcile(node, sealed);
    } finally {
      reading.mockRestore();
      looksItself.mockRestore();
    }
    expect(found).toHaveBeenCalledOnce();
    expect(await node.history()).toMatchObject({ state: minutes < 15 ? 'promoted' : 'published' });

    chain.answers.set(foundOpen, { status: 'reverted' });
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'published' });
  });

  it.each([
    ['the newer one, whose answer it has already', replacedBy], ['the older one, whose answer it waits for', txHash], ['none', undefined],
  ])('does not let a sync record the version when one of two transactions is found open meanwhile: %s', async (_which, foundOpen) => {
    const { sealed, ...node } = await timedOutPublish();
    later(3 * MINUTE);
    node.send.mockImplementationOnce(async (...[, , options]) => {
      await options!.onPhase?.(`chain:txsigned:tx-${replacedBy}`, 'start');
      throw createRpcTimeoutError(`tx ${replacedBy} timed out waiting for a receipt`, { txHash: replacedBy });
    });
    await expect(node.publish()).rejects.toMatchObject({ txHash: replacedBy });
    later(16 * MINUTE);
    await timerTurn(node.agent);
    expect(await records()).toHaveLength(2);
    await setPrivatePart('other'); // That of what was published is missing.
    chain.confirm(sealed);
    chain.answers.clear();

    // The sync hears that no node knows the newer one, and waits for the answer about the older one.
    let answer!: (resolution: PublishTransactionResolution) => void;
    const asked = vi.spyOn(chain, 'resolvePublishTransaction')
      .mockResolvedValueOnce({ status: 'not-found' }).mockReturnValueOnce(new Promise((resolve) => { answer = resolve; }));
    const sync = reconcile(node, sealed);
    await vi.waitFor(() => expect(asked).toHaveBeenCalledTimes(2), WAIT_MS);
    expect(asked.mock.calls.map(([hash]) => hash)).toEqual([replacedBy, txHash]);
    if (foundOpen) {
      chain.answers.set(foundOpen, { status: 'pending-mempool' });
      await expect(settleBeforeReplacing(node.agent, sealed.kaUal)).rejects.toMatchObject({ txHash: foundOpen });
    }
    answer({ status: 'not-found' });
    await sync;
    expect(await node.history()).toMatchObject({ state: foundOpen ? 'promoted' : 'published' });
    if (!foundOpen) return;

    // It failed after all.
    chain.answers.set(foundOpen, { status: 'reverted' });
    await node.agent.recordVersionConfirmed({ contextGraphId, ual: sealed.kaUal });
    expect(await node.history()).toMatchObject({ state: 'published' });
  });
});
