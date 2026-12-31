// SPDX-License-Identifier: Apache-2.0

/** When the name of an expired share is freed, what its record says afterwards, and when the name stays taken. */
import { describe, expect, it, vi } from 'vitest';
import {
  ASSERTION_SEAL_PREDICATES, assertionLifecycleUri, contextGraphAssertionUri, contextGraphSharedMemoryMetaUri, createGraphKnowledgeAssetScope,
  createOperationContext,
} from '@origintrail-official/dkg-core';
import { sparqlEngineOf } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncLiftPublisher, remainsOfShare, whileVmPublishRuns, type DKGPublisher } from '../src/index.js';
import { dropPublishedShare } from '../src/newer-catalog-share.js';
import { assertionLifecycleWriteLockKey } from '../src/store-write-locks.js';
import { KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { AGENT, CG, DKG, ENTITY_3, NAME, SCHEMA, makePublisher, q, registerSubGraph, seedShared } from './_helpers/assertion-pull.js';
import { META, allRows, publishedAsset, setValues } from './_helpers/published-asset.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

type Node = Awaited<ReturnType<typeof makePublisher>>;
type Shared = { kaUal: string; assertionVersion: string; sharedGraphUri: string };
type Asset = Node & { shared: Shared; subGraphName?: string; lifecycle: string };
const HOUR = 60 * 60_000;

/** The clean-up of shared memory: the shared data and everything that describes it. */
async function expire({ store, shared, subGraphName }: Asset): Promise<void> {
  await store.dropGraph(shared.sharedGraphUri);
  await store.dropGraph(contextGraphSharedMemoryMetaUri(CG, subGraphName));
}

async function sharedOnce({ subGraphName, privateOnly = false }: { subGraphName?: string; privateOnly?: boolean } = {}): Promise<Asset> {
  const node = await makePublisher();
  if (subGraphName) await registerSubGraph(node.store, subGraphName);
  const shared = await seedShared(node.publisher, node.store, {
    subGraphName, ...(privateOnly ? { publicQuads: [], privateQuads: [q(ENTITY_3, 'urn:test:secret', '"for the owner"')] } : {}),
  });
  return { ...node, shared, subGraphName, lifecycle: assertionLifecycleUri(CG, AGENT, NAME, subGraphName) };
}

/** Version 1 is published, and version 2 is shared. */
async function newerThanPublished(): Promise<Asset> {
  const { publisher, store, lifecycle } = await publishedAsset();
  await publisher.assertionReopenEmpty(CG, NAME, AGENT);
  await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"Carol"')]);
  const shared = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: '2' });
  await publisher.assertionPromote(CG, NAME, AGENT);
  return { publisher, store, shared, lifecycle };
}

const release = ({ publisher, subGraphName }: Asset, conditions?: Parameters<DKGPublisher['releaseExpiredShare']>[5], sharedBefore = Date.now() + HOUR) =>
  publisher.releaseExpiredShare(CG, NAME, AGENT, new Date(sharedBefore), subGraphName, conditions);
const publishOf = ({ shared: { kaUal, assertionVersion } }: Asset) => ({
  ...kaVmPublishRequest({ contextGraphId: CG, name: NAME, kaUal, reservedUal: kaUal, assertionVersion }), agentAddress: AGENT,
});
const STOPPED = 'the store has stopped';
/** The nth change of the store fails, and the ones after it work again. Answers how many there were. */
function failAtChange(store: Asset['store'], nth: number): () => number {
  let changes = 0, inside = false;
  for (const name of ['insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount', 'dropGraph', 'replaceSubject'] as const) {
    if (store[name] === undefined) continue;
    const change = (store[name] as (...args: unknown[]) => Promise<unknown>).bind(store);
    vi.spyOn(store, name).mockImplementation(async (...args: unknown[]) => {
      if (inside) return await change(...args) as never;
      if (++changes === nth) throw new Error(STOPPED);
      inside = true;
      try { return await change(...args) as never; } finally { inside = false; }
    });
  }
  return () => changes;
}
const operationsOf = async ({ store }: Asset) => (await allRows(store))
  .filter(row => row.subject.startsWith('urn:dkg:share:') && row.predicate === `${DKG}shareOperationId`).map(row => row.subject);
const recordOf = async ({ store, lifecycle }: Asset) => (await allRows(store))
  .filter(row => row.graph === META && row.subject === lifecycle).map(row => `${row.predicate.replace(DKG, '')} ${row.object}`);

