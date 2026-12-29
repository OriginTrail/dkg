// SPDX-License-Identifier: Apache-2.0

/**
 * The message about a confirmed update takes the shared copy of that version away, and leaves what the author has
 * shared since: on the author's node and on another one, whether the message comes after that share or before it.
 */
import { ethers } from 'ethers';
import { describe, expect, it } from 'vitest';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, buildAssertionSealQuads, buildCatalogAssertionScopeV1, contextGraphMetaUri, createGraphKnowledgeAssetScope,
  encodeKAUpdateRequest, encodeWorkspacePublishRequest, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { UpdateHandler, computeFlatKCRootV10, computePrivateRootV10 } from '../src/index.js';
import { SharedMemoryHandler } from '../src/workspace-handler.js';
import { AGENT, CG, DKG, ENTITY_1, ENTITY_3, NAME, SCHEMA, q } from './_helpers/assertion-pull.js';
import { publishedAsset, setValues } from './_helpers/published-asset.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';
import { signedWorkspaceShare } from './_helpers/rootless-workspace.js';

const INTEGER = '^^<http://www.w3.org/2001/XMLSchema#integer>';
const PUBLISHER = '0x2222222222222222222222222222222222222222';
const content = (value: string) => [q(ENTITY_3, SCHEMA, `"${value}"`)];
const secret = (value: string) => [q(ENTITY_1, 'urn:test:secret', `"${value}"`)];
type Content = { publicQuads: Quad[]; privateQuads?: Quad[] };

const graphOf = (ual: string, version: number, layer: MemoryLayer) =>
  knowledgeAssetLayerGraphUri(CG, layer, createGraphKnowledgeAssetScope(ual, version));
