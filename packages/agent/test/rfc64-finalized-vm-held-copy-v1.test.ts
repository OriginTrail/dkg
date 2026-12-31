// SPDX-License-Identifier: Apache-2.0

/**
 * A private catalog lane against the author's finalized assets of the whole graph: what the lane can't
 * supply must be held at the exact finalized version before the lane's head advances.
 */
import {
  MemoryLayer, contextGraphLayerUri, contextGraphMetaUri, type Digest32V1, type EvmAddressV1, type MemberRosterV1,
} from '@origintrail-official/dkg-core';
import {
  computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata, readConfirmedGraphKnowledgeAssetMetadataEnvelope,
} from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad, type QueryResult } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it } from 'vitest';

import { createRfc64FinalizedVmAgentPrecommitV1 } from '../src/rfc64/finalized-vm-agent-precommit-v1.js';
import type { FinalizedVmPlacementEvidenceV1 } from '../src/rfc64/finalized-vm-composer-v1.js';
import { FinalizedVmHeldCopyMemoryV1, type FinalizedVmHeldCopyV1 } from '../src/rfc64/finalized-vm-held-copy-memory-v1.js';
import { Rfc64PublicCatalogNativeReceiverErrorV1 } from '../src/rfc64/public-catalog-native-receiver-v1.js';
import { classifyRfc64CatalogReconciliationTerminalReasonV1 } from '../src/rfc64/public-catalog-reconciliation-failure-v1.js';
import {
  RFC64_VM_AUTHOR as AUTHOR, RFC64_VM_BLOCK_HASH, RFC64_VM_CG_STORAGE, RFC64_VM_CHAIN_ID,
  RFC64_VM_CONTEXT_GRAPH_NAME as GRAPH, RFC64_VM_KAV10, RFC64_VM_KA_STORAGE, RFC64_VM_NETWORK_ID,
  RFC64_VM_ON_CHAIN_CONTEXT_GRAPH_ID, RFC64_VM_PUBLISHER, createRfc64FinalizedVmPlacementFixture,
  rfc64VmPackKaId, rfc64VmUal,
} from './support/rfc64-finalized-vm-placement-fixture.js';
import {
  acceptedRfc64VmPolicySnapshot, rfc64FinalizedVmPrecommitOptions, rfc64FinalizedVmPrecommitPlan,
} from './support/rfc64-finalized-vm-precommit-fixture.js';
import { createFinalizedVmLoopbackRpcV1 } from './support/rfc64-finalized-vm-loopback-fixture.js';
import { createLoopbackJsonRpcTestHarness, sendJsonRpcError, sendJsonRpcResult } from '../../chain/test/loopback-rpc-harness.js';

const rpcHarness = createLoopbackJsonRpcTestHarness();
afterEach(async () => { await rpcHarness.stopAll(); });

const NEW_OWNER = `0x${'77'.repeat(20)}` as EvmAddressV1;
/** One triple for each line of `value`. */
const content = (value: string): Quad[] => value.split('\n')
  .map(line => ({ subject: 'urn:test:asset', predicate: 'urn:test:value', object: `"${line}"`, graph: '' }));
const rootOf = (value: string) => ethers.hexlify(computeFlatKCRootV10(content(value), [])).toLowerCase() as Digest32V1;

interface OnChain { readonly number: bigint; readonly value: string; readonly version: string; readonly author?: EvmAddressV1; readonly owner?: EvmAddressV1 }

