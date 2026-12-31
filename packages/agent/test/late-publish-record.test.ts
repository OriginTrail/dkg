import { RpcEndpointsExhaustedError, createRpcTimeoutError } from '@origintrail-official/dkg-chain';
import { TripleStoreAsyncLiftPublisher, type DKGPublisher } from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DKGAgent } from '../src/dkg-agent.js';
import { ConfirmedCatalogObligationErrorV1 } from '../src/confirmed-catalog-obligation-error.js';
import { openPublishWait } from '../src/internal/open-publish-wait.js';
import { keepTransaction, readRecords } from '../src/late-publish-store.js';
import { MINUTE, RECORDS, WAIT_MS, contextGraphId, kav10Address, latePublishFixture, name, replacedBy, txHash, wallet } from './_helpers/late-publish.js';
import { openStoreCalls, storeIsQuiet } from './_helpers/open-store-calls.js';
import { timerTurn } from './_helpers/timer-turn.js';

describe('a first publish whose transaction is mined after the wait for it ended', () => {
  const late = latePublishFixture();
  const {
    later, startNode, recordsAtSend, records, META, ownSettings, seal, sealAndShare, reopen, writeFirst, restoreFirst, edit,
    reconcile, expectNextPublishIsUpdate, timedOutPublish, expectRecorded, failCatalogUpdateOnce,
  } = late;
  let { store, chain } = late;
  beforeEach(() => { ({ store, chain } = late); });

  it('is recorded by the timer after a restart, without a second transaction', async () => {
    const { sealed } = await timedOutPublish();
    // The transaction was in the store before it was sent.
    expect(recordsAtSend).toEqual([1]);
    const restarted = await startNode();
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await timerTurn(restarted.agent);
    expect(await restarted.history()).not.toMatchObject({ state: 'published' });

    chain.confirm(sealed);
    await timerTurn(restarted.agent);
    await expectRecorded(restarted, sealed);
    // Its access settings are among the node's own, as after a publish in time.
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'ownerOnly', publisherPeerId: 'peer', allowedPeers: [] });
    expect(restarted.send).not.toHaveBeenCalled();
  });

  it.each(['beside', 'instead of'] as const)('takes its access settings from the kept transaction, with others %s them in the metadata', async (place) => {
    const { sealed, ...node } = await timedOutPublish();
    const row = (predicate: string, value: string) => ({ graph: META, subject: sealed.kaUal, predicate: `http://dkg.io/ontology/${predicate}`, object: `"${value}"` });
    const handler = node.agent.getOrCreateFinalizationHandler();
    const write = handler.handleChainReconciledKC.bind(handler);
    const written = vi.spyOn(handler, 'handleChainReconciledKC').mockImplementation(async (...input) => {
      const outcome = await write(...input);
      if (place === 'instead of') await store.deleteByPattern({ graph: META, subject: sealed.kaUal, predicate: 'http://dkg.io/ontology/accessPolicy' });
      await store.insert([row('accessPolicy', 'allowList'), row('allowedPeer', 'peer-x')]);
      return outcome;
    });
    chain.confirm(sealed);
    await timerTurn(node.agent);
    expect(written).toHaveBeenCalledOnce();
    await expectRecorded(node, sealed);
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'ownerOnly', publisherPeerId: 'peer', allowedPeers: [] });
  });

  it('is recorded and returned when the user publishes again', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.answers.set(txHash, { status: 'pending-awaiting-confirmation' });
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash,
      message: expect.stringContaining('No second transaction was sent') });

    chain.confirm(sealed);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', ual: sealed.kaUal, kaId: sealed.reservedKaId,
      onChainResult: { txHash, blockNumber: 7 } });
    await expectRecorded(node, sealed);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it('is recorded when chain reconciliation has already moved its public content to verified memory', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    chain.confirm(sealed);
    await reconcile(node, sealed);
    expect(await node.history()).not.toMatchObject({ state: 'published' });

    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
    await expectRecorded(node, sealed);
    expect(await ownSettings(sealed.kaUal)).toEqual({ accessPolicy: 'public', publisherPeerId: 'peer', allowedPeers: [] });
  });

  it('is not recorded when the transaction carries other content', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.confirm(sealed, new Uint8Array(32).fill(9));
    await timerTurn(node.agent);
    await expect(node.publish()).rejects.toThrow('does not match queued seal');
    expect(await node.history()).not.toMatchObject({ state: 'published' });
    expect(await node.publisher.hasSwmShareComplete(contextGraphId, name, wallet.address)).toBe(true);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it.each([['reverted', 0], ['not-found', 2 * MINUTE], ['pending-mempool', 15 * MINUTE]] as const)(
    'can be sent again when the transaction is %s after %i ms, not before', async (status, wait) => {
      const node = await timedOutPublish();
      chain.answers.set(txHash, { status });
      if (wait > 0) {
        later(wait - 5_000);
        await expect(node.publish()).rejects.toThrow(/No second transaction was sent.*publish again after 20/);
        expect(node.send).toHaveBeenCalledOnce();
        vi.useRealTimers();
        later(wait + 5_000);
      }
      await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT' });
      expect(node.send).toHaveBeenCalledTimes(2);
    });

  describe('when an endpoint refuses the transaction for funds', () => {
    const refusal = Object.assign(new Error('insufficient funds for gas * price + value: balance 1, tx cost 2, overshot 1'),
      { code: 'INSUFFICIENT_FUNDS' });
    /** What the chain adapter reports when another endpoint may have taken the transaction before the refusal. */
    const unknownOutcome = new RpcEndpointsExhaustedError(
      `V10 publish broadcast failed on all configured RPC endpoints for tx ${replacedBy}: This operation was aborted`,
      { txHash: replacedBy, mayHaveBeenAccepted: true });

    /** The first publish of the asset was dropped by the chain; the next one signs `hashes` and ends with `error`. */
    async function endedPublish(error: Error, ...hashes: string[]) {
      const node = await timedOutPublish();
      chain.answers.set(txHash, { status: 'reverted' });
      node.send.mockImplementationOnce(async (_graph, _selection, options) => {
        for (const [index, hash] of hashes.entries()) {
          await options!.onPhase?.(`chain:${index === 0 ? 'txsigned' : 'txreplaced'}:tx-${hash}`, 'start');
        }
        throw error;
      });
      await expect(node.publish()).rejects.toBe(error);
      return node;
    }

    it('sends a repeat at once', async () => {
      const node = await endedPublish(refusal, replacedBy);
      expect(await records()).toEqual([]);
      await expect(node.publish()).rejects.toThrow('timed out waiting for a receipt');
      expect(node.send).toHaveBeenCalledTimes(3);
    });

    it.each([
      ['another endpoint may have taken it', unknownOutcome, [replacedBy]],
      ['the publish also sent a speed-up', refusal, [replacedBy, `0x${'01'.repeat(32)}`]],
    ] as const)('still holds a repeat back when %s', async (_case, error, hashes) => {
      const node = await endedPublish(error, ...hashes);
      expect(await records()).toHaveLength(hashes.length);
      await expect(node.publish()).rejects.toThrow('No second transaction was sent');
      expect(node.send).toHaveBeenCalledTimes(2);
    });

    it('still keeps the hash when an earlier publish had signed the same transaction', async () => {
      const node = await timedOutPublish();
      const earlier = await readRecords(store);
      later(3 * MINUTE);
      node.send.mockImplementationOnce(async (_graph, _selection, options) => {
        await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
        expect(await readRecords(store)).toHaveLength(2);
        throw refusal;
      });
      await expect(node.publish()).rejects.toBe(refusal);
      expect(await readRecords(store)).toEqual(earlier);
    });
  });

  it('is recorded when the same content was shared again meanwhile', async () => {
    const { sealed, ...node } = await timedOutPublish();
    await reopen(node);
    await sealAndShare(node);
    chain.confirm(sealed);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
    await expectRecorded(node, sealed);
  });

  it('is recorded beside a draft that was re-opened meanwhile, whose publish is then an update', async () => {
    const { sealed, ...node } = await timedOutPublish();
    await reopen(node);
    await edit(node);
    chain.confirm(sealed);
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    expect(await records()).toEqual([]);
    await expectNextPublishIsUpdate(node, sealed);
  });

  it.each([false, true])('is recorded beside edited content that was shared meanwhile, whose publish is then an update (catalog update fails: %s)', async (catalogFails) => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    await reopen(node);
    await edit(node);
    chain.confirm(sealed);
    await reconcile(node, sealed);
    // The transaction itself is not found for a while, so the edited content is shared without waiting for it. That the
    // version is here already is not recorded, because the store is busy. That does not fail the share.
    chain.answers.delete(txHash);
    later(3 * MINUTE);
    const written = vi.spyOn(node.agent, 'publishedNamedKaVmLifecycleWriter').mockRejectedValue(new Error('the store is busy'));
    const warned = vi.spyOn(node.agent['log'], 'warn');
    const edited = await sealAndShare(node);
    expect(written).toHaveBeenCalled();
    expect(warned).toHaveBeenCalledWith(expect.anything(), expect.stringContaining('is not recorded as published yet: the store is busy'));
    written.mockRestore();
    expect(await node.history()).toMatchObject({ state: 'promoted', swmCurrentAssertion: ethers.hexlify(edited.merkleRoot).slice(2) });
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
    chain.confirm(sealed);
    if (catalogFails) failCatalogUpdateOnce(node);

    await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE',
      message: expect.stringContaining('is an update of it') });
    expect(await node.history()).toMatchObject({ vmCurrentAssertion: ethers.hexlify(sealed.merkleRoot).slice(2) });
    expect(await node.publisher.hasSwmShareComplete(contextGraphId, name, wallet.address)).toBe(true);
    expect(await records()).toHaveLength(catalogFails ? 1 : 0);
    await timerTurn(node.agent);
    expect(await records()).toEqual([]);
    await reopen(node);
    await expectNextPublishIsUpdate(node, sealed);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it('holds back edited content, and is recorded once its own content, which that replaced, is shared again', async () => {
    const { sealed, ...node } = await timedOutPublish({ withPrivatePart: false });
    await reopen(node);
    await edit(node);
    // No node knows the transaction for a while, so newer content is shared. Then it turns up again.
    later(3 * MINUTE);
    await sealAndShare(node);
    chain.answers.set(txHash, { status: 'pending-mempool' });
    await expect(node.publish()).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash });

    chain.confirm(sealed);
    await timerTurn(node.agent);
    await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE',
      message: expect.stringContaining('you need your own copy of that content') });
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
    expect(await records()).toHaveLength(1);

    await restoreFirst(node, false);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
    await expectRecorded(node, sealed);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it('is not recorded while its private part is replaced by that of a newer finalized draft', async () => {
    const { sealed, ...node } = await timedOutPublish();
    await reopen(node);
    await node.agent.assertion.write(contextGraphId, name, { private: { '@id': 'urn:asset', 'urn:more': 'hidden' } } as never);
    later(3 * MINUTE);
    await seal(node);
    chain.confirm(sealed);
    await timerTurn(node.agent);
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
    expect(await records()).toHaveLength(1);

    await node.agent.assertion.promote(contextGraphId, name);
    await expect(node.publish()).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE',
      message: expect.stringContaining('no longer holds the private part') });
    await restoreFirst(node, true);
    await expect(node.publish()).resolves.toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
    await expectRecorded(node, sealed);
    await node.agent.assertion.pullFrom(contextGraphId, name, 'vm', { onConflict: 'replace' });
    expect(await node.agent.assertion.queryPrivate(contextGraphId, name)).toHaveLength(1);
    expect(node.send).toHaveBeenCalledOnce();
  });

  it('is not recorded with a private part that is not its own, though its draft and share are unchanged', async () => {
    const { sealed, ...node } = await timedOutPublish();
    await store.update!(`DELETE { GRAPH ?g { ?s <urn:secret> ?o } } INSERT { GRAPH ?g { ?s <urn:secret> "other" } } WHERE { GRAPH ?g { ?s <urn:secret> ?o } }`);
    chain.confirm(sealed);
    await expect(node.publish()).rejects.toThrow('no longer holds the private part of the published version');
    expect(await node.history()).not.toHaveProperty('vmCurrentAssertion', expect.any(String));
    expect(await records()).toHaveLength(1);
  });

  /** Transactions of other assets that are kept as well, the first one signed at `signedAtMs`. */
  async function keepOthers(count: number, signedAtMs: number): Promise<string[]> {
    const [own] = await readRecords(store);
    const others = Array.from({ length: count }, (_, index) => ({ ...own!, txHash: `0x${(index + 1).toString(16).padStart(64, '0')}`,
      signedAtMs: signedAtMs + index, request: { ...own!.request, kaUal: `${own!.request.kaUal}${index}` } }));
    for (const other of others) await keepTransaction(store, other);
    return others.map((other) => other.txHash);
  }

  it('is recorded in the next turn also when a whole turn of others failed, and only wait to be forgotten', async () => {
    const { sealed, ...node } = await timedOutPublish();
    const others = await keepOthers(20, Date.now() - 30 * MINUTE);
    for (const hash of others) chain.answers.set(hash, { status: 'reverted' });
    const look = vi.spyOn(node.agent, 'recordVersionConfirmed').mockResolvedValue(false); // The chain doesn't answer.
    await timerTurn(node.agent);
    expect(look).toHaveBeenCalledTimes(20);
    expect(await records()).toHaveLength(21);

    chain.confirm(sealed);
    await timerTurn(node.agent);
    expect(await node.history()).toMatchObject({ state: 'published' });
    expect((await readRecords(store)).map((record) => record.txHash).sort(), 'the others are looked at again').toEqual(others);
    look.mockResolvedValue(true);
    for (let turn = 0; turn < 2; turn++) await timerTurn(node.agent);
    expect(await records()).toEqual([]);
  });

  it('gives every old transaction a turn when there are more than one turn asks about', async () => {
    const { agent } = await timedOutPublish();
    const hashes = await keepOthers(45, Date.now() - 120 * MINUTE);
    const ask = vi.spyOn(chain, 'resolvePublishTransaction');
    const asked = () => new Set(ask.mock.calls.map(([hash]) => hash));
    await timerTurn(agent);
    expect(asked()).toEqual(new Set(hashes.slice(0, 20)));
    for (let turn = 1; turn <= 20; turn++) await timerTurn(agent);
    expect(asked()).toEqual(new Set([txHash, ...hashes]));
  });

  it('is sent when its record cannot be written, and the write is tried again', async () => {
    const insert = store.insert.bind(store);
    let failures = 1;
    vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
      if (quads[0]?.graph === RECORDS && failures-- > 0) throw new Error('store is busy');
      return insert(quads, ...rest);
    });
    await timedOutPublish();
    expect(recordsAtSend).toEqual([0]);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1), { timeout: 4_000 });
  });

  it.each([[1, 'before the send'], [2, 'beside the send']])('is kept when the first reads of what it publishes fail (%i), %s', async (failures) => {
    const read = vi.spyOn(DKGAgent.prototype, 'resolveFinalizedAssertionVmPublishIntent');
    for (let i = 0; i < failures; i++) read.mockRejectedValueOnce(new Error('store is busy'));
    const { sealed, ...node } = await timedOutPublish();
    expect(recordsAtSend).toEqual([failures === 1 ? 1 : 0]);
    await vi.waitFor(async () => expect(await records()).toHaveLength(1), { timeout: 4_000 });
    chain.confirm(sealed);
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  it('is not kept with content that is not the one it carries', async () => {
    const read = vi.spyOn(DKGAgent.prototype, 'resolveFinalizedAssertionVmPublishIntent');
    const other = { sealMerkleRoot: `0x${'99'.repeat(32)}` } as Awaited<ReturnType<DKGAgent['resolveFinalizedAssertionVmPublishIntent']>>;
    read.mockRejectedValueOnce(new Error('store is busy')).mockResolvedValue(other);
    await timedOutPublish();
    await new Promise(resolve => setTimeout(resolve, 1_500));
    expect(await records()).toEqual([]);
  });

  it('is sent after five seconds when the write of its record hangs', async () => {
    const insert = store.insert.bind(store);
    let release = () => {};
    vi.spyOn(store, 'insert').mockImplementation(async (quads, ...rest) => {
      if (quads[0]?.graph === RECORDS) {
        await new Promise<void>(resolve => { release = resolve; });
      }
      return insert(quads, ...rest);
    });
    const started = performance.now();
    await timedOutPublish();
    expect(performance.now() - started).toBeGreaterThan(4_900);
    expect(recordsAtSend).toEqual([0]);
    release();
    await vi.waitFor(async () => expect(await records()).toHaveLength(1), { timeout: WAIT_MS });
  }, 15_000);

  it('leaves no record of the transactions it replaced', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.answers.set(txHash, { status: 'reverted' });
    node.send.mockImplementationOnce(async (_graph, _selection, options) => {
      await options!.onPhase?.(`chain:txsigned:tx-${txHash}`, 'start');
      await options!.onPhase?.(`chain:txreplaced:tx-${replacedBy}`, 'start');
      throw createRpcTimeoutError('timed out', { txHash: replacedBy });
    });
    await expect(node.publish()).rejects.toMatchObject({ txHash: replacedBy });
    expect(await records()).toHaveLength(2);
    chain.answers.delete(txHash);
    chain.confirm(sealed, sealed.merkleRoot, replacedBy);
    await expect(node.publish()).resolves.toMatchObject({ onChainResult: { txHash: replacedBy } });
    await expectRecorded(node, sealed);
  });

  it('is asked about once when a timer turn starts before the last one ended', async () => {
    const { agent } = await timedOutPublish();
    const ask = vi.spyOn(chain, 'resolvePublishTransaction').mockImplementationOnce(async () => {
      await timerTurn(agent);
      return { status: 'pending-mempool' };
    });
    await timerTurn(agent);
    expect(ask).toHaveBeenCalledOnce();
  });

  it('is left alone until the publish of the asset ended', async () => {
    const node = await timedOutPublish();
    chain.answers.set(txHash, { status: 'pending-mempool' });
    later(16 * MINUTE);
    let end = () => {};
    const open = new Promise<void>(resolve => { end = resolve; });
    node.send.mockImplementationOnce(async () => { await open; throw new Error('ended'); });
    const publish = node.publish().catch((error: Error) => error.message);
    await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2), { timeout: WAIT_MS });
    const ask = vi.spyOn(chain, 'resolvePublishTransaction');
    await timerTurn(node.agent);
    expect(ask).not.toHaveBeenCalled();
    end();
    expect(await publish).toBe('ended');
    await timerTurn(node.agent);
    expect(ask).toHaveBeenCalledOnce();
  });

  describe('when a second request for the asset arrives while the first one still publishes', () => {
    /** The first request has begun to send. `end` lets it go on with `outcome`, once the second one has come to it. */
    async function publishing(outcome: () => Promise<never>) {
      const unanswered = openStoreCalls(store);
      const node = await startNode();
      await node.agent.assertion.create(contextGraphId, name);
      await writeFirst(node, false);
      const sealed = await sealAndShare(node);
      let end = () => {};
      const open = new Promise<void>(resolve => { end = resolve; });
      node.send.mockImplementation(async () => { await open; return outcome(); });
      const first = node.publish();
      await vi.waitFor(() => expect(node.send).toHaveBeenCalledOnce(), { timeout: WAIT_MS });
      return { ...node, sealed, first, end: async () => { await storeIsQuiet(unanswered); end(); } };
    }

    it('gives the second one the result of the first, and sends one transaction', async () => {
      const onChainResult = { txHash, blockNumber: 7, batchId: 1n };
      const node = await publishing(async () => ({ status: 'confirmed', kaId: 1n, ual: 'did:dkg:x', kaManifest: [], onChainResult }) as never);
      const clear = vi.spyOn(node.publisher, 'clearRemainingSharedMemory').mockResolvedValue(undefined as never);
      const second = node.agent.publishFromFinalizedAssertion(contextGraphId, name, { clearSharedMemoryAfter: true });
      await node.end();
      const results = await Promise.all([node.first, second]);
      for (const result of results) expect(result).toMatchObject({ status: 'confirmed', onChainResult: { txHash } });
      expect(node.send).toHaveBeenCalledOnce();
      // Asked for by the second request only.
      expect(clear).toHaveBeenCalledOnce();
    });

    it('gives the second one the error of the first, after which a new request sends again', async () => {
      const node = await publishing(async () => { throw new Error('refused'); });
      const second = node.publish();
      await node.end();
      await expect(node.first).rejects.toThrow('refused');
      await expect(second).rejects.toThrow('refused');
      expect(node.send).toHaveBeenCalledOnce();
      await expect(node.publish()).rejects.toThrow('refused');
      expect(node.send).toHaveBeenCalledTimes(2);
    });

    it.each([
      ['epochs', () => ({ publishEpochs: 12 })],
      ['pricing', () => ({ pricingPolicy: 'full-content' as const })],
      ['publisher identity', () => ({ publisherNodeIdentityIdOverride: 5n })],
      ['wallet', (node: { publisher: DKGPublisher }) => ({ publisherOverride: Object.create(node.publisher) as DKGPublisher })],
    ])('asks the second one to try again when it names another %s', async (_, options) => {
      const node = await publishing(async () => { throw new Error('refused'); });
      await expect(node.agent.publishFromFinalizedAssertion(contextGraphId, name, options(node)))
        .rejects.toMatchObject({ code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' });
      const same = node.agent.publishFromFinalizedAssertion(contextGraphId, name);
      await node.end();
      for (const request of [node.first, same]) await expect(request).rejects.toThrow('refused');
      expect(node.send).toHaveBeenCalledOnce();
    });

    it('asks the second one to try again when the content is another by then', async () => {
      const node = await publishing(async () => { throw new Error('refused'); });
      await reopen(node);
      await edit(node);
      const { timeoutMs } = openPublishWait;
      openPublishWait.timeoutMs = 0;
      await expect(sealAndShare(node)).rejects.toMatchObject({ code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS',
        message: expect.stringContaining('Nothing was changed') });
      openPublishWait.timeoutMs = timeoutMs;
      expect(node.send).toHaveBeenCalledOnce();
      await node.end();
      await expect(node.first).rejects.toThrow('refused');
    });
  });

  it('leaves an asset alone while its own publish still waits', async () => {
    const { sealed, ...node } = await timedOutPublish();
    chain.answers.set(txHash, { status: 'reverted' });
    node.send.mockImplementationOnce(async (_graph, _selection, options) => {
      await options!.onPhase?.(`chain:txreplaced:tx-${txHash}`, 'start');
      chain.confirm(sealed);
      await timerTurn(node.agent);
      throw new Error((await node.history())!.state);
    });
    await expect(node.publish()).rejects.not.toThrow('published');
    await timerTurn(node.agent);
    await expectRecorded(node, sealed);
  });

  describe('and a queued publish of the same content', () => {
    const queued = ({ agent }: { agent: DKGAgent }) => agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name);
    /** What the queue asks before it prepares a publish. */
    const preflight = async (node: { agent: DKGAgent }, request?: Awaited<ReturnType<typeof queued>>) =>
      node.agent.preflightQueuedKnowledgeAssetVmPublishExecution(request ?? await queued(node));
    const waits = { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' };

    it('is finished by its job when the transaction is mined after ten minutes', async () => {
      const { sealed, ...node } = await timedOutPublish();
      chain.answers.set(txHash, { status: 'pending-mempool' });
      const start = 1_000_000;
      let now = start;
      const queue = new TripleStoreAsyncLiftPublisher(store, { now: () => now, rand: () => 0.5, knowledgeAssetVmPublishHandler: {
        preflight: async ({ request }) => node.agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
        execute: async () => { throw new Error('nothing may be sent'); },
      } });
      const jobId = await queue.enqueueKnowledgeAssetVmPublish(await queued(node));
      while (now < start + 600_000) {
        const job = await queue.processNext('wallet');
        expect(job).toMatchObject({ jobId, status: 'failed', failure: { code: 'workspace_unavailable' }, retries: { retryCount: 0 } });
        now = job!.timestamps.nextRetryAt!;
      }
      chain.confirm(sealed);
      expect(await queue.processNext('wallet')).toMatchObject({ jobId, status: 'finalized' });
      await expectRecorded(node, sealed);
    });

    it('waits while the transaction is open, and finds the asset published once it is mined', async () => {
      const { sealed, ...node } = await timedOutPublish();
      const request = await queued(node);
      chain.answers.set(txHash, { status: 'pending-mempool' });
      await expect(preflight(node, request)).rejects.toMatchObject({ ...waits, message: expect.stringContaining(txHash) });
      vi.spyOn(chain, 'resolvePublishTransaction').mockRejectedValueOnce(new Error('no answer'));
      await expect(preflight(node, request)).rejects.toMatchObject(waits);
      chain.confirm(sealed);
      await expect(preflight(node, request)).resolves.toEqual({ action: 'noop', reason: 'already-published' });
      await expectRecorded(node, sealed);
    });

    it('finds the asset published when only its catalog update is still open', async () => {
      const { sealed, ...node } = await timedOutPublish();
      const request = await queued(node);
      chain.confirm(sealed);
      const finalize = node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish.bind(node.agent);
      node.agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish = async (input) => {
        await finalize(input);
        throw Object.assign(Object.create(ConfirmedCatalogObligationErrorV1.prototype), { message: 'catalog' });
      };
      await expect(preflight(node, request)).resolves.toMatchObject({ action: 'noop' });
    });

    it('is sent when the transaction was refused by the chain', async () => {
      const node = await timedOutPublish();
      chain.answers.set(txHash, { status: 'reverted' });
      await expect(preflight(node)).resolves.toEqual({ action: 'execute' });
    });

    it('is out of date when the mined transaction carried other content', async () => {
      const { sealed, ...node } = await timedOutPublish();
      await reopen(node);
      await edit(node);
      later(3 * MINUTE);
      await sealAndShare(node);
      const request = await queued(node);
      chain.confirm(sealed);
      await expect(preflight(node, request)).rejects.toMatchObject({ code: 'PUBLISH_INTENT_STALE' });
    });

    it('waits while a publish without a job runs, before and after its preflight', async () => {
      const node = await timedOutPublish();
      const request = await queued(node);
      chain.answers.set(txHash, { status: 'reverted' });
      let end = () => {};
      const open = new Promise<void>(resolve => { end = resolve; });
      node.send.mockImplementationOnce(async () => { await open; throw new Error('ended'); });
      const direct = node.publish().catch((error: Error) => error.message);
      await vi.waitFor(() => expect(node.send).toHaveBeenCalledTimes(2), { timeout: WAIT_MS });
      await expect(preflight(node, request)).rejects.toMatchObject(waits);
      await expect(node.agent.publishQueuedKnowledgeAssetVmPublish(request, {} as never)).rejects.toMatchObject(waits);
      end();
      expect(await direct).toBe('ended');
      await expect(preflight(node, request)).resolves.toEqual({ action: 'execute' });
    });

    it('holds back a publish without a job while it runs, and while its transaction is open', async () => {
      const node = await timedOutPublish();
      const request = await queued(node);
      chain.answers.set(txHash, { status: 'reverted' });
      const queue = new TripleStoreAsyncLiftPublisher(store, { knowledgeAssetVmPublishHandler: {
        execute: async ({ request: job, publishOptions }) => {
          await node.agent.publishQueuedKnowledgeAssetVmPublish(job, { get quads(): never { throw new Error('prepared'); } } as never)
            .catch((error: Error) => { expect(error.message).toBe('prepared'); });
          await publishOptions.onBeforeBroadcast!({ txHash: replacedBy, nonce: 1, operationKind: 'create' } as never);
          throw new Error('timed out');
        },
      } });
      const jobId = await queue.enqueueKnowledgeAssetVmPublish(request);

      // While the queue prepares its publish.
      let end = () => {};
      const open = new Promise<void>(resolve => { end = resolve; });
      const running = node.agent.publishQueuedKnowledgeAssetVmPublish.bind(node.agent);
      vi.spyOn(chain, 'getKnowledgeAssetsLifecycleAddress').mockImplementationOnce(async () => { await open; return kav10Address; });
      const preparing = running(request, { quads: [] } as never).catch(() => 'over');
      await expect(node.publish()).rejects.toMatchObject(waits);
      end();
      expect(await preparing).toBe('over');

      expect(await queue.processNext('wallet')).toMatchObject({ jobId, status: 'broadcast' });
      await expect(node.publish()).rejects.toMatchObject({ code: 'LIFT_JOB_PENDING_CHAIN_PROOF', existingJobId: jobId, retryable: true });
      expect(node.send).toHaveBeenCalledOnce();
    });
  });

  describe('before its content is replaced', () => {
    it('is recorded with that content once it is mined, so what follows is an update', async () => {
      const { sealed, ...node } = await timedOutPublish();
      chain.confirm(sealed);
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(true);
      await expectRecorded(node, sealed);
      await node.publisher.assertionReopenEmpty(contextGraphId, name, wallet.address);
      await edit(node);
      await expectNextPublishIsUpdate(node, sealed);
      expect(node.send).toHaveBeenCalledOnce();
    });

    it.each([['pending-mempool', 60 * MINUTE], ['pending-awaiting-confirmation', 60 * MINUTE], ['not-found', MINUTE]] as const)(
      'keeps the content while the transaction is %s after %i ms', async (status, wait) => {
        const { sealed, ...node } = await timedOutPublish();
        chain.answers.set(txHash, { status });
        later(wait);
        await expect(node.agent.settleOpenPublish(sealed.kaUal)).rejects.toMatchObject({ code: 'RPC_TIMEOUT', txHash,
          message: expect.stringContaining('keeps its content for now') });
        expect(await records()).toHaveLength(1);
      });

    it.each([['reverted', 0], ['not-found', 3 * MINUTE]] as const)(
      'may be replaced when the transaction is %s after %i ms', async (status, wait) => {
        const { sealed, ...node } = await timedOutPublish();
        chain.answers.set(txHash, { status });
        later(wait);
        await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(false);
      });

    it('keeps the content while the chain gives no answer, or the mined transaction cannot be recorded yet', async () => {
      const { sealed, ...node } = await timedOutPublish();
      const ask = vi.spyOn(chain, 'resolvePublishTransaction').mockRejectedValueOnce(new Error('no endpoint answers'));
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).rejects.toThrow('no endpoint answers');
      ask.mockRestore();
      chain.confirm(sealed, new Uint8Array(32).fill(9));
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).rejects.toThrow('is not recorded as published yet');
      expect(await records()).toHaveLength(1);
    });

    it('may be replaced when only the catalog update is open, which stays with the timer', async () => {
      const { sealed, ...node } = await timedOutPublish();
      chain.confirm(sealed);
      failCatalogUpdateOnce(node);
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(true);
      expect(await node.history()).toMatchObject({ state: 'published' });
      expect(await records()).toHaveLength(1);
      await timerTurn(node.agent);
      await expectRecorded(node, sealed);
    });

    it('asks no chain when no transaction is open, and no store once that is known', async () => {
      const { sealed, ...node } = await timedOutPublish();
      await store.dropGraph(RECORDS);
      const ask = vi.spyOn(chain, 'resolvePublishTransaction');
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(false);
      await timerTurn(node.agent);
      const query = vi.spyOn(store, 'query');
      await expect(node.agent.settleOpenPublish(sealed.kaUal)).resolves.toBe(false);
      expect(query).not.toHaveBeenCalled();
      expect(ask).not.toHaveBeenCalled();
    });

    it('finds the open transaction also while a timer turn reads the records', async () => {
      const { sealed, ...node } = await timedOutPublish();
      chain.answers.set(txHash, { status: 'pending-mempool' });
      const query = store.query.bind(store);
      let during: Promise<unknown> | undefined;
      vi.spyOn(store, 'query').mockImplementationOnce(async (...args) => {
        during = node.agent.settleOpenPublish(sealed.kaUal).catch((error: { code?: string }) => error.code);
        await during;
        return query(...args);
      });
      await timerTurn(node.agent);
      expect(await during).toBe('RPC_TIMEOUT');
    });
  });

  describe('when the node stopped before it marked the confirmed asset', () => {
    const forget = () => vi.spyOn(store, 'deleteByPatternWithoutCount');
    /** The published copy and its record are written; the record of the transaction is still there. */
    async function confirmedNotMarked() {
      const { sealed, ...first } = await timedOutPublish({ withPrivatePart: false });
      chain.confirm(sealed);
      await reconcile(first, sealed);
      expect(await first.history()).toMatchObject({ state: 'promoted' });
      expect(await records()).toHaveLength(1);
      return { ...await startNode(), sealed };
    }

    it('drops the record with the mark', async () => {
      const { sealed, ...node } = await confirmedNotMarked();
      const ask = vi.spyOn(chain, 'resolvePublishTransaction');
      await expect(node.agent.finishConfirmedPublish(contextGraphId, name)).resolves.toBe(true);
      await expectRecorded(node, sealed);
      expect(ask).not.toHaveBeenCalled();
    });

    /** The first version is marked, but its record stays. Then the second version is published. */
    async function replacedWithRecordLeft() {
      const { sealed, ...node } = await confirmedNotMarked();
      const remove = store.deleteByPatternWithoutCount.bind(store);
      const fault = forget().mockImplementation(async (pattern, ...rest) => {
        if (pattern.graph === RECORDS) throw new Error('store is busy');
        return remove(pattern, ...rest);
      });
      await expect(node.agent.finishConfirmedPublish(contextGraphId, name)).resolves.toBe(true);
      fault.mockRestore();
      await node.publisher.assertionReopenEmpty(contextGraphId, name, wallet.address);
      await edit(node);
      const second = await sealAndShare(node);
      const snapshot = { latestRoot: ethers.hexlify(second.merkleRoot), rootCount: 2n, latestAuthor: wallet.address,
        latestPublisher: wallet.address, blockNumber: 9 };
      const onChain = (value: Partial<typeof snapshot> | null) => {
        chain.readKnowledgeAssetVersionSnapshot = async () => value && { ...snapshot, ...value };
      };
      onChain({});
      chain.getMerkleRootCount = async () => 2n;
      chain.getLatestMerkleRoot = async () => second.merkleRoot;
      await reconcile(node, second);
      await expect(node.agent.finishConfirmedPublish(contextGraphId, name)).resolves.toBe(true);
      expect(await node.history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(second.merkleRoot).slice(2) });
      expect(await records()).toHaveLength(1);
      const { info } = node.agent['log'] as unknown as { info: ReturnType<typeof vi.fn> };
      const dropped = () => info.mock.calls.filter(([, line]) => String(line).includes('is no longer kept'));
      return { ...node, sealed, second, onChain, dropped };
    }

    it('drops a record that stayed once a newer version is published, with one line in the log', async () => {
      const { agent, history, dropped, second } = await replacedWithRecordLeft();
      const finalize = vi.spyOn(agent, 'finalizeRecoveredQueuedKnowledgeAssetVmPublish');
      await timerTurn(agent);
      expect(await records()).toEqual([]);
      expect(finalize).not.toHaveBeenCalled();
      await timerTurn(agent);
      expect(dropped()).toHaveLength(1);
      expect(await history()).toMatchObject({ state: 'published', vmCurrentAssertion: ethers.hexlify(second.merkleRoot).slice(2) });
    });

    it.each([
      ['has only the first version', { rootCount: 1n }],
      ['names other content', { latestRoot: `0x${'99'.repeat(32)}` }],
      ['gives no answer', null],
    ])('keeps the record while the chain %s', async (_case, answer) => {
      const { agent, dropped, onChain } = await replacedWithRecordLeft();
      onChain(answer);
      await timerTurn(agent);
      expect(await records()).toHaveLength(1);
      expect(dropped()).toEqual([]);
    });

    it('keeps the record while the node names other content without a newer version of its own', async () => {
      const { agent, dropped, sealed } = await replacedWithRecordLeft();
      await store.deleteByPattern({ subject: sealed.kaUal, predicate: 'http://dkg.io/ontology/assertionVersion' });
      await timerTurn(agent);
      expect(await records()).toHaveLength(1);
      expect(dropped()).toEqual([]);
    });
  });
});

