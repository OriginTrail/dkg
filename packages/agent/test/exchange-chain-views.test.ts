// SPDX-License-Identifier: Apache-2.0

/** The assets of one exchange are compared with chain views that were read together. */

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ChainAdapter, KnowledgeAssetChainViews } from '@origintrail-official/dkg-chain';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { createRecoveryAuthority } from '../src/durable-recovery-authority.js';
import * as durableExecution from '../src/durable-recovery-execution.js';
import { runExactRecovery } from '../src/exact-recovery-execution.js';
import { packKnowledgeAssetIdFromIdentity } from '../src/ka-identity.js';
import { createUalOnlyExactAssetSelection } from '../src/sync/exact-assets.js';
import { createExchangeChainViews, EXCHANGE_CHAIN_VIEWS_MAX_AGE_MS } from '../src/sync/requester/exchange-chain-views.js';
import { exactAssetFetchSessionPolicy } from '../src/sync/requester/exact-durable-fetch.js';
import { materializeVerifiedGraphScopedAsset, recoverVerifiedGraphScopedAsset, type VerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';
import { forgetVmRecoverySize } from '../src/vm-recovery-size-memory.js';

const DKG = 'http://dkg.io/ontology/';
const CHAIN_ID = 'evm:31337';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const GRAPH = 'shared-chain-views';
const META = `did:dkg:context-graph:${GRAPH}/_meta`;
const BOUND = 14n;

const ualOf = (index: number) => `did:dkg:${CHAIN_ID}/${AUTHOR}/${index}`;
const kaIdOf = (index: number) => packKnowledgeAssetIdFromIdentity({ agentAddress: AUTHOR, kaNumber: index });
const uals = (count: number) => Array.from({ length: count }, (_unused, index) => ualOf(index + 1));
const txHash = (index: number, version: number) => `0x${(index * 100 + version).toString(16).padStart(64, '0')}`;

/** Asset `index` as a peer sends it, in one of its versions. */
function assetOf(index: number, version = 1): VerifiedGraphScopedAsset {
  const assertionGraph = `did:dkg:context-graph:${GRAPH}/_verifiable_memory/${AUTHOR}/${index}`;
  const dataQuads: Quad[] = [{ subject: `urn:asset:${index}`, predicate: 'urn:value', object: `"v${version}"`, graph: assertionGraph }];
  const merkleRootHex = Buffer.from(computeFlatKCRootV10(dataQuads, [])).toString('hex');
  const metadataQuads = Object.entries({
    contentScopeVersion: '"2"', kaUal: ualOf(index), assertionVersion: `"${version}"`, assertionGraph,
    contextGraph: `did:dkg:context-graph:${GRAPH}`, merkleRoot: `"${merkleRootHex}"`, transactionHash: `"${txHash(index, version)}"`,
  }).map(([name, object]) => ({ subject: ualOf(index), predicate: `${DKG}${name}`, object, graph: META }));
  return { merkleRootHex, contextGraphId: GRAPH, ual: ualOf(index), assertionVersion: BigInt(version), assertionGraph, metaGraph: META, dataQuads, metadataQuads };
}
const viewsAt = (index: number, version = 1): KnowledgeAssetChainViews => ({
  latestRoot: Buffer.from(assetOf(index, version).merkleRootHex, 'hex'), rootCount: BigInt(version), boundContextGraphId: BOUND,
});

/** A chain with `count` published assets, and what it was asked. */
function chainWith(count: number) {
  const state = new Map(Array.from({ length: count }, (_unused, index) => [kaIdOf(index + 1), viewsAt(index + 1)]));
  const indexOf = new Map(Array.from({ length: count }, (_unused, index) => [kaIdOf(index + 1), index + 1]));
  const shared: number[][] = [];
  const single: number[] = [];
  const readShared = vi.fn(async (kaIds: readonly bigint[]): Promise<ReadonlyMap<bigint, KnowledgeAssetChainViews> | undefined> => {
    shared.push(kaIds.map(kaId => indexOf.get(kaId)!));
    return new Map(kaIds.map(kaId => [kaId, state.get(kaId)!]));
  });
  const chain = {
    chainId: CHAIN_ID,
    readKnowledgeAssetChainViews: readShared,
    getLatestMerkleRoot: async (kaId: bigint) => { single.push(indexOf.get(kaId)!); return state.get(kaId)!.latestRoot; },
    getMerkleRootCount: async (kaId: bigint) => state.get(kaId)!.rootCount,
    getKAContextGraphId: async (kaId: bigint) => state.get(kaId)!.boundContextGraphId,
    getLatestMerkleRootPublisher: async () => AUTHOR,
    resolvePublishByTxHash: async (hash: string) => {
      const index = Math.floor(Number(BigInt(hash)) / 100);
      return { kaId: kaIdOf(index), merkleRoot: viewsAt(index).latestRoot, txHash: hash, blockNumber: 100 + index, txIndex: 0 };
    },
    verifyKAUpdate: async (hash: string) => ({
      verified: true, onChainMerkleRoot: viewsAt(Math.floor(Number(BigInt(hash)) / 100), Number(BigInt(hash)) % 100).latestRoot,
      blockNumber: 500, txIndex: 0,
    }),
  } as unknown as ChainAdapter;
  const publish = (index: number, version: number) => { state.set(kaIdOf(index), viewsAt(index, version)); };
  const authority = createRecoveryAuthority({
    chain, warn: () => undefined,
    verifyContextGraphBinding: async (id, onChainId) => id === GRAPH && onChainId === BOUND.toString(),
    resolveAuthority: async () => { throw new Error('not read'); },
  });
  return { chain, shared, single, readShared, publish, authority, state };
}
const deadline = () => Date.now() + 60_000;

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('chain views shared by the assets of one exchange', () => {
  it('compares ten assets with one read, made when the first one arrives', async () => {
    const node = chainWith(10);
    await node.authority.sharingChainViews!({}, uals(10), async () => {
      expect(node.shared).toEqual([]);
      for (let index = 3; index <= 12; index += 1) {
        const arrived = ((index - 1) % 10) + 1;
        const { onChainContextGraphId, asset } = await node.authority.authenticate(assetOf(arrived), deadline());
        expect(onChainContextGraphId).toBe('14');
        // The block an asset is recorded with is its receipt's, as without shared views.
        expect(asset.metadataQuads.map(({ object }) => object).join()).toContain(String(100 + arrived));
      }
    });
    expect(node.shared).toEqual([[3, 1, 2, 4, 5, 6, 7, 8, 9, 10]]);
    expect(node.single).toEqual([]);
  });

  it('reads an asset again before it refuses it', async () => {
    const node = chainWith(3);
    await node.authority.sharingChainViews!({}, uals(3), async () => {
      await node.authority.authenticate(assetOf(1), deadline());
      // The chain moved on after the shared read, and the peer already sends the new version.
      node.publish(2, 2);
      await expect(node.authority.authenticate(assetOf(2, 2), deadline())).resolves.toMatchObject({ onChainContextGraphId: '14' });
      expect(node.single).toEqual([2]);
      // Refused on what the chain says now, not on the shared answer.
      await expect(node.authority.authenticate(assetOf(3, 2), deadline())).rejects.toMatchObject({ code: 'VM_CHAIN_ROOT_MISMATCH' });
      expect(node.single).toEqual([2, 3]);
    });
    expect(node.shared).toHaveLength(1);
  });

  it('reads an asset again when only its version count or its graph differs', async () => {
    const node = chainWith(3);
    await node.authority.sharingChainViews!({}, uals(3), async () => {
      const [second, third] = [node.state.get(kaIdOf(2))!, node.state.get(kaIdOf(3))!];
      node.state.set(kaIdOf(2), { ...second, rootCount: 2n });
      node.state.set(kaIdOf(3), { ...third, boundContextGraphId: 15n });
      await node.authority.authenticate(assetOf(1), deadline());
      await expect(node.authority.authenticate(assetOf(2), deadline())).rejects.toMatchObject({ code: 'VM_CHAIN_ASSERTION_VERSION_MISMATCH' });
      await expect(node.authority.authenticate(assetOf(3), deadline())).rejects.toMatchObject({ code: 'VM_CHAIN_CONTEXT_GRAPH_MISMATCH' });
      expect(node.single).toEqual([2, 3]);
      node.state.set(kaIdOf(2), second);
      node.state.set(kaIdOf(3), third);
      await node.authority.authenticate(assetOf(2), deadline());
      await node.authority.authenticate(assetOf(3), deadline());
    });
  });

  it('never replaces a newer version the node got meanwhile with an older one that matches the shared views', async () => {
    const node = chainWith(2);
    const store = new OxigraphStore();
    const write = async (asset: VerifiedGraphScopedAsset) => (await recoverVerifiedGraphScopedAsset({
      store, asset: (await node.authority.authenticate(asset, deadline())).asset,
    })).outcome;
    const values = async () => {
      const found = await store.query(`SELECT ?value WHERE { GRAPH <${assetOf(2).assertionGraph}> { ?s <urn:value> ?value } }`);
      return found.type === 'bindings' ? found.bindings.map(({ value }) => value) : [];
    };
    await node.authority.sharingChainViews!({}, uals(2), async () => {
      await expect(write(assetOf(1))).resolves.toBe('applied');
      // Version 2 is published and reaches the node another way, before its update event does.
      node.publish(2, 2);
      const elsewhere = createRecoveryAuthority({
        chain: node.chain, warn: () => undefined, verifyContextGraphBinding: async () => true,
        resolveAuthority: async () => { throw new Error('not read'); },
      });
      const newer = await elsewhere.authenticate(assetOf(2, 2), deadline());
      await expect(materializeVerifiedGraphScopedAsset({ store, asset: newer.asset })).resolves.toBe('applied');
      const singleReads = node.single.length;

      await expect(write(assetOf(2))).resolves.toBe('stale');

      expect(node.single).toHaveLength(singleReads); // It did match the shared views.
      expect(await values()).toEqual(['"v2"']);
    });
    await store.close();
  });

  it('drops the answer of an asset with an update event, and of no other', async () => {
    const node = chainWith(4);
    const agent = {};
    await node.authority.sharingChainViews!(agent, uals(4), async () => {
      await node.authority.authenticate(assetOf(1), deadline());
      node.publish(2, 2);
      forgetVmRecoverySize({}, kaIdOf(3)); // Another node's event.
      forgetVmRecoverySize(agent, kaIdOf(2));
      await expect(node.authority.authenticate(assetOf(2), deadline())).rejects.toMatchObject({ code: 'VM_CHAIN_ROOT_MISMATCH' });
      await node.authority.authenticate(assetOf(3), deadline());
      expect(node.single).toEqual([2]);
    });
  });

  it('does not take an answer from a read that an update event overtook', async () => {
    const node = chainWith(3);
    const agent = {};
    let answer!: () => void;
    node.readShared.mockImplementationOnce(async kaIds => {
      const before = new Map(kaIds.map(kaId => [kaId, node.state.get(kaId)!]));
      await new Promise<void>(resolve => { answer = resolve; });
      return before;
    });
    await node.authority.sharingChainViews!(agent, uals(3), async () => {
      const first = node.authority.authenticate(assetOf(1), deadline());
      await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
      node.publish(2, 2);
      forgetVmRecoverySize(agent, kaIdOf(2));
      answer();
      await first;
      await expect(node.authority.authenticate(assetOf(2), deadline())).rejects.toMatchObject({ code: 'VM_CHAIN_ROOT_MISMATCH' });
      await node.authority.authenticate(assetOf(3), deadline());
      expect(node.single).toEqual([2]);
    });
  });

  it('reads the rest of the exchange together again once the views are older than 30 seconds', async () => {
    const node = chainWith(5);
    let now = 1_000;
    const views = createExchangeChainViews(node.chain, uals(5), () => now)!;
    await expect(views.viewsFor(kaIdOf(1))).resolves.toBeDefined();
    now += EXCHANGE_CHAIN_VIEWS_MAX_AGE_MS;
    await expect(views.viewsFor(kaIdOf(2))).resolves.toBeDefined();
    expect(node.shared).toEqual([[1, 2, 3, 4, 5]]);
    now += 1;
    await expect(views.viewsFor(kaIdOf(3))).resolves.toBeDefined();
    expect(node.shared).toEqual([[1, 2, 3, 4, 5], [3, 4, 5]]);
    now -= 5_000; // Clock set back: the age is unknown.
    await expect(views.viewsFor(kaIdOf(4))).resolves.toBeDefined();
    expect(node.shared).toHaveLength(3);
    now += EXCHANGE_CHAIN_VIEWS_MAX_AGE_MS + 1;
    // The last one alone, one that is asked for again, and one nobody asked the peer for: each on its own.
    await expect(views.viewsFor(kaIdOf(5))).resolves.toBeUndefined();
    await expect(views.viewsFor(kaIdOf(4))).resolves.toBeUndefined();
    await expect(views.viewsFor(kaIdOf(9))).resolves.toBeUndefined();
    expect(node.shared).toHaveLength(3);
  });

  it('counts the age of the views from the request, not from the answer', async () => {
    const node = chainWith(3);
    let now = 0;
    const views = createExchangeChainViews(node.chain, uals(3), () => now)!;
    node.readShared.mockImplementationOnce(async kaIds => {
      now += EXCHANGE_CHAIN_VIEWS_MAX_AGE_MS + 1;
      return new Map(kaIds.map(kaId => [kaId, node.state.get(kaId)!]));
    });
    await expect(views.viewsFor(kaIdOf(1))).resolves.toBeUndefined();
  });

  it.each([
    ['the chain has no contract for shared reads', async () => undefined],
    ['the shared read fails', async () => { throw new Error('refused'); }],
  ])('reads each asset on its own, after one try, when %s', async (_name, answer) => {
    const node = chainWith(4);
    node.readShared.mockImplementation(answer);
    await node.authority.sharingChainViews!({}, uals(4), async () => {
      for (const index of [1, 2, 3, 4]) await node.authority.authenticate(assetOf(index), deadline());
    });
    expect(node.readShared).toHaveBeenCalledTimes(1);
    expect(node.single).toEqual([1, 2, 3, 4]);
  });

  it('reads an asset without a shared answer on its own, and keeps the other answers', async () => {
    const node = chainWith(3);
    node.readShared.mockImplementationOnce(async kaIds => new Map(kaIds.filter(kaId => kaId !== kaIdOf(1))
      .map(kaId => [kaId, node.state.get(kaId)!])));
    await node.authority.sharingChainViews!({}, uals(3), async () => {
      for (const index of [1, 2, 3]) await node.authority.authenticate(assetOf(index), deadline());
    });
    expect(node.single).toEqual([1]);
  });

  it('ends with its caller when that is cancelled during the shared read', async () => {
    const node = chainWith(3);
    const cancelled = new AbortController();
    node.readShared.mockImplementationOnce(async () => { cancelled.abort(new Error('node stops')); throw new Error('aborted'); });
    const views = createExchangeChainViews(node.chain, uals(3))!;
    await expect(views.viewsFor(kaIdOf(1), cancelled.signal)).rejects.toThrow('node stops');
  });

  it('shares nothing for one asset, for a chain adapter without the read, or outside its exchange', async () => {
    const node = chainWith(3);
    expect(createExchangeChainViews(node.chain, uals(1))).toBeUndefined();
    expect(createExchangeChainViews({ ...node.chain, readKnowledgeAssetChainViews: undefined } as ChainAdapter, uals(3))).toBeUndefined();
    await node.authority.sharingChainViews!({}, uals(1), () => Promise.resolve(node.authority.authenticate(assetOf(1), deadline())));
    await expect(node.authority.sharingChainViews!({}, uals(3), async () => { throw new Error('exchange failed'); })).rejects.toThrow('exchange failed');
    await node.authority.authenticate(assetOf(2), deadline());
    expect(node.shared).toEqual([]);
    expect(node.single).toEqual([1, 2]);
  });

  it('is used by a recovery of missing assets, and not by the refresh of an updated one', async () => {
    const node = chainWith(3);
    vi.spyOn(durableExecution, 'runDurableRecovery').mockImplementation(async ({ authority }) => {
      for (const index of [1, 2, 3]) await authority.authenticate(assetOf(index), deadline());
      return { admission: {}, result: {} } as never;
    });
    const recover = (purpose?: 'vm-update-refresh') => runExactRecovery({
      host: { owner: {} } as never, authority: node.authority, ctx: createOperationContext('sync'), remotePeerId: 'peer',
      contextGraphId: GRAPH, options: {},
      policy: exactAssetFetchSessionPolicy(createUalOnlyExactAssetSelection(uals(3)), purpose as never),
    });
    await recover();
    expect(node.shared).toEqual([[1, 2, 3]]);
    expect(node.single).toEqual([]);
    await recover('vm-update-refresh');
    expect(node.shared).toHaveLength(1);
    expect(node.single).toEqual([1, 2, 3]);
  });
});