/** A member's node, before the head of the author's root lane with these rows is applied. */
async function memberNode(chain: readonly OnChain[], rows: readonly FinalizedVmPlacementEvidenceV1[]) {
  const rpc = createFinalizedVmLoopbackRpcV1({
    accessPolicy: 1, active: true, assertedAtChainId: RFC64_VM_CHAIN_ID, assertedAtKav10Address: RFC64_VM_KAV10,
    knowledgeAssetStorageAddress: RFC64_VM_KA_STORAGE,
    assets: chain.map(({ number, value, version, author, owner }) => ({
      assertionRoot: rootOf(value), assertionVersion: version, authorAddress: author ?? AUTHOR,
      kaId: rfc64VmPackKaId(number), publisherAddress: RFC64_VM_PUBLISHER, ...(owner ? { ownerAddress: owner } : {}),
    })),
    blockHash: RFC64_VM_BLOCK_HASH, blockNumberQuantity: '0x7c', contextGraphStorageAddress: RFC64_VM_CG_STORAGE,
    nameHash: ethers.keccak256(ethers.toUtf8Bytes(GRAPH)) as never, networkId: RFC64_VM_NETWORK_ID,
    onChainContextGraphId: RFC64_VM_ON_CHAIN_CONTEXT_GRAPH_ID, ownerAddress: AUTHOR, publishPolicy: 1,
  });
  const server = await rpcHarness.start((call, response) => {
    try {
      sendJsonRpcResult(response, call, rpc.respond(call.method, call.params));
    } catch (cause) {
      sendJsonRpcError(response, call, -32602, cause instanceof Error ? cause.message : String(cause));
    }
  });
  const accepted = acceptedRfc64VmPolicySnapshot();
  const policy = { ...accepted.policy, accessPolicy: 1 as const };
  const roster = {
    networkId: policy.networkId, contextGraphId: policy.contextGraphId,
    ownershipTransitionDigest: policy.ownershipTransitionDigest, era: policy.era, version: '0',
    previousRosterDigest: null, policyDigest: accepted.policyDigest,
    administrativeDelegationDigest: policy.administrativeDelegationDigest,
    members: [{ agentAddress: AUTHOR, roles: ['provider'] }], issuedAt: '1700000000000',
  } satisfies MemberRosterV1;
  const snapshot = Object.freeze({ ...accepted, policy, roster });
  const store = new OxigraphStore();
  const handler = createRfc64FinalizedVmAgentPrecommitV1(rfc64FinalizedVmPrecommitOptions({
    store, rpcEndpoints: [server.url], acceptedPolicySnapshotForCatalogScope: () => snapshot,
  }));
  return {
    store,
    ownersAsked: () => rpc.calls.filter(({ method, params }) => method === 'eth_call'
      && (params[0] as { data: string }).data.startsWith(ethers.id('ownerOf(uint256)').slice(0, 10))).length,
    /** The node got this version over the chain. `stored` is what its graph holds, when that is something else. */
    hold: async (number: bigint, value: string, version: string, subGraphName?: string, stored = value) => {
      const graph = contextGraphLayerUri(GRAPH, MemoryLayer.VerifiableMemory, AUTHOR, Number(number), subGraphName);
      await store.insert(content(stored).map(quad => ({ ...quad, graph })));
      await store.insert([...generateGraphKnowledgeAssetMetadata({
        contextGraphId: GRAPH, ual: rfc64VmUal(number), merkleRoot: ethers.getBytes(rootOf(value)), publisherPeerId: 'peer',
        accessPolicy: 'ownerOnly', allowedPeers: [], timestamp: new Date('2026-07-22T08:00:00.000Z'), assertionVersion: version,
        authorAddress: AUTHOR, publicTripleCount: content(value).length, privateTripleCount: 0, assertionGraph: graph, ...(subGraphName ? { subGraphName } : {}),
      }, {
        status: 'confirmed',
        confirmation: {
          kind: 'finalized-materialization',
          provenance: { batchId: BigInt(rfc64VmPackKaId(number)), materializedVersion: { blockNumber: 123, txIndex: 0 } },
        },
      })]);
      expect(await store.countQuads(contextGraphMetaUri(GRAPH))).toBeGreaterThan(0);
    },
    apply: () => handler({ ...rfc64FinalizedVmPrecommitPlan(), rows }, new AbortController().signal),
    verified: (number: bigint) => store.countQuads(contextGraphLayerUri(GRAPH, MemoryLayer.VerifiableMemory, AUTHOR, Number(number))),
  };
}

const row = (number: bigint, value: string, version: string) => createRfc64FinalizedVmPlacementFixture({
  kaNumber: number, assertionRoot: rootOf(value), assertionVersion: version, publicTripleCount: 1,
});

/** Refused for now, in the way the receiver reports as known-incomplete and tries again. */
async function expectIncomplete(applied: Promise<unknown>) {
  const cause = await applied.then(() => undefined, (error: unknown) => error);
  expect(cause).toMatchObject({ code: 'finalized-vm-composition-incomplete' });
  expect(classifyRfc64CatalogReconciliationTerminalReasonV1(
    new Rfc64PublicCatalogNativeReceiverErrorV1('catalog-native-receiver-activation', 'refused', { cause }),
  )).toBe('no-authorized-provider');
}