describe('releasing the name of an expired share', () => {
  it.each([[undefined, true], ['notes', true], [undefined, false]] as const)(
    'frees it with its asset number (sub-graph %s, record replaced in one step: %s)', async (subGraphName, oneStep) => {
      const asset = await sharedOnce({ subGraphName });
      const numbers = (rows: string[]) => rows.filter(row => /^(kaId|reservedUal) /.test(row));
      const before = numbers(await recordOf(asset));
      expect(before).toHaveLength(2);
      await expire(asset);
      if (!oneStep) Object.assign(asset.store, { replaceSubject: undefined });

      expect(await release(asset)).toBe(true);

      const record = await recordOf(asset);
      expect(numbers(record)).toEqual(before);
      expect(record.filter(row => row.startsWith('state '))).toEqual(['state "discarded"']);
      expect(record.filter(row => /^(memoryLayer|assertionGraph|shareOperationId|promoteOperationIntent|swmCurrentAssertion|swmShareComplete) /.test(row))).toEqual([]);
      // Nothing is left to free, and the name takes new content under the same number.
      expect(await release(asset)).toBe(false);
      const again = await seedShared(asset.publisher, asset.store, { subGraphName, publicQuads: [q(ENTITY_3, SCHEMA, '"Carol"')] });
      expect(again.kaUal).toBe(asset.shared.kaUal);
    });

  it('only tells that a share has expired when it is asked to', async () => {
    const asset = await sharedOnce();
    expect(await release(asset, { onlyTell: true })).toBe(false);
    await expire(asset);
    const before = await allRows(asset.store);

    expect(await release(asset, { onlyTell: true })).toBe(true);

    expect(await allRows(asset.store)).toEqual(before);
    expect(await release(asset)).toBe(true);
  });

  it.each([true, false])('goes back to the published version when a newer share expired (in one step: %s)', async (oneStep) => {
    const asset = await newerThanPublished();
    await expire(asset);
    if (!oneStep) Object.assign(asset.store, { replaceSubject: undefined });

    expect(await release(asset)).toBe(true);

    const record = await recordOf(asset);
    const integer = '^^<http://www.w3.org/2001/XMLSchema#integer>';
    expect(record).toEqual(expect.arrayContaining(['state "published"', 'memoryLayer "VM"', `assertionVersion "1"${integer}`]));
    expect(record.filter(row => /^(state|memoryLayer|assertionVersion|vmCurrentAssertion) /.test(row))).toHaveLength(4);
    expect(await asset.publisher.assertionReopenEmpty(CG, NAME, AGENT)).toEqual({ kaUal: asset.shared.kaUal, assertionVersion: '1' });
  });

  /** The confirmed record after an update through the API or a publish on another node, which leave the record of the name as it is. */
  const publishedWithoutTheName = async ({ store, shared }: Asset, version: number, root = 'cd'.repeat(32)) => {
    await setValues(store, shared.kaUal, `${DKG}status`, ['"confirmed"']);
    await setValues(store, shared.kaUal, `${DKG}merkleRoot`, [`"0x${root}"`]);
    await setValues(store, shared.kaUal, `${DKG}assertionVersion`, [`"${version}"^^<http://www.w3.org/2001/XMLSchema#integer>`]);
  };
  /** What a node does once it has stored a version that it did not publish itself: only the shared graph goes. */
  const publishedElsewhere = ({ store, shared }: Asset, version: number) =>
    dropPublishedShare(store, new Map(), { contextGraphId: CG, scope: createGraphKnowledgeAssetScope(shared.kaUal, version) });
  const YOUNG = [undefined, Date.now() - 48 * HOUR] as const;

  it.each([
    ['its number', newerThanPublished, 2], ['a later number', newerThanPublished, 3], ['the first number', sharedOnce, 1],
  ] as const)('frees it at any age when a version with %s was published without the name', async (_what, arrange, version) => {
    const asset = await arrange();
    await publishedWithoutTheName(asset, version);
    expect(await release(asset, ...YOUNG), 'still in shared memory').toBe(false);
    await expire(asset);

    expect(await release(asset, ...YOUNG)).toBe(true);

    const record = await recordOf(asset);
    for (const row of ['state "published"', 'memoryLayer "VM"', `vmCurrentAssertion "${'cd'.repeat(32)}"`]) expect(record).toContain(row);
    expect(record.filter(row => row.startsWith('assertionVersion '))).toEqual([expect.stringContaining(`"${version}"`)]);
    expect(record.filter(row => /^(vmCurrentAssertion|state|memoryLayer) /.test(row))).toHaveLength(3);
    if (arrange === newerThanPublished) {
      expect(await asset.publisher.assertionReopenEmpty(CG, NAME, AGENT)).toEqual({ kaUal: asset.shared.kaUal, assertionVersion: String(version) });
    }
  });

  it.each([
    ['published under its name before', true, newerThanPublished, 0],
    ['published without the name since', true, newerThanPublished, 2],
    ['a first share, published without the name', true, sharedOnce, 1],
    ['published under its name before', false, newerThanPublished, 0],
    ['published without the name since', false, newerThanPublished, 2],
    ['a first share, published without the name', false, sharedOnce, 1],
    ['published by another node, with the head left', true, newerThanPublished, 2, true],
    ['published by another node, with the head left', false, newerThanPublished, 2, true],
  ] as const)('starts again after it was cut short at any change of the store (%s; record replaced in one step: %s)', async (_what, oneStep, arrange, version, isHeadLeft = false) => {
    const conditions = version > 0 ? YOUNG : [] as const;
    const cutShortAt = async (nth: number) => {
      const asset = await arrange();
      if (version > 0) await publishedWithoutTheName(asset, version);
      await (isHeadLeft ? publishedElsewhere(asset, version) : expire(asset));
      if (!oneStep) Object.assign(asset.store, { replaceSubject: undefined });
      const changes = failAtChange(asset.store, nth);
      return { asset, result: await release(asset, ...conditions).catch((error: Error) => error.message), changes: changes() };
    };
    const { asset: whole, result, changes } = await cutShortAt(Infinity);
    expect(result).toBe(true);
    expect(changes).toBeGreaterThan(3);
    const expected = await recordOf(whole);

    const onServer = sparqlEngineOf(whole.store) === 'blazegraph';
    for (let nth = 1; nth <= changes; nth += 1) {
      // On a server each change takes seconds, so only every fourth and the last one.
      if (onServer && nth % 4 !== 1 && nth !== changes) continue;
      const { asset, result } = await cutShortAt(nth);
      expect(result, `change ${nth} of ${changes}`).toBe(STOPPED);
      expect(await release(asset, ...conditions), `after change ${nth} of ${changes}`).toBe(true);
      expect(await recordOf(asset), `after change ${nth} of ${changes}`).toEqual(expected);
    }
  }, 600_000);

  it.each([1, 2])('frees it after an update through the API while the next version waited in shared memory (shared %i times)', async (times) => {
    const asset = await newerThanPublished(), { publisher, store, shared } = asset;
    if (times === 2) {
      await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
      await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"Caroline"')]);
      await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: '2' });
      await publisher.assertionPromote(CG, NAME, AGENT);
    }
    const waiting = await operationsOf(asset);
    // The update stages its own content under the same number, and takes the shared copy away once it is confirmed.
    const { kaUal, assertionVersion } = shared, publicQuads = [q(ENTITY_3, SCHEMA, '"From the API"')];
    await publisher.stageKnowledgeAssetSharedWorkingMemoryV1({
      contextGraphId: CG, shareOperationId: 'the-update', kaUal, assertionVersion, quads: publicQuads, privateTripleCount: 0,
      publisherPeerId: 'peer', agentAddress: AGENT, timestamp: new Date(),
    });
    await publishedWithoutTheName(asset, 2);
    expect(await release(asset, ...YOUNG), 'still in shared memory').toBe(false);
    const { kaNumber } = createGraphKnowledgeAssetScope(kaUal, assertionVersion);
    await publisher.clearPublishedKnowledgeAssetSwm(
      CG, { kind: 'named-lifecycle', identity: { agentAddress: AGENT, kaNumber: BigInt(kaNumber) } }, undefined,
      createOperationContext('update'), kaUal, assertionVersion, { publicQuads },
    );
    // The clean-up removes the entry of the update, and leaves those of the shares that it overtook.
    expect(waiting.length).toBeGreaterThanOrEqual(times);
    expect(await operationsOf(asset)).toEqual(waiting);

    expect(await release(asset, ...YOUNG)).toBe(true);
    expect(await publisher.assertionReopenEmpty(CG, NAME, AGENT)).toEqual({ kaUal, assertionVersion: '2' });
  });

  it.each([
    ['a first share', sharedOnce, 1], ['a later share', newerThanPublished, 2],
  ] as const)('frees it when another node publishes the version that the share waits for (%s)', async (_what, arrange, version) => {
    const asset = await arrange(), { publisher, store, shared } = asset;
    await publishedWithoutTheName(asset, version);
    await publishedElsewhere(asset, version);
    const heads = (await allRows(store)).filter(row => row.subject === `${shared.kaUal}#dkg-swm-head` && row.predicate === `${DKG}assertionVersion`);
    expect(heads.map(row => row.object)).toEqual([expect.stringContaining(`"${shared.assertionVersion}"`)]);

    expect(await release(asset, ...YOUNG)).toBe(true);
    expect(await recordOf(asset)).toContain('state "published"');
    if (arrange === newerThanPublished) {
      expect(await publisher.assertionReopenEmpty(CG, NAME, AGENT)).toEqual({ kaUal: shared.kaUal, assertionVersion: String(version) });
      await publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"Dave"')]);
    }
  });

  it('keeps a share without public content, whose graph is empty, until it has expired', async () => {
    const asset = await sharedOnce({ privateOnly: true });
    const { publisher } = asset;
    await publishedWithoutTheName(asset, 1);
    await publishedElsewhere(asset, 1);

    expect(await release(asset, ...YOUNG)).toBe(false);
    await expect(publisher.assertionWrite(CG, NAME, AGENT, [q(ENTITY_3, SCHEMA, '"Dave"')])).rejects.toMatchObject({ code: 'KA_WM_LIFECYCLE_REQUIRED' });
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    expect((await publisher.assertionQueryPrivate(CG, NAME, AGENT)).map(row => row.object)).toEqual(['"for the owner"']);

    const expired = await sharedOnce({ privateOnly: true });
    await publishedWithoutTheName(expired, 1);
    await expire(expired);
    expect(await release(expired)).toBe(true);
  });

  it.each(['the head', 'an operation'].flatMap(what => ([
    ['the published version', '2', true], ['a later version', '3', false], ['a version that is not known', undefined, false],
  ] as const).map(([of, version, freed]) => [what, of, version, freed] as const)))('with %s of %s left in shared memory', async (what, _of, version, freed) => {
    const asset = await newerThanPublished();
    await publishedWithoutTheName(asset, 2);
    await expire(asset);
    const subject = what === 'the head' ? `${asset.shared.kaUal}#dkg-swm-head` : 'urn:dkg:share:left';
    const row = (predicate: string, object: string) => q(subject, `${DKG}${predicate}`, object, contextGraphSharedMemoryMetaUri(CG));
    await asset.store.insert([
      row('kaUal', asset.shared.kaUal),
      ...(version ? [row('assertionVersion', `"${version}"^^<http://www.w3.org/2001/XMLSchema#integer>`)] : []),
    ]);

    expect(await release(asset, ...YOUNG)).toBe(freed);
  });

  it('goes back to an older version that was published without the name once the share has expired', async () => {
    const asset = await newerThanPublished();
    await publishedWithoutTheName(asset, 1);
    await expire(asset);
    expect(await release(asset, ...YOUNG)).toBe(false);
    expect(await release(asset)).toBe(true);
    expect(await recordOf(asset)).toContain(`vmCurrentAssertion "${'cd'.repeat(32)}"`);
  });

  it('leaves the last step to the publish of the share itself', async () => {
    const asset = await newerThanPublished();
    const seal = contextGraphAssertionUri(CG, AGENT, NAME);
    const [root] = (await allRows(asset.store)).filter(row => row.subject === seal && row.predicate === ASSERTION_SEAL_PREDICATES.ASSERTION_MERKLE_ROOT);
    await publishedWithoutTheName(asset, 2, /[0-9a-f]{64}/.exec(root!.object)![0]);
    await expire(asset);
    const before = await allRows(asset.store);
    expect(await release(asset)).toBe(false);
    expect(await allRows(asset.store)).toEqual(before);
  });

  it('leaves an asset without a published version as it is when asked to', async () => {
    for (const [arrange, freed] of [[sharedOnce, false], [newerThanPublished, true]] as const) {
      const asset = await arrange();
      await expire(asset);
      const before = await allRows(asset.store);
      for (const onlyTell of [true, false]) {
        expect(await release(asset, { onlyIfPublished: true, onlyTell })).toBe(freed);
        if (onlyTell || !freed) expect(await allRows(asset.store)).toEqual(before);
      }
    }
  });

  it('needs the completion marker only for an asset without public content', async () => {
    for (const [privateOnly, completed, freed] of [[false, false, true], [true, true, true], [true, false, false]] as const) {
      const asset = await sharedOnce({ privateOnly });
      await expire(asset);
      if (!completed) await asset.publisher.clearSwmShareComplete(CG, NAME, AGENT);
      expect(await release(asset), `private only: ${privateOnly}, completed: ${completed}`).toBe(freed);
    }
  });

  it('leaves an asset with private content only as it is when asked to', async () => {
    for (const privateOnly of [true, false]) {
      const asset = await sharedOnce({ privateOnly });
      await expire(asset);
      expect(await release(asset, { keepPrivateOnly: true }), `private only: ${privateOnly}`).toBe(!privateOnly);
    }
  });

  const cases: Array<[string, (asset: Asset) => Promise<unknown>]> = [
    ['shared memory still has the data', ({ store, shared }) => store.insert([q(ENTITY_3, SCHEMA, '"Carol"', shared.sharedGraphUri)])],
    ['shared memory still has the head', ({ store, shared }) => store.insert([
      q(`${shared.kaUal}#dkg-swm-head`, `${DKG}shareOperationId`, '"op"', contextGraphSharedMemoryMetaUri(CG))])],
    ['the record also names the layer of a draft', ({ store, lifecycle }) => store.insert([q(lifecycle, `${DKG}memoryLayer`, '"WM"', META)])],
    ['the time of the share cannot be read', ({ store, lifecycle }) => setValues(store, lifecycle, `${DKG}promoteOperationIntent`, ['"not json"'])],
    ['another version is confirmed than the record names', ({ store, shared }) => store.insert([
      q(shared.kaUal, `${DKG}status`, '"confirmed"', META), q(shared.kaUal, `${DKG}merkleRoot`, `"${'ab'.repeat(32)}"`, META)])],
    ['a share job owns the asset', async ({ publisher }) => { Object.assign(publisher, { promoteOwnershipReader: async () => ({ jobId: 'share-1' }) }); }],
    ['a publish of it is queued', asset => new TripleStoreAsyncLiftPublisher(asset.store).enqueueKnowledgeAssetVmPublish(publishOf(asset))],
  ];
  it.each(cases)('stays taken when %s', async (_, arrange) => {
    const asset = await sharedOnce();
    await expire(asset);
    await arrange(asset);
    const before = await allRows(asset.store);
    expect(await release(asset)).toBe(false);
    expect(await allRows(asset.store)).toEqual(before);
  });

  it.each([
    ['waits for funds and its next attempt', 'insufficient funds for gas', {}, 'insufficient_funds', false],
    ['waits for funds, on a node that does not retry by itself', 'insufficient funds for gas', { autoRetryEnabled: false }, 'insufficient_funds', true],
    ['has used up its attempts', 'insufficient funds for gas', { maxRetries: 0 }, 'insufficient_funds', true],
    ['has failed for good', 'execution reverted', {}, 'tx_reverted', true],
  ])('with a failed publish job that %s', async (_, message, config, code, freed) => {
    const asset = await sharedOnce();
    await expire(asset);
    const queue = new TripleStoreAsyncLiftPublisher(asset.store, config);
    const id = await queue.enqueueKnowledgeAssetVmPublish(publishOf(asset));
    await queue.claimNext('wallet-1');
    await queue.update(id, 'validated', { validation: KA_VM_VALIDATION });
    const failed = await queue.recordPublishFailure(id, { error: new Error(message), failedFromState: 'broadcast', errorPayloadRef: 'urn:error' });
    expect(failed).toMatchObject({ status: 'failed', failure: { code } });
    expect(await release(asset)).toBe(freed);
  });

  it('stays taken while nobody knows what became of the transaction of a failed publish', async () => {
    const asset = await sharedOnce();
    await expire(asset);
    const queue = new TripleStoreAsyncLiftPublisher(asset.store);
    const id = await queue.enqueueKnowledgeAssetVmPublish(publishOf(asset));
    const sent = { txHash: `0x${'ab'.repeat(32)}` as const, walletId: 'wallet-1' };
    await queue.claimNext(sent.walletId);
    await queue.update(id, 'validated', { validation: KA_VM_VALIDATION });
    await queue.update(id, 'broadcast', { broadcast: { ...sent, operationKind: 'create' } });
    await queue.update(id, 'included', { broadcast: sent, inclusion: { txHash: sent.txHash, blockNumber: 42 } });
    const failed = await queue.recordPublishFailure(id, { error: new Error('on-chain confirmation mismatch'), failedFromState: 'included', errorPayloadRef: 'urn:error' });
    expect(failed).toMatchObject({ status: 'failed', failure: { retryable: false } });
    expect(await release(asset)).toBe(false);
  });

  it('counts the age from the last share when a name was shared several times', async () => {
    const asset = await sharedOnce();
    const longAgo = new Date(Date.now() - 48 * HOUR).toISOString();
    await asset.store.insert([
      q('urn:event:first-share', 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', `${DKG}AssertionPromoted`, META),
      q('urn:event:first-share', 'http://www.w3.org/ns/prov#used', asset.lifecycle, META),
      q('urn:event:first-share', 'http://www.w3.org/ns/prov#startedAtTime', `"${longAgo}"^^<http://www.w3.org/2001/XMLSchema#dateTime>`, META),
    ]);
    await expire(asset);
    expect(await release(asset, undefined, Date.now() - HOUR)).toBe(false);
    expect(await release(asset)).toBe(true);
  });

  it('stays taken when the share is younger than the limit, or never happened', async () => {
    const asset = await sharedOnce();
    await expire(asset);
    expect(await release(asset, undefined, Date.now() - HOUR)).toBe(false);
    const node = await makePublisher();
    await node.publisher.assertionCreate(CG, NAME, AGENT);
    expect(await release({ ...node, shared: asset.shared, lifecycle: asset.lifecycle })).toBe(false);
  });

  it('stays taken until the transaction of a publish without a job is settled', async () => {
    const asset = await sharedOnce();
    await expire(asset);
    const asked: string[] = [];
    const open = (answer: boolean) => ({ hasOpenTransaction: async (ual: string) => { asked.push(ual); return answer; } });
    expect(await release(asset, open(true))).toBe(false);
    expect(await release(asset, open(false))).toBe(true);
    expect(asked).toEqual([asset.shared.kaUal, asset.shared.kaUal]);
  });

  it('stays taken until the last of the running publishes has ended', async () => {
    const asset = await sharedOnce();
    await expire(asset);
    const key = assertionLifecycleWriteLockKey(CG, NAME, AGENT);
    await whileVmPublishRuns(asset.publisher, key, async () => {
      await whileVmPublishRuns(asset.publisher, key, async () => { expect(await release(asset)).toBe(false); });
      expect(await release(asset)).toBe(false);
    });
    expect(await release(asset)).toBe(true);
  });
});