describe('a publish transaction that an earlier release has kept', () => {
  const late = latePublishFixture();

  it('is recorded and forgotten after the update of the node', async () => {
    // What release 10.2.7 has written, field by field. It must not come from the code that writes these records now.
    const kept = {
      txHash: '0xabababababababababababababababababababababababababababababababab', signedAtMs: 1798580100495,
      request: {
        contextGraphId: 'late', name: 'asset', agentAddress: '0x17c5185167401eD00cF5F5b2fc97D9BBfDb7D025',
        shareOperationId: 'my985jep-wnurj3', catalogObligationRequired: false, roots: [], contentScopeVersion: 2,
        kaUal: 'did:dkg:mock:31337/0x17c5185167401ed00cf5f5b2fc97d9bbfdb7d025/0', assertionVersion: '1',
        publicTripleCount: 1,
        privateMerkleRoot: '0xb7d2411c73e119cffba70a7b9e826e0caaf99a7019d235f40469f480c6612ff1',
        privateTripleCount: 1, accessPolicy: 'public',
        seal: {
          merkleRoot: '0x68400fe01a2112cb27b7b91c1245ecd88f13a438366ae846b476dfc03855261d',
          authorAddress: '0x17c5185167401eD00cF5F5b2fc97D9BBfDb7D025',
          signature: {
            r: '0x5d428329bf6a3d6d776033cab06eb3ec2d3bbd83cb686910eb07d0800b65ad80',
            vs: '0x7c4113aed39c0f0d46808bcbcb905086b329baac191de70f09dd710e160f285d',
          },
          schemeVersion: 1,
          reservedKaId: '10751432225718015287121902759675273838245973881466961449695858025722133086208',
        },
        sealChainId: '31337', sealKav10Address: '0x1111111111111111111111111111111111111111',
        sealFinalizedAtIso: '2026-12-29T21:35:00.475Z',
        sealMerkleRoot: '0x68400fe01a2112cb27b7b91c1245ecd88f13a438366ae846b476dfc03855261d',
        wmCurrentAssertion: '68400fe01a2112cb27b7b91c1245ecd88f13a438366ae846b476dfc03855261d',
        swmCurrentAssertion: '68400fe01a2112cb27b7b91c1245ecd88f13a438366ae846b476dfc03855261d', kaNumber: '0',
        reservedUal: 'did:dkg:mock:31337/0x17c5185167401ed00cf5f5b2fc97d9bbfdb7d025/0',
        intentKey: 'sha256:1366a867fd66d85f8f5f8e730adfc055cd2ec7a474becdcc8980e41b66a8f913',
      },
    };
    const { sealed } = await late.sharedAsset();
    expect(sealed).toMatchObject({ kaUal: kept.request.kaUal, merkleRoot: ethers.getBytes(kept.request.sealMerkleRoot) });
    const row = { graph: 'urn:dkg:local:unconfirmed-publishes', subject: `urn:dkg:local:unconfirmed-publishes:${kept.txHash}` };
    await late.store.insert([
      { ...row, predicate: 'urn:dkg:local:unconfirmed-publishes:ual', object: `"${kept.request.kaUal}"` },
      { ...row, predicate: 'urn:dkg:local:unconfirmed-publishes:record', object: `"${Buffer.from(JSON.stringify(kept)).toString('base64url')}"` },
    ]);

    const updated = await late.startNode();
    late.chain.confirm(sealed);
    await timerTurn(updated.agent);
    await late.expectRecorded(updated, sealed);
    expect(await late.store.query(`SELECT ?s WHERE { GRAPH <${row.graph}> { ?s ?p ?o } }`)).toMatchObject({ bindings: [] });
  });
});