describe('an asset of the author that has no row in the root lane of a private graph', () => {
  const chain = [{ number: 1n, value: 'root lane', version: '1' }, { number: 2n, value: 'elsewhere', version: '2' }];
  const member = async () => {
    const node = await memberNode(chain, [await row(1n, 'root lane', '1')]);
    await node.store.insert(content('root lane').map(quad => ({
      ...quad, graph: contextGraphLayerUri(GRAPH, MemoryLayer.SharedWorkingMemory, AUTHOR, 1),
    })));
    return node;
  };

  it.each([['a sub-graph', 'research'], ['the graph itself', undefined]])('lets the head advance once its finalized version is held in %s', async (_where, subGraphName) => {
    const node = await member();
    await expectIncomplete(node.apply());
    expect(await node.verified(1n)).toBe(0);

    await node.hold(2n, 'elsewhere', '2', subGraphName);

    const transaction = await node.apply();
    expect(transaction.materializationReceipts.map(({ ual }) => ual)).toEqual([rfc64VmUal(1n)]);
    expect(await node.verified(1n)).toBe(1);
  });

  it.each([
    ['an older version', 'elsewhere', '1', 'elsewhere'],
    ['another root', 'something else', '2', 'something else'],
    ['content that differs from its root', 'elsewhere', '2', 'something else'],
  ])('keeps the lane incomplete while the node holds %s', async (_what, value, version, stored) => {
    const node = await member();
    await node.hold(2n, value, version, 'research', stored);
    await expectIncomplete(node.apply());
    expect(await node.verified(1n)).toBe(0);
  });

  it('lets the head advance beside a held version of 12 MB, a size that a catalog row may have too', async () => {
    const large = Array.from({ length: 600 }, (_, line) => `${line} ${'x'.repeat(20_000)}`).join('\n');
    const node = await memberNode(
      [chain[0]!, { number: 2n, value: large, version: '2' }], [await row(1n, 'root lane', '1')],
    );
    await node.store.insert(content('root lane').map(quad => ({
      ...quad, graph: contextGraphLayerUri(GRAPH, MemoryLayer.SharedWorkingMemory, AUTHOR, 1),
    })));
    await node.hold(2n, large, '2');

    const transaction = await node.apply();
    expect(transaction.materializationReceipts.map(({ ual }) => ual)).toEqual([rfc64VmUal(1n)]);
  }, 180_000);

  it('is not called incomplete when the store could not be read', async () => {
    const node = await member();
    node.store.query = async () => { throw new Error('the store does not answer'); };
    await expect(node.apply()).rejects.toMatchObject({ code: 'finalized-vm-runtime-materialization' });
  });
});

