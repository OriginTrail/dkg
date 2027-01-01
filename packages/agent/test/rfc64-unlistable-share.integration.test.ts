/**
 * An author's signed list and one share that can't go on it, because its seal or content is gone or
 * damaged on the author's node. The others are listed all the same, and nobody loses a copy.
 */
import { contextGraphAssertionUri, contextGraphMetaUri } from '@origintrail-official/dkg-core';
import { StoreOperationTimeoutError, StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import { describe, expect, it, vi } from 'vitest';
import {
  CONTEXT_GRAPH_ID,
  MEMBER,
  captured,
  connectBothWays,
  memberCatalog,
  neverExpires,
  projectionRepair,
  share,
  sharedCopy,
  startAgent,
  stopAgentsAfterEach,
  whenDelivered,
  writeCuratorPublication,
  type SharedAssetV1,
} from './support/rfc64-member-share-fixture.js';
import type { DKGAgent } from '../src/index.js';

stopAgentsAfterEach();

const loseSeal = (agent: DKGAgent, name: string) => agent.store.deleteByPattern({
  graph: contextGraphMetaUri(CONTEXT_GRAPH_ID), subject: contextGraphAssertionUri(CONTEXT_GRAPH_ID, MEMBER, name),
});
const settled = async (author: DKGAgent, receiver: DKGAgent) => {
  await author.awaitInFlightRfc64SwmInventoryObserversV1();
  await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
  await whenDelivered(author, receiver);
};
const held = (agent: DKGAgent, shares: readonly SharedAssetV1[]) => Promise.all(shares.map((asset) => sharedCopy(agent, asset)));

/** Shares that no list is made for yet. */
const beforeAnyList = async (author: DKGAgent, ...names: [bigint, string][]): Promise<SharedAssetV1[]> => {
  const projection = vi.spyOn(author, 'requestRfc64SwmCatalogProjectionV1').mockReturnValue(true);
  const shares: SharedAssetV1[] = [];
  for (const [n, name] of names) shares.push(await share(author, n, name));
  projection.mockRestore();
  return shares;
};
const again = async (author: DKGAgent) => {
  author.requestRfc64SwmCatalogProjectionV1({ contextGraphId: CONTEXT_GRAPH_ID, authorAddress: MEMBER });
  await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
};
/** The node's own quads about one share operation, which its workspace head names. */
const quadsAbout = async (author: DKGAgent, text: string) => {
  const found = await author.store.query(`SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } FILTER(CONTAINS(STR(?s), "${text}") || CONTAINS(STR(?g), "${text}")) }`);
  return found.type === 'bindings' ? found.bindings.map(({ g, s, p, o }) => ({ graph: g!, subject: s!, predicate: p!, object: o! })) : [];
};
const leftOutLines = (lines: readonly string[]) => lines.filter((line) => line.includes('"catalog_share_')).map((line) => JSON.parse(line));

describe('a share that cannot be listed', () => {
  it('isolates an unpublished seal signed under the former lifecycle contract', async () => {
    const receiver = await startAgent('rotation-receiver');
    const author = await startAgent('rotation-author', [receiver.peerId]);
    neverExpires(author);
    await connectBothWays(author, receiver);
    const warnings = captured(author, 'warn');
    const former = await share(author, 1n, 'old-contract', '1', true, 'public', false, '', undefined,
      '0x6666666666666666666666666666666666666666' as typeof MEMBER);
    const later = await share(author, 2n, 'after-rotation');
    await settled(author, receiver);
    expect(await held(receiver, [former, later])).toEqual([false, true]);
    expect(memberCatalog(receiver)).toMatchObject({ inventoryRowCount: '1' });
    const now = Date.now.bind(Date);
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now() + 61_000);
    try {
      await again(author);
      expect(leftOutLines(warnings)).toContainEqual(expect.objectContaining({
        kaUal: former.kaUal, name: 'old-contract', reason: expect.any(String),
      }));
    } finally { clock.mockRestore(); }
  }, 120_000);

  it('lets the later shares of its author reach the others, and stays with those who have it', async () => {
    const receiver = await startAgent('unlistable-receiver');
    const author = await startAgent('unlistable-author', [receiver.peerId]);
    neverExpires(author);
    await connectBothWays(author, receiver);
    const listed = await share(author, 1n, 'asset-1');
    await settled(author, receiver);
    // The second share loses its seal before any list has it.
    const projection = vi.spyOn(author, 'requestRfc64SwmCatalogProjectionV1').mockReturnValue(true);
    const never = await share(author, 2n, 'asset-2');
    await loseSeal(author, 'asset-2');
    projection.mockRestore();
    // And the first one after it was listed.
    await loseSeal(author, 'asset-1');

    const later = await share(author, 3n, 'asset-3');
    await settled(author, receiver);
    expect(await held(receiver, [listed, never, later])).toEqual([true, false, true]);
    expect(memberCatalog(receiver)).toMatchObject({ inventoryRowCount: '2' });
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
  }, 120_000);

  it.each([
    ['its seal has another root', async (author: DKGAgent) => {
      const uri = contextGraphAssertionUri(CONTEXT_GRAPH_ID, MEMBER, 'asset-1');
      const root = (await quadsAbout(author, uri)).find(({ subject, predicate }) => subject === uri && predicate.endsWith('MerkleRoot'))!;
      const object = root.object.replace(/[0-9a-f]{64}/i, 'ab'.repeat(32));
      expect(object).not.toBe(root.object);
      await author.store.delete([root]);
      await author.store.insert([{ ...root, object }]);
    }],
    ['another text is stored for it', async (author: DKGAgent) => {
      const texts = (await quadsAbout(author, 'member-asset-1')).filter(({ predicate }) => predicate === 'https://schema.org/name');
      await author.store.delete(texts);
      await author.store.insert(texts.map((quad) => ({ ...quad, object: '"Something else"' })));
    }],
    ['its content and what is known about it are gone', async (author: DKGAgent, asset: SharedAssetV1) => {
      await author.store.delete((await quadsAbout(author, 'asset-1-share-1')));
      await author.store.delete((await quadsAbout(author, asset.kaUal)));
    }],
  ])('is left out when %s', async (_what, damage) => {
    const author = await startAgent('unlistable-kinds');
    neverExpires(author);
    const [damaged] = await beforeAnyList(author, [1n, 'asset-1']);
    await damage(author, damaged!);
    await share(author, 2n, 'asset-2');
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled', inventoryRowCount: '1' });
    expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '1' });
  }, 120_000);

  it.each([
    ['is busy', () => new StoreSchedulerBusyError('queue_full', 'background', 'query')],
    ['is too slow', () => new StoreOperationTimeoutError({ backend: 'test', operation: 'query', timeoutMs: 5 })],
    ['is down', () => Object.assign(new Error('fetch failed'), { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) })],
    ['fails in a way nobody knows', () => new Error('something went wrong')],
  ])('is never one that was not read because the store %s', async (_what, failure) => {
    const author = await startAgent('unlistable-store');
    neverExpires(author);
    const warnings = captured(author, 'warn');
    await share(author, 1n, 'asset-1');
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    // The share's seal is gone, and the store fails when the second look is taken at it.
    const [damaged] = await beforeAnyList(author, [2n, 'asset-2']);
    const query = author.store.query.bind(author.store);
    const uri = contextGraphAssertionUri(CONTEXT_GRAPH_ID, MEMBER, 'asset-2');
    let reads = 0;
    const store = vi.spyOn(author.store, 'query').mockImplementation(async (sparql, options) => {
      if (sparql.includes(uri) || sparql.includes(damaged!.kaUal)) { reads += 1; throw failure(); }
      return query(sparql, options);
    });
    await share(author, 3n, 'asset-3', '1', false);
    await author.awaitInFlightRfc64SwmInventoryObserversV1();
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(reads).toBeGreaterThan(0);
    expect(projectionRepair(author)).toMatchObject({ outcome: 'failed' });
    expect(memberCatalog(author)).toMatchObject({ catalogVersion: '1', inventoryRowCount: '1' });
    expect(leftOutLines(warnings)).toEqual([]);

    // The store answers again: the attempt is repeated, and nothing is missing.
    store.mockRestore();
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 3_600_000);
    await again(author);
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled' });
    expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '3' });
    expect(leftOutLines(warnings)).toEqual([]);
  }, 120_000);

  it('is named once in the log with what its author can do, and is listed by itself when it can be read again', async () => {
    const author = await startAgent('unlistable-log');
    neverExpires(author);
    const warnings = captured(author, 'warn');
    const told = captured(author, 'info');
    const [damaged] = await beforeAnyList(author, [1n, 'asset-1']);
    const uri = contextGraphAssertionUri(CONTEXT_GRAPH_ID, MEMBER, 'asset-1');
    const seal = (await quadsAbout(author, uri)).filter(({ subject }) => subject === uri);
    await author.store.delete(seal);
    await share(author, 2n, 'asset-2');
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    // It may be on its way: nobody is told in the first seconds.
    expect(leftOutLines(warnings)).toEqual([]);

    const now = Date.now.bind(Date);
    let later = 31_000;
    vi.spyOn(Date, 'now').mockImplementation(() => now() + later);
    await again(author);
    later += 31_000;
    await again(author);
    expect(leftOutLines(warnings)).toEqual([{
      event: 'catalog_share_left_out', contextGraphId: CONTEXT_GRAPH_ID, authorAddress: MEMBER,
      kaUal: damaged!.kaUal, name: 'asset-1', reason: 'seal', help: expect.stringContaining('Share the asset again'),
    }]);
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled', inventoryRowCount: '1' });
    // What the node keeps for itself does not get into its status.
    expect(projectionRepair(author)).not.toHaveProperty('unlistableRecheck');

    await author.store.insert(seal);
    // Its author does nothing: the list is tried again within the time of the next look.
    later += 3_600_000;
    await vi.waitFor(() => expect(memberCatalog(author)).toMatchObject({ inventoryRowCount: '2' }), { timeout: 20_000, interval: 100 });
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(leftOutLines(told)).toEqual([expect.objectContaining({ event: 'catalog_share_listed_again', kaUal: damaged!.kaUal })]);
    expect(leftOutLines(warnings)).toHaveLength(1);
  }, 120_000);

  it('is one whose published record has another version, and the others are listed', async () => {
    const author = await startAgent('unlistable-version');
    neverExpires(author);
    const warnings = captured(author, 'warn');
    const [older] = await beforeAnyList(author, [1n, 'asset-1']);
    // Version 2 was published elsewhere, and this node shares version 1.
    await writeCuratorPublication(author, { ...older!, assertionVersion: '2', seal: { ...older!.seal, assertionVersion: '2' as never } });
    await share(author, 2n, 'asset-2');
    await author.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    expect(projectionRepair(author)).toMatchObject({ outcome: 'reconciled', inventoryRowCount: '1' });
    const now = Date.now.bind(Date);
    vi.spyOn(Date, 'now').mockImplementation(() => now() + 31_000);
    await again(author);
    expect(leftOutLines(warnings)).toEqual([expect.objectContaining({ kaUal: older!.kaUal, reason: 'version-conflict' })]);
  }, 120_000);

  it('comes back when its author shares it again', async () => {
    const receiver = await startAgent('unlistable-again-receiver');
    const author = await startAgent('unlistable-again-author', [receiver.peerId]);
    neverExpires(author);
    await connectBothWays(author, receiver);
    const [damaged] = await beforeAnyList(author, [1n, 'asset-1']);
    await loseSeal(author, 'asset-1');
    const other = await share(author, 2n, 'asset-2');
    await settled(author, receiver);
    expect(await held(receiver, [damaged!, other])).toEqual([false, true]);
    const newer = await share(author, 1n, 'asset-1', '2');
    await settled(author, receiver);
    expect(await held(receiver, [newer, other])).toEqual([true, true]);
  }, 120_000);
});