describe('what is left of a share in shared memory', () => {
  const left = ({ store, shared, subGraphName }: Asset) => remainsOfShare(store, {
    contextGraphId: CG, name: NAME, agentAddress: AGENT, subGraphName, kaUal: shared.kaUal, sharedMemoryGraph: shared.sharedGraphUri,
  });

  it.each([undefined, 'notes'])('is nothing after the clean-up, whatever the record of the name says (sub-graph %s)', async (subGraphName) => {
    const asset = await sharedOnce({ subGraphName });
    expect(await left(asset)).toBe('in-use');
    await expire(asset);
    expect(await left(asset)).toBe('nothing');
    expect(await release(asset)).toBe(true);
    expect(await left(asset)).toBe('nothing');
  });

  it('is told part by part, and is in use while a publish of it is queued', async () => {
    const asset = await sharedOnce();
    const meta = contextGraphSharedMemoryMetaUri(CG);
    // The order of the clean-up: the content, the head, and the operations at the end.
    await asset.store.dropGraph(asset.shared.sharedGraphUri);
    expect(await left(asset)).toBe('in-use');
    await asset.store.deleteByPattern({ graph: meta, subject: `${asset.shared.kaUal}#dkg-swm-head` });
    expect(await left(asset)).toBe('in-use');
    await asset.store.dropGraph(meta);
    expect(await left(asset)).toBe('nothing');

    const content = q(ENTITY_3, SCHEMA, '"Carol"', asset.shared.sharedGraphUri);
    await asset.store.insert([content]);
    expect(await left(asset)).toBe('content');

    await new TripleStoreAsyncLiftPublisher(asset.store).enqueueKnowledgeAssetVmPublish(publishOf(asset));
    expect(await left(asset)).toBe('in-use');
    await asset.store.delete([content]);
    expect(await left(asset)).toBe('in-use');
  });

  it('costs one read while it is still there', async () => {
    const asset = await sharedOnce();
    const query = asset.store.query.bind(asset.store);
    let reads = 0;
    Object.assign(asset.store, { query: (...args: Parameters<typeof query>) => { reads += 1; return query(...args); } });
    expect(await left(asset)).toBe('in-use');
    expect(reads).toBe(1);
  });
});