describe('a held version that was read and proved once', () => {
  const chain = [
    { number: 1n, value: 'root lane', version: '1' },
    { number: 2n, value: 'elsewhere', version: '2' }, { number: 3n, value: 'elsewhere too', version: '1' },
  ];
  const graphOf = (number: bigint) => contextGraphLayerUri(GRAPH, MemoryLayer.VerifiableMemory, AUTHOR, Number(number), 'research');
  const member = async () => {
    const node = await memberNode(chain, [await row(1n, 'root lane', '1')]);
    await node.store.insert(content('root lane').map(quad => ({
      ...quad, graph: contextGraphLayerUri(GRAPH, MemoryLayer.SharedWorkingMemory, AUTHOR, 1),
    })));
    const query = node.store.query.bind(node.store);
    const read: string[] = [];
    node.store.query = async (sparql, options) => {
      read.push(...[2n, 3n].filter(number => /SELECT \?s \?p \?o/u.test(sparql) && sparql.includes(`<${graphOf(number)}>`)).map(String));
      return query(sparql, options);
    };
    /** Whose content the check has read since the last call. */
    return { ...node, contentRead: () => read.splice(0) };
  };

  it('is not read again for the next head, nor after an attempt that another asset stopped', async () => {
    const node = await member();
    await node.hold(2n, 'elsewhere', '2', 'research');
    await expectIncomplete(node.apply());
    expect(node.contentRead()).toEqual(['2']);

    await node.hold(3n, 'elsewhere too', '1', 'research');
    await node.apply();
    expect(node.contentRead()).toEqual(['3']);

    await node.apply();
    expect(node.contentRead()).toEqual([]);
  });

  it.each([
    ['its content is gone', (node: Awaited<ReturnType<typeof member>>) => node.store.dropGraph(graphOf(2n))],
    ['its record is gone', (node: Awaited<ReturnType<typeof member>>) =>
      node.store.deleteByPattern({ graph: contextGraphMetaUri(GRAPH), subject: rfc64VmUal(2n) })],
  ])('counts no longer when %s, and is proved anew once it is back', async (_what, remove) => {
    const node = await member();
    await node.hold(2n, 'elsewhere', '2', 'research');
    await node.hold(3n, 'elsewhere too', '1', 'research');
    await node.apply();
    node.contentRead();

    await remove(node);
    await expectIncomplete(node.apply());

    await node.store.dropGraph(graphOf(2n));
    await node.store.deleteByPattern({ graph: contextGraphMetaUri(GRAPH), subject: rfc64VmUal(2n) });
    await node.hold(2n, 'elsewhere', '2', 'research');
    node.contentRead();
    await node.apply();
    expect(node.contentRead()).toEqual(['2']);
  });

  it('is remembered when the question about it fails, which stops the head like any store that does not answer', async () => {
    const node = await member();
    await node.hold(2n, 'elsewhere', '2', 'research');
    await expectIncomplete(node.apply());
    const { query } = node.store;
    node.store.query = async (sparql, options) => {
      if (options?.source?.startsWith('rfc64-finalized-vm-held-copy')) throw new Error('the store does not answer');
      return query(sparql, options);
    };
    await expect(node.apply()).rejects.toMatchObject({ code: 'finalized-vm-runtime-materialization' });
    node.store.query = query;
    await node.hold(3n, 'elsewhere too', '1', 'research');
    node.contentRead();
    await node.apply();
    expect(node.contentRead()).toEqual(['3']);
  });

  it('leaves the first missing asset as the reason, also when a later one is known to be missing sooner', async () => {
    const node = await member();
    const { query } = node.store;
    let laterIsKnown!: () => void;
    const later = new Promise<void>((resolve) => { laterIsKnown = resolve; });
    node.store.query = async (sparql, options) => {
      const result = await query(sparql, options);
      if (sparql.includes(rfc64VmUal(2n))) await later;
      if (sparql.includes(rfc64VmUal(3n))) setTimeout(laterIsKnown, 20);
      return result;
    };
    await expect(node.apply()).rejects.toMatchObject({ message: expect.stringContaining(`finalized KA ${rfc64VmPackKaId(2n)}`) });
  });

  it('counts no longer when another version took its place', async () => {
    const node = await member();
    await node.hold(2n, 'elsewhere', '2', 'research');
    await node.hold(3n, 'elsewhere too', '1', 'research');
    await node.apply();

    await node.store.dropGraph(graphOf(2n));
    await node.store.deleteByPattern({ graph: contextGraphMetaUri(GRAPH), subject: rfc64VmUal(2n) });
    await node.hold(2n, 'a later version', '3', 'research');

    await expectIncomplete(node.apply());
  });
});

describe('the question which proved copies are still the same', () => {
  /** Records of assets that hold one triple each; a record may name another number. */
  const proved = async (sizes: readonly number[]) => {
    const store = new OxigraphStore();
    const memory = new FinalizedVmHeldCopyMemoryV1();
    const copies: FinalizedVmHeldCopyV1[] = [];
    for (const [index, publicTripleCount] of sizes.entries()) {
      const number = BigInt(index + 1);
      const ual = rfc64VmUal(number);
      const graph = contextGraphLayerUri(GRAPH, MemoryLayer.VerifiableMemory, AUTHOR, index + 1);
      await store.insert([...content('one').map(quad => ({ ...quad, graph })), ...generateGraphKnowledgeAssetMetadata({
        contextGraphId: GRAPH, ual, merkleRoot: ethers.getBytes(rootOf('one')), publisherPeerId: 'peer', accessPolicy: 'ownerOnly',
        allowedPeers: [], timestamp: new Date('2026-07-22T08:00:00.000Z'), assertionVersion: '1', authorAddress: AUTHOR,
        publicTripleCount, privateTripleCount: 0, assertionGraph: graph,
      }, {
        status: 'confirmed',
        confirmation: {
          kind: 'finalized-materialization',
          provenance: { batchId: BigInt(rfc64VmPackKaId(number)), materializedVersion: { blockNumber: 123, txIndex: 0 } },
        },
      })]);
      const stored = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId: GRAPH, ual });
      if (stored.state !== 'confirmed') throw new Error(`no confirmed record of ${ual}`);
      copies.push({
        contextGraphId: GRAPH, ual, kaId: rfc64VmPackKaId(number), assertionVersion: '1', assertionRoot: rootOf('one'),
        subGraphName: undefined, anySubGraph: false,
      });
      memory.remember(copies[index]!, stored.envelope);
    }
    const query = store.query.bind(store);
    /** How many graphs each count request named. */
    const counted: number[] = [];
    let answer = (result: QueryResult) => result;
    store.query = async (sparql, options) => {
      const result = await query(sparql, options);
      if (options?.source !== 'rfc64-finalized-vm-held-copy-count') return result;
      counted.push(sparql.match(/COUNT\(/gu)!.length);
      return answer(result);
    };
    return {
      counted,
      answersWith: (change: typeof answer) => { answer = change; },
      stillHeld: async () => {
        const held = await memory.stillHeld(store, copies);
        return copies.flatMap((copy, index) => (held.has(copy) ? [index + 1] : []));
      },
    };
  };

  it('counts two million triples at most in one request, or one larger asset', async () => {
    const node = await proved([900_000, 900_000, 900_000, 3_000_000, 1, 1]);
    expect(await node.stillHeld()).toEqual([5, 6]);
    expect(node.counted).toEqual([2, 1, 1, 2]);
  });

  it.each([
    [20, [20]], [21, [20, 1]], [40, [20, 20]], [45, [20, 20, 5]],
  ])('counts twenty assets at most in one request (%i assets)', async (assets, counted) => {
    const node = await proved(Array.from({ length: assets }, () => 1));
    expect(await node.stillHeld()).toHaveLength(assets);
    expect(node.counted).toEqual(counted);
  });

  it('takes a copy without a count in the answer for one that is not held', async () => {
    const node = await proved([1, 1, 1]);
    node.answersWith(result => (result.type === 'bindings' ? { ...result, bindings: result.bindings.filter(row => !row['c1']) } : result));
    expect(await node.stillHeld()).toEqual([1, 3]);
  });
});