async function valuesIn(store: TripleStore, graph: string): Promise<unknown[]> {
  const found = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { ?s ?p ?o } }`);
  return found.type === 'bindings' ? found.bindings.map((row) => row['o']) : [];
}
const shared = (store: TripleStore, ual: string) => valuesIn(store, graphOf(ual, 2, MemoryLayer.SharedWorkingMemory));
const published = (store: TripleStore, ual: string) => valuesIn(store, graphOf(ual, 2, MemoryLayer.VerifiableMemory));

/** The message of another publisher arrives: the chain has confirmed version 2 with this content. */
async function confirmedElsewhere(store: TripleStore, ual: string, { publicQuads, privateQuads = [] }: Content): Promise<void> {
  const { agentAddress, kaNumber } = createGraphKnowledgeAssetScope(ual, 2);
  const kaId = (BigInt(agentAddress) << 96n) | BigInt(kaNumber);
  const privateMerkleRoot = computePrivateRootV10(privateQuads);
  const root = computeFlatKCRootV10(publicQuads, privateMerkleRoot ? [privateMerkleRoot] : []);
  const chain = {
    chainId: ual.split(':').slice(2).join(':').split('/')[0],
    verifyKAUpdate: async () => ({ verified: true, onChainMerkleRoot: root, blockNumber: 20, txIndex: 3, merkleRootCount: 2n, authorAddress: agentAddress }),
    getKAContextGraphId: async () => 42n,
  } as unknown as ChainAdapter;
  const handler = new UpdateHandler(store, chain, new TypedEventBus(), {
    knownBatchContextGraphs: new Map([[kaId.toString(), CG]]), resolveOnChainCgId: async () => '42', writeLocks: new Map(),
  });
  const graph = graphOf(ual, 2, MemoryLayer.VerifiableMemory);
  await handler.handle(encodeKAUpdateRequest({
    contextGraphId: CG, batchId: kaId, manifest: [], publisherPeerId: 'other-publisher', publisherAddress: PUBLISHER,
    nquads: new TextEncoder().encode(publicQuads.map((quad) => `<${quad.subject}> <${quad.predicate}> ${quad.object} <${graph}> .`).join('\n')),
    txHash: `0x${'ab'.repeat(32)}`, blockNumber: 20, newMerkleRoot: root, timestampMs: Date.now(),
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: ual, assertionVersion: '2',
    publicTripleCount: publicQuads.length, privateTripleCount: privateQuads.length, ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
  }), 'other-publisher');
  expect(await published(store, ual), 'the published copy').toEqual(publicQuads.map((quad) => quad.object));
}

describe('on the author\'s node', () => {
  /** Version 1 is published. */
  async function author() {
    const { publisher, store, kaUal, lifecycle } = await publishedAsset();
    const next = async (value: string, version: number, privateQuads: Quad[] = []) => {
      await publisher.assertionWrite(CG, NAME, AGENT, content(value));
      if (privateQuads.length > 0) await publisher.assertionWritePrivate(CG, NAME, AGENT, privateQuads);
      await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AGENT, assertionVersion: String(version) });
      await publisher.assertionPromote(CG, NAME, AGENT);
    };
    await publisher.assertionReopenEmpty(CG, NAME, AGENT);
    return { publisher, store, ual: kaUal, lifecycle, next };
  }

  it('a later share with other content stays, and its author can open it again', async () => {
    const { publisher, store, ual, next } = await author();
    await next('later', 2);
    await confirmedElsewhere(store, ual, { publicQuads: content('published') });
    expect(await shared(store, ual)).toEqual(['"later"']);
    await publisher.assertionPullFrom(CG, NAME, AGENT, 'swm');
    expect((await publisher.assertionQuery(CG, NAME, AGENT)).map((quad) => quad.object)).toEqual(['"later"']);
  });

  it('a later share stays that differs in its private part only', async () => {
    const { store, ual, next } = await author();
    await next('same', 2, secret('later'));
    await confirmedElsewhere(store, ual, { publicQuads: content('same'), privateQuads: secret('published') });
    expect(await shared(store, ual)).toEqual(['"same"']);
  });

  it('the published share goes, and the next one stays when the message comes again', async () => {
    const { publisher, store, ual, lifecycle, next } = await author();
    await next('published', 2);
    await confirmedElsewhere(store, ual, { publicQuads: content('published') });
    expect(await shared(store, ual)).toEqual([]);

    // The name is recorded as published, which this message leaves to another step.
    const root = Buffer.from(computeFlatKCRootV10(content('published'), [])).toString('hex');
    for (const [name, values] of [['state', ['"published"']], ['memoryLayer', ['"VM"']], ['vmCurrentAssertion', [`"${root}"`]], ['shareOperationId', []]] as const) {
      await setValues(store, lifecycle, `${DKG}${name}`, values);
    }
    await publisher.assertionReopenEmpty(CG, NAME, AGENT);
    await next('later', 3);
    await confirmedElsewhere(store, ual, { publicQuads: content('published') });
    expect(await shared(store, ual)).toEqual(['"later"']);
  });
});

describe('on another node', () => {
  const AUTHOR = new ethers.Wallet(`0x${'11'.repeat(32)}`);
  const UAL = `did:dkg:evm:31337/${AUTHOR.address.toLowerCase()}/7`;
  const PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
  const LANE = { contextGraphId: CG, subGraphName: null } as Parameters<typeof buildCatalogAssertionScopeV1>[0];
  const CATALOG_META = `did:dkg:context-graph:${buildCatalogAssertionScopeV1(LANE)}/_meta`;
  const T0 = Date.now() - 60_000;

  function member() {
    const store = new OxigraphStore();
    const handler = new SharedMemoryHandler(store, new TypedEventBus());
    /** The author's signed share arrives, `at` seconds after the first one. */
    const arrives = async (value: string, at: number, { version = '2', privateQuads = [] as Quad[] } = {}) => {
      const privateMerkleRoot = computePrivateRootV10(privateQuads);
      return handler.handle(await signedWorkspaceShare(encodeWorkspacePublishRequest({
        contextGraphId: CG, nquads: new TextEncoder().encode(`<${ENTITY_3}> <${SCHEMA}> "${value}" <did:dkg:context-graph:${CG}> .`),
        manifest: [], publisherPeerId: PEER, shareOperationId: `op-${version}-${at}`, timestampMs: T0 + at * 1000,
        agentAddress: AUTHOR.address.toLowerCase(), kaNumber: '7', contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
        kaUal: UAL, assertionVersion: version, publicTripleCount: 1, privateTripleCount: privateQuads.length,
        ...(privateMerkleRoot ? { privateMerkleRoot } : {}),
      }), AUTHOR), PEER);
    };
    /** The node has the record of version 1, and then the message about version 2 arrives. */
    const confirmed = async (part: Content) => {
      if ((await published(store, UAL)).length === 0) {
        await store.insert([['contentScopeVersion', `"${GRAPH_KA_CONTENT_SCOPE_VERSION}"${INTEGER}`], ['assertionVersion', `"1"${INTEGER}`], ['accessPolicy', '"public"'],
          ['publisherPeerId', `"${PEER}"`]].map(([name, object]) => q(UAL, `${DKG}${name}`, object!, contextGraphMetaUri(CG))));
      }
      await confirmedElsewhere(store, UAL, part);
    };
    return { store, arrives, confirmed, shared: () => shared(store, UAL) };
  }

  it('a later share with other content stays, whether or not the published one was here before it', async () => {
    for (const before of [true, false]) {
      const node = member();
      if (before) expect(await node.arrives('published', 0)).toMatchObject({ applied: true });
      expect(await node.arrives('later', 10)).toMatchObject({ applied: true });
      await node.confirmed({ publicQuads: content('published') });
      expect(await node.shared(), `published share here before: ${before}`).toEqual(['"later"']);
    }
  });

  it('a later share stays that differs in its private part only, which this node does not hold', async () => {
    const node = member();
    expect(await node.arrives('same', 0, { privateQuads: secret('later') })).toMatchObject({ applied: true });
    await node.confirmed({ publicQuads: content('same'), privateQuads: secret('published') });
    expect(await node.shared()).toEqual(['"same"']);
  });

  it.each([['the published share', 'published', '2'], ['a share of the version before', 'older', '1']])('%s goes', async (_what, value, version) => {
    const node = member();
    expect(await node.arrives(value, 0, { version })).toMatchObject({ applied: true });
    await node.confirmed({ publicQuads: content('published') });
    expect(await node.shared()).toEqual([]);
  });

  it('after the message the version is the published one, and a share of the next one is taken', async () => {
    const node = member();
    expect(await node.arrives('published', 0)).toMatchObject({ applied: true });
    await node.confirmed({ publicQuads: content('published') });
    expect(await node.arrives('later', 10)).toMatchObject({ applied: false, retryable: false });
    expect(await node.shared()).toEqual([]);
    expect(await node.arrives('next', 20, { version: '3' })).toMatchObject({ applied: true });
    await node.confirmed({ publicQuads: content('published') });
    expect(await node.shared()).toEqual(['"next"']);
  });

  it.each([['later', ['"later"']], ['published', []]])('a share that only the catalog\'s seal names is told by its content (%s)', async (value, left) => {
    const node = member();
    const [quad] = content(value);
    await node.store.insert([
      { ...quad!, graph: graphOf(UAL, 2, MemoryLayer.SharedWorkingMemory) },
      ...buildAssertionSealQuads({
        assertionUri: 'urn:catalog:seal', metaGraph: CATALOG_META, merkleRoot: computeFlatKCRootV10([quad!], []), authorAddress: AUTHOR.address,
        authorAttestationR: new Uint8Array(32).fill(1), authorAttestationVS: new Uint8Array(32).fill(2), authorSchemeVersion: 1,
        chainId: 31337n, kav10Address: PUBLISHER, reservedKaId: (BigInt(AUTHOR.address) << 96n) | 7n, finalizedAtIso: '2026-01-01T00:00:00.000Z',
        contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: UAL, assertionVersion: '2', publicTripleCount: 1, privateTripleCount: 0,
      }),
    ]);
    await node.confirmed({ publicQuads: content('published') });
    expect(await node.shared()).toEqual(left);
  });
});