describe('300 held assets of the author in another sub-graph', () => {
  it('are proved a few at a time at first, and with a few store requests for every later head', async () => {
    const numbers = Array.from({ length: 300 }, (_, index) => BigInt(index + 2));
    const node = await memberNode([
      { number: 1n, value: 'root lane', version: '1' },
      ...numbers.map(number => ({ number, value: `asset ${number}`, version: '1' })),
    ], [await row(1n, 'root lane', '1')]);
    await node.store.insert(content('root lane').map(quad => ({
      ...quad, graph: contextGraphLayerUri(GRAPH, MemoryLayer.SharedWorkingMemory, AUTHOR, 1),
    })));
    for (const number of numbers) await node.hold(number, `asset ${number}`, '1', 'research');
    let requests = 0;
    let open = 0;
    let atMost = 0;
    const counted = <Args extends unknown[], R>(ask: (...args: Args) => Promise<R>) => async (...args: Args): Promise<R> => {
      requests += 1;
      atMost = Math.max(atMost, open += 1);
      try {
        await new Promise(resolve => setImmediate(resolve));
        return await ask(...args);
      } finally { open -= 1; }
    };
    node.store.query = counted(node.store.query.bind(node.store));
    node.store.countQuads = counted(node.store.countQuads.bind(node.store));

    await node.apply();
    expect(requests).toBeGreaterThan(300);
    expect(atMost).toBe(4);

    requests = 0;
    await node.apply();
    // 3 requests for the records of 300 assets, 15 for their counts, and what the one row of the lane takes.
    expect(requests).toBeLessThan(40);

    // One changed copy among them is still noticed.
    await node.store.dropGraph(contextGraphLayerUri(GRAPH, MemoryLayer.VerifiableMemory, AUTHOR, 250, 'research'));
    await expectIncomplete(node.apply());
  });
});

describe('an asset that was transferred and updated by its new owner', () => {
  const chain = [{ number: 1n, value: 'new owner', version: '2', author: NEW_OWNER }];
  const member = async () => memberNode(chain, [await row(1n, 'former owner', '1')]);

  it('lets the head of the former owner advance once the new version is held, and leaves that version as it is', async () => {
    const node = await member();
    await expectIncomplete(node.apply());

    await node.hold(1n, 'new owner', '2');
    const before = await node.store.query('SELECT * WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o');

    const transaction = await node.apply();
    expect(transaction.materializationReceipts).toEqual([]);
    transaction.commit();
    expect(await node.store.query('SELECT * WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o')).toEqual(before);
  });

  it('lets a head with a new asset of the former owner advance beside it', async () => {
    const node = await memberNode(
      [...chain, { number: 2n, value: 'next asset', version: '1' }],
      [await row(1n, 'former owner', '1'), await row(2n, 'next asset', '1')],
    );
    await node.store.insert(content('next asset').map(quad => ({
      ...quad, graph: contextGraphLayerUri(GRAPH, MemoryLayer.SharedWorkingMemory, AUTHOR, 2),
    })));
    await expectIncomplete(node.apply());
    expect(await node.verified(2n)).toBe(0);

    await node.hold(1n, 'new owner', '2');

    const transaction = await node.apply();
    expect(transaction.materializationReceipts.map(({ ual }) => ual)).toEqual([rfc64VmUal(2n)]);
    expect(await node.verified(2n)).toBe(1);
    const held = await node.store.query(
      `SELECT ?o WHERE { GRAPH <${contextGraphLayerUri(GRAPH, MemoryLayer.VerifiableMemory, AUTHOR, 1)}> { ?s ?p ?o } }`,
    );
    expect(held).toMatchObject({ bindings: [{ o: '"new owner"' }] });
  });

  it.each([
    ['the former owner\'s version', 'former owner', '1', undefined],
    ['another root', 'something else', '2', undefined],
    ['a copy in another sub-graph than the row', 'new owner', '2', 'research'],
  ])('keeps the lane incomplete while the node holds %s', async (_what, value, version, subGraphName) => {
    const node = await member();
    await node.hold(1n, value, version, subGraphName);
    await expectIncomplete(node.apply());
  });
});

describe('an asset whose author updated it without a row for the new version', () => {
  const member = async () => {
    const node = await memberNode(
      [{ number: 1n, value: 'updated', version: '2' }, { number: 2n, value: 'next asset', version: '1' }],
      [await row(1n, 'as published', '1'), await row(2n, 'next asset', '1')],
    );
    await node.store.insert(content('next asset').map(quad => ({
      ...quad, graph: contextGraphLayerUri(GRAPH, MemoryLayer.SharedWorkingMemory, AUTHOR, 2),
    })));
    return node;
  };

  it('lets the head advance with the author\'s next asset once the update is held', async () => {
    const node = await member();
    await expectIncomplete(node.apply());
    expect(await node.verified(2n)).toBe(0);

    await node.hold(1n, 'updated', '2');

    const transaction = await node.apply();
    expect(transaction.materializationReceipts.map(({ ual }) => ual)).toEqual([rfc64VmUal(2n)]);
    expect(await node.verified(2n)).toBe(1);
    // The receiver has written the older version to shared memory by then, and takes it out again.
    expect(transaction.supersededKaIds).toEqual([rfc64VmPackKaId(1n)]);
  });

  it.each([
    ['the version of the row', 'as published', '1'],
    ['another root', 'something else', '2'],
  ])('keeps the lane incomplete while the node holds %s', async (_what, value, version) => {
    const node = await member();
    await node.hold(1n, value, version);
    await expectIncomplete(node.apply());
    expect(await node.verified(2n)).toBe(0);
  });
});

describe('a row newer than the version that another owner signed', () => {
  const transferred = (owner?: EvmAddressV1) => [{ number: 1n, value: 'new owner', version: '2', author: NEW_OWNER, owner }];
  const member = async (owner: EvmAddressV1 | undefined, rowVersion: string) => {
    const node = await memberNode(transferred(owner), [await row(1n, 'former owner', rowVersion)]);
    await node.hold(1n, 'new owner', '2');
    return node;
  };

  it('stays when its author has got the asset back', async () => {
    const node = await member(AUTHOR, '3');

    const transaction = await node.apply();

    expect(transaction.supersededKaIds).toEqual([]);
    expect(transaction.materializationReceipts).toEqual([]);
  });

  it('keeps the lane incomplete while the other owner\'s version is not held', async () => {
    const node = await memberNode(transferred(AUTHOR), [await row(1n, 'former owner', '3')]);
    await expectIncomplete(node.apply());
  });

  it('is given up while somebody else owns the asset', async () => {
    const node = await member(NEW_OWNER, '3');
    expect((await node.apply()).supersededKaIds).toEqual([rfc64VmPackKaId(1n)]);
  });

  it('refuses the head while the owner can\'t be read', async () => {
    const node = await member(undefined, '3');
    await expect(node.apply()).rejects.toThrow();
  });

  it('is the only one for which the owner is asked', async () => {
    const node = await member(AUTHOR, '1');
    expect((await node.apply()).supersededKaIds).toEqual([rfc64VmPackKaId(1n)]);
    expect(node.ownersAsked()).toBe(0);
  });
});
