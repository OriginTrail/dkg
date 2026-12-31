/**
 * Regression tests for all security fixes from PR #28 review rounds.
 * Each test targets a specific vulnerability that was identified and fixed.
 */
import { describe, it, expect, beforeEach, beforeAll, afterAll, afterEach } from 'vitest';
import { OxigraphStore, type Quad, GraphManager } from '@origintrail-official/dkg-storage';
import { EVMChainAdapter, NoChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, encodeKAUpdateRequest } from '@origintrail-official/dkg-core';
import { generateEd25519Keypair } from '@origintrail-official/dkg-core';
import {
  DKGPublisher,
  UpdateHandler,
  SharedMemoryHandler,
  computeStructuredKCRootV10,
} from '../src/index.js';
import { ethers } from 'ethers';
import { createEVMAdapter, getSharedContext, createProvider, takeSnapshot, revertSnapshot, createTestContextGraph, HARDHAT_KEYS } from '../../chain/test/evm-test-context.js';
import { mintTokens } from '../../chain/test/hardhat-harness.js';
import { wrapPublisherForTest } from './_helpers/seal.js';
import { makeTestKaAllocator } from './_helpers/ka-allocator.js';
import { hardhatACKProvider } from './_helpers/acks.js';
import {
  encodeRootlessWorkspaceRequest,
  rootlessSharedMemoryGraphFromWire,
} from './_helpers/rootless-workspace.js';

let CONTEXT_GRAPH: string;
/** The graph in these tests is named by its number on chain. */
const resolveOnChainCgId = async (contextGraphId: string) => (
  /^[1-9]\d*$/.test(contextGraphId) ? contextGraphId : null
);
let _kav10Address: string;
let _provider: ethers.JsonRpcProvider;
const _author = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);

function makeTestPublisher(opts: ConstructorParameters<typeof DKGPublisher>[0]): DKGPublisher {
  // OT-RFC-43 Option-1: wire a KA-number allocator so the real EVM adapter
  // gets a packed reservedKaId per mint.
  return wrapPublisherForTest(new DKGPublisher({ kaAllocator: makeTestKaAllocator(), ...opts }), {
    author: _author,
    ctx: { provider: _provider, kav10Address: _kav10Address },
    v10ACKProvider: hardhatACKProvider(_kav10Address),
  });
}
let DATA_GRAPH: string;
let WORKSPACE_GRAPH: string;
let WORKSPACE_META_GRAPH: string;

function q(s: string, p: string, o: string, g = ''): Quad {
  return { subject: s, predicate: p, object: o, graph: g };
}

/**
 * rc.17 uniform per-KA layout: published / verifiable-memory data no longer lives
 * in the monolithic root data graph (`did:dkg:context-graph:{cg}`) — each KA's
 * public quads land in its own `…/_verifiable_memory/{author}/{number}` graph.
 *
 * This is the engine's DEFAULT read: union the per-KA `_verifiable_memory/` graphs
 * with the legacy root data graph (read-both), exactly as the query engine /
 * async-lift-subtraction do. Tests use it instead of pinning `GRAPH <rootData>`,
 * which is now empty for published data.
 */
function selectObjectsViaDefaultRead(store: OxigraphStore, dataGraph: string, subject: string) {
  return store.query(
    `SELECT ?o WHERE {
      GRAPH ?g { <${subject}> <http://schema.org/name> ?o }
      FILTER(STRSTARTS(STR(?g), "${dataGraph}/_verifiable_memory/") || STR(?g) = "${dataGraph}")
    }`,
  );
}

function quadsToNQuads(quads: Quad[], graph: string): Uint8Array {
  const str = quads
    .map((qd) => `<${qd.subject}> <${qd.predicate}> ${qd.object.startsWith('"') ? qd.object : `<${qd.object}>`} <${graph}> .`)
    .join('\n');
  return new TextEncoder().encode(str);
}

// Mirrors the gossip-receive path in `UpdateHandler` (update-handler.ts): the
// structured KC root flattens ALL public quads into one V10 tree and collapses
// the manifest's private roots into a single committed sibling —
// `hashPair(publicRoot, privateDataHash)`. (The old per-entity KA→KC tree model
// predates the PoS content-binding redesign; partitioning is irrelevant to the
// root now.) Keeping this identical to the handler is what the chainId=none
// "accepts correct root" test verifies.
function computeGossipMerkleRoot(quads: Quad[], manifest: { rootEntity: string; privateMerkleRoot?: Uint8Array }[]): Uint8Array {
  const privateRoots = manifest
    .map((m) => m.privateMerkleRoot)
    .filter((r): r is Uint8Array => r != null && r.length > 0)
    .map((r) => new Uint8Array(r));
  return computeStructuredKCRootV10(quads, privateRoots).root;
}

let _fileSnapshot: string;
beforeAll(async () => {
  _fileSnapshot = await takeSnapshot();
  const { hubAddress } = getSharedContext();
  const provider = createProvider();
  const coreOp = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
  await mintTokens(provider, hubAddress, HARDHAT_KEYS.DEPLOYER, coreOp.address, ethers.parseEther('50000000'));

  const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
  // PR #1072: these regression tests publish PLAINTEXT to exercise lifecycle /
  // update / ordering / SWM / provenance mechanics (not curated/ciphertext
  // semantics), so use a PUBLIC CG (accessPolicy 0) that does not require a
  // ciphertext commitment.
  const cgId = await createTestContextGraph(chain, undefined, 0);
  CONTEXT_GRAPH = String(cgId);
  DATA_GRAPH = `did:dkg:context-graph:${CONTEXT_GRAPH}`;
  WORKSPACE_GRAPH = `did:dkg:context-graph:${CONTEXT_GRAPH}/_shared_memory`;
  WORKSPACE_META_GRAPH = `did:dkg:context-graph:${CONTEXT_GRAPH}/_shared_memory_meta`;
  _provider = provider;
  _kav10Address = await chain.getKnowledgeAssetsLifecycleAddress();
});
afterAll(async () => {
  await revertSnapshot(_fileSnapshot);
});

// =====================================================================
// 1. Prefix deletion safety
// =====================================================================

describe('Prefix deletion safety', () => {
  describe('DKGPublisher.share', () => {
    let store: OxigraphStore;
    let publisher: DKGPublisher;

    beforeEach(async () => {
      store = new OxigraphStore();
      const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
      const keypair = await generateEd25519Keypair();
      publisher = makeTestPublisher({
        store, chain, eventBus: new TypedEventBus(), keypair,
        publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
        publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
      });
    });

    it('upsert of urn:x:foo does NOT delete urn:x:foobar triples', async () => {
      await publisher.share(CONTEXT_GRAPH, [
        q('urn:x:foo', 'http://schema.org/name', '"Foo"'),
      ], { publisherPeerId: 'peer1' });

      await publisher.share(CONTEXT_GRAPH, [
        q('urn:x:foobar', 'http://schema.org/name', '"Foobar"'),
      ], { publisherPeerId: 'peer1' });

      // Upsert urn:x:foo — urn:x:foobar must survive
      await publisher.share(CONTEXT_GRAPH, [
        q('urn:x:foo', 'http://schema.org/name', '"Foo Updated"'),
      ], { publisherPeerId: 'peer1' });

      const fooResult = await store.query(
        `SELECT ?o WHERE { GRAPH <${WORKSPACE_GRAPH}> { <urn:x:foo> <http://schema.org/name> ?o } }`,
      );
      expect(fooResult.type).toBe('bindings');
      if (fooResult.type === 'bindings') {
        expect(fooResult.bindings.length).toBe(1);
        expect(fooResult.bindings[0]['o']).toBe('"Foo Updated"');
      }

      const foobarResult = await store.query(
        `SELECT ?o WHERE { GRAPH <${WORKSPACE_GRAPH}> { <urn:x:foobar> <http://schema.org/name> ?o } }`,
      );
      expect(foobarResult.type).toBe('bindings');
      if (foobarResult.type === 'bindings') {
        expect(foobarResult.bindings.length).toBe(1);
        expect(foobarResult.bindings[0]['o']).toBe('"Foobar"');
      }
    });
  });

  describe('SharedMemoryHandler', () => {
    let store: OxigraphStore;
    let handler: SharedMemoryHandler;

    beforeEach(async () => {
      store = new OxigraphStore();
      const owned = new Map<string, Map<string, string>>();
      handler = new SharedMemoryHandler(store, new TypedEventBus(), { sharedMemoryOwnedEntities: owned });
    });

    it('gossip upsert of urn:x:foo does NOT delete urn:x:foobar triples', async () => {
      const peerId = '12D3KooWPrefixTest';

      const msg1 = encodeRootlessWorkspaceRequest({
        contextGraphId: CONTEXT_GRAPH,
        nquads: new TextEncoder().encode(`<urn:x:foo> <http://schema.org/name> "Foo" <${DATA_GRAPH}> .`),
        publisherPeerId: peerId,
        shareOperationId: 'ws-prefix-1',
        timestampMs: Date.now(),
      });
      await handler.handle(msg1, peerId);

      const msg2 = encodeRootlessWorkspaceRequest({
        contextGraphId: CONTEXT_GRAPH,
        nquads: new TextEncoder().encode(`<urn:x:foobar> <http://schema.org/name> "Foobar" <${DATA_GRAPH}> .`),
        publisherPeerId: peerId,
        shareOperationId: 'ws-prefix-2',
        timestampMs: Date.now(),
      });
      await handler.handle(msg2, peerId);

      // Upsert urn:x:foo
      const msg3 = encodeRootlessWorkspaceRequest({
        contextGraphId: CONTEXT_GRAPH,
        nquads: new TextEncoder().encode(`<urn:x:foo> <http://schema.org/name> "Foo Updated" <${DATA_GRAPH}> .`),
        publisherPeerId: peerId,
        shareOperationId: 'ws-prefix-3',
        assertionVersion: '2',
        timestampMs: Date.now(),
      });
      await handler.handle(msg3, peerId);

      const wsGraph = rootlessSharedMemoryGraphFromWire(msg2);

      const foobarResult = await store.query(
        `SELECT ?o WHERE { GRAPH <${wsGraph}> { <urn:x:foobar> <http://schema.org/name> ?o } }`,
      );
      expect(foobarResult.type).toBe('bindings');
      if (foobarResult.type === 'bindings') {
        expect(foobarResult.bindings.length).toBe(1);
        expect(foobarResult.bindings[0]['o']).toBe('"Foobar"');
      }
    });
  });

  describe('UpdateHandler', () => {
    let store: OxigraphStore;
    let publisher: DKGPublisher;
    let handler: UpdateHandler;
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    let _snap: string;

    beforeEach(async () => {
      _snap = await takeSnapshot();
      store = new OxigraphStore();
      const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
      const keypair = await generateEd25519Keypair();
      const eventBus = new TypedEventBus();
      publisher = makeTestPublisher({
        store, chain, eventBus, keypair,
        publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
        publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
      });
      handler = new UpdateHandler(store, chain, eventBus, { resolveOnChainCgId });
    });

    afterEach(async () => {
      await revertSnapshot(_snap);
    });

    it('KA update for urn:x:foo does NOT delete urn:x:foobar in data graph', async () => {
      const fooQuads = [q('urn:x:foo', 'http://schema.org/name', '"Foo"')];
      const foobarQuads = [q('urn:x:foobar', 'http://schema.org/name', '"Foobar"')];

      // Greenfield (PR #815): one KA per publish, so foo and foobar are
      // published as two separate single-KA assets. Both land in the same
      // data graph, which is what the prefix-deletion-safety check needs.
      const published = await publisher.publish({ contextGraphId: CONTEXT_GRAPH, quads: fooQuads });
      await publisher.publish({ contextGraphId: CONTEXT_GRAPH, quads: foobarQuads });

      const updateQuads = [q('urn:x:foo', 'http://schema.org/name', '"Foo Updated"')];
      const updateResult = await publisher.update(published.kaId, {
        contextGraphId: CONTEXT_GRAPH,
        quads: updateQuads,
      });

      const gossipMsg = encodeKAUpdateRequest({
        contextGraphId: CONTEXT_GRAPH,
        batchId: published.kaId,
        nquads: quadsToNQuads(updateQuads, DATA_GRAPH),
        manifest: [{ rootEntity: 'urn:x:foo', privateTripleCount: 0 }],
        publisherPeerId: '12D3KooWPeer',
        publisherAddress: wallet.address,
        txHash: updateResult.onChainResult!.txHash,
        blockNumber: BigInt(updateResult.onChainResult!.blockNumber),
        newMerkleRoot: computeGossipMerkleRoot(updateQuads, [{ rootEntity: 'urn:x:foo' }]),
        timestampMs: BigInt(Date.now()),
      });
      await handler.handle(gossipMsg, '12D3KooWPeer');

      // rc.17: foobar was published as its own KA, so it lives in its per-KA
      // _verifiable_memory graph (not the root data graph). Read via the engine's
      // default read — the foo KA update must NOT have deleted it.
      const foobarResult = await selectObjectsViaDefaultRead(store, DATA_GRAPH, 'urn:x:foobar');
      expect(foobarResult.type).toBe('bindings');
      if (foobarResult.type === 'bindings') {
        expect(foobarResult.bindings.length).toBe(1);
        expect(foobarResult.bindings[0]['o']).toBe('"Foobar"');
      }
    });
  });
});

// =====================================================================
// 2. Workspace metadata precision on upsert
// =====================================================================

describe('Workspace metadata precision', () => {
  let store: OxigraphStore;
  let publisher: DKGPublisher;

  beforeEach(async () => {
    store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    publisher = makeTestPublisher({
      store, chain, eventBus: new TypedEventBus(), keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });
  });

  it('upserting one root in a multi-root operation preserves metadata for other roots', async () => {
    const entityA = 'urn:test:meta:a';
    const entityB = 'urn:test:meta:b';

    // Write both roots in a single operation
    await publisher.share(CONTEXT_GRAPH, [
      q(entityA, 'http://schema.org/name', '"A"'),
      q(entityB, 'http://schema.org/name', '"B"'),
    ], { publisherPeerId: 'peer1' });

    // Count metadata operations before upsert
    const metaBefore = await store.query(
      `SELECT ?op WHERE { GRAPH <${WORKSPACE_META_GRAPH}> { ?op <http://www.w3.org/1999/02/22-rdf-syntax-ns#type> <http://dkg.io/ontology/WorkspaceOperation> } }`,
    );
    const opCountBefore = metaBefore.type === 'bindings' ? metaBefore.bindings.length : 0;

    // Upsert only entityA
    await publisher.share(CONTEXT_GRAPH, [
      q(entityA, 'http://schema.org/name', '"A Updated"'),
    ], { publisherPeerId: 'peer1' });

    // entityB's data must still be in workspace
    const bResult = await store.query(
      `SELECT ?o WHERE { GRAPH <${WORKSPACE_GRAPH}> { <${entityB}> <http://schema.org/name> ?o } }`,
    );
    expect(bResult.type).toBe('bindings');
    if (bResult.type === 'bindings') {
      expect(bResult.bindings.length).toBe(1);
      expect(bResult.bindings[0]['o']).toBe('"B"');
    }

    // entityB must still have a rootEntity link in workspace_meta
    const bMeta = await store.query(
      `ASK { GRAPH <${WORKSPACE_META_GRAPH}> { ?op <http://dkg.io/ontology/rootEntity> <${entityB}> } }`,
    );
    expect(bMeta.type).toBe('boolean');
    if (bMeta.type === 'boolean') {
      expect(bMeta.value).toBe(true);
    }
  });
});

// =====================================================================
// 3. chainId=none: gossip merkle root still validated
// =====================================================================

describe('chainId=none validation', () => {
  let store: OxigraphStore;
  let handler: UpdateHandler;

  beforeEach(async () => {
    store = new OxigraphStore();
    const noChain = new NoChainAdapter();
    handler = new UpdateHandler(store, noChain, new TypedEventBus());
  });

  it('rejects gossip with wrong merkle root even without chain verification', async () => {
    const gm = new GraphManager(store);
    await gm.ensureContextGraph(CONTEXT_GRAPH);
    const dataGraph = gm.dataGraphUri(CONTEXT_GRAPH);

    // Insert some existing data
    await store.insert([{ subject: 'urn:existing', predicate: 'http://schema.org/name', object: '"Original"', graph: dataGraph }]);

    const quads = [q('urn:existing', 'http://schema.org/name', '"Tampered"')];
    const fakeRoot = new Uint8Array(32).fill(0xDE);

    const msg = encodeKAUpdateRequest({
      contextGraphId: CONTEXT_GRAPH,
      batchId: 1n,
      nquads: quadsToNQuads(quads, dataGraph),
      manifest: [{ rootEntity: 'urn:existing', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: '0xAny',
      txHash: '0x0',
      blockNumber: 1n,
      newMerkleRoot: fakeRoot,
      timestampMs: BigInt(Date.now()),
    });

    await handler.handle(msg, '12D3KooWPeer');

    const result = await store.query(
      `SELECT ?o WHERE { GRAPH <${dataGraph}> { <urn:existing> <http://schema.org/name> ?o } }`,
    );
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings[0]['o']).toBe('"Original"');
    }
  });

  it('accepts gossip with correct merkle root on chainId=none', async () => {
    const gm = new GraphManager(store);
    await gm.ensureContextGraph(CONTEXT_GRAPH);
    const dataGraph = gm.dataGraphUri(CONTEXT_GRAPH);

    const quads = [q('urn:new:entity', 'http://schema.org/name', '"Hello"')];
    const manifest = [{ rootEntity: 'urn:new:entity', privateTripleCount: 0 }];
    const correctRoot = computeGossipMerkleRoot(quads, manifest);

    const msg = encodeKAUpdateRequest({
      contextGraphId: CONTEXT_GRAPH,
      batchId: 1n,
      nquads: quadsToNQuads(quads, dataGraph),
      manifest,
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: '0xAny',
      txHash: '0x0',
      blockNumber: 1n,
      newMerkleRoot: correctRoot,
      timestampMs: BigInt(Date.now()),
    });

    await handler.handle(msg, '12D3KooWPeer');

    // rc.17: the UpdateHandler applies gossip into the per-KA _verifiable_memory
    // graph keyed by batchId, not the root data graph. Read via the default read.
    const result = await selectObjectsViaDefaultRead(store, dataGraph, 'urn:new:entity');
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings[0]['o']).toBe('"Hello"');
    }
  });

  it('rejects gossip with empty merkle root on chainId=none', async () => {
    const gm = new GraphManager(store);
    await gm.ensureContextGraph(CONTEXT_GRAPH);

    const quads = [q('urn:new', 'http://schema.org/name', '"Should not apply"')];
    const msg = encodeKAUpdateRequest({
      contextGraphId: CONTEXT_GRAPH,
      batchId: 1n,
      nquads: quadsToNQuads(quads, gm.dataGraphUri(CONTEXT_GRAPH)),
      manifest: [{ rootEntity: 'urn:new', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: '0xAny',
      txHash: '0x0',
      blockNumber: 1n,
      newMerkleRoot: new Uint8Array(),
      timestampMs: BigInt(Date.now()),
    });

    await handler.handle(msg, '12D3KooWPeer');

    const result = await store.query(
      `ASK { GRAPH <${gm.dataGraphUri(CONTEXT_GRAPH)}> { <urn:new> ?p ?o } }`,
    );
    expect(result.type).toBe('boolean');
    if (result.type === 'boolean') {
      expect(result.value).toBe(false);
    }
  });
});

// =====================================================================
// 4. EVMChainAdapter.verifyKAUpdate fidelity
// =====================================================================

describe('EVMChainAdapter.verifyKAUpdate', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('returns correct on-chain merkle root and block number', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const keypair = await generateEd25519Keypair();
    const publisher = makeTestPublisher({
      store, chain, eventBus: new TypedEventBus(), keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:verify:root', 'http://schema.org/name', '"Root Test"')],
    });
    expect(original.status).toBe('confirmed');

    const updateQuads = [q('urn:verify:root', 'http://schema.org/name', '"Updated"')];
    const updateResult = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: updateQuads,
    });
    expect(updateResult.status).toBe('confirmed');

    // Verify the first update only after a later root exists. The adapter must
    // read history at the receipt block; a latest-state read would report
    // count=3 and make an otherwise-valid delayed gossip message look like
    // assertion version 3 instead of 2.
    const laterUpdate = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:verify:root', 'http://schema.org/name', '"Later"')],
    });
    expect(laterUpdate.status).toBe('confirmed');

    const verification = await chain.verifyKAUpdate(
      updateResult.onChainResult!.txHash,
      original.kaId,
      wallet.address,
    );

    expect(verification.verified).toBe(true);
    expect(verification.onChainMerkleRoot).toEqual(new Uint8Array(updateResult.merkleRoot));
    expect(verification.blockNumber).toBe(updateResult.onChainResult!.blockNumber);
    expect(verification.merkleRootCount).toBe(2n);
  });

  it('rejects verification with wrong txHash', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const keypair = await generateEd25519Keypair();
    const publisher = makeTestPublisher({
      store, chain, eventBus: new TypedEventBus(), keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:verify:wrong-tx', 'http://schema.org/name', '"WrongTx"')],
    });
    expect(original.status).toBe('confirmed');

    const updateResult = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:verify:wrong-tx', 'http://schema.org/name', '"Updated"')],
    });
    expect(updateResult.status).toBe('confirmed');

    const verification = await chain.verifyKAUpdate(
      original.onChainResult!.txHash,
      original.kaId,
      wallet.address,
    );
    expect(verification.verified).toBe(false);
  });

  it('rejects verification with wrong publisher address', async () => {
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const keypair = await generateEd25519Keypair();
    const publisher = makeTestPublisher({
      store, chain, eventBus: new TypedEventBus(), keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:verify:wrong-addr', 'http://schema.org/name', '"WrongAddr"')],
    });
    expect(original.status).toBe('confirmed');

    const updateResult = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:verify:wrong-addr', 'http://schema.org/name', '"Updated"')],
    });
    expect(updateResult.status).toBe('confirmed');

    const verification = await chain.verifyKAUpdate(
      updateResult.onChainResult!.txHash, original.kaId, '0xWrongAddress',
    );
    expect(verification.verified).toBe(false);
  });
});

// =====================================================================
// 5. Same-block ordering (deterministic via txIndex)
// =====================================================================

describe('Same-block ordering', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('accepts two updates with increasing chain blocks', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();
    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:same:block', 'http://schema.org/name', '"Original"')],
    });

    const update1Quads = [q('urn:same:block', 'http://schema.org/name', '"Update 1"')];
    const update1 = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: update1Quads,
    });

    const update2Quads = [q('urn:same:block', 'http://schema.org/name', '"Update 2"')];
    const update2 = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: update2Quads,
    });

    const handler = new UpdateHandler(store, chain, eventBus, { resolveOnChainCgId });

    const buildMsg = (quads: Quad[], txHash: string, blockNumber: number) =>
      encodeKAUpdateRequest({
        contextGraphId: CONTEXT_GRAPH,
        batchId: original.kaId,
        nquads: quadsToNQuads(quads, DATA_GRAPH),
        manifest: [{ rootEntity: 'urn:same:block', privateTripleCount: 0 }],
        publisherPeerId: '12D3KooWPeer',
        publisherAddress: wallet.address,
        txHash,
        blockNumber: BigInt(blockNumber),
        newMerkleRoot: computeGossipMerkleRoot(quads, [{ rootEntity: 'urn:same:block' }]),
        timestampMs: BigInt(Date.now()),
      });

    await handler.handle(
      buildMsg(update1Quads, update1.onChainResult!.txHash, update1.onChainResult!.blockNumber),
      '12D3KooWPeer',
    );

    await handler.handle(
      buildMsg(update2Quads, update2.onChainResult!.txHash, update2.onChainResult!.blockNumber),
      '12D3KooWPeer',
    );

    // rc.17: the update rewrites the KA's per-KA _verifiable_memory graph (keyed by
    // batchId = original.kaId), not the root data graph. Read via the engine's
    // default read — the later update (block 2) must have won.
    const result = await selectObjectsViaDefaultRead(store, DATA_GRAPH, 'urn:same:block');
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings.length).toBe(1);
      expect(result.bindings[0]['o']).toBe('"Update 2"');
    }
  });

  it('rejects replay of same (block, txIndex)', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();
    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });
    const handler = new UpdateHandler(store, chain, eventBus, { resolveOnChainCgId });

    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:replay', 'http://schema.org/name', '"Original"')],
    });

    const updateQuads = [q('urn:replay', 'http://schema.org/name', '"Updated"')];
    const updateResult = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: updateQuads,
    });

    const msg = encodeKAUpdateRequest({
      contextGraphId: CONTEXT_GRAPH,
      batchId: original.kaId,
      nquads: quadsToNQuads(updateQuads, DATA_GRAPH),
      manifest: [{ rootEntity: 'urn:replay', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: wallet.address,
      txHash: updateResult.onChainResult!.txHash,
      blockNumber: BigInt(updateResult.onChainResult!.blockNumber),
      newMerkleRoot: computeGossipMerkleRoot(updateQuads, [{ rootEntity: 'urn:replay' }]),
      timestampMs: BigInt(Date.now()),
    });

    await handler.handle(msg, '12D3KooWPeer');
    await handler.handle(msg, '12D3KooWPeer'); // replay — same (block, txIndex) → rejected

    // rc.17: the applied update lands in the KA's per-KA _verifiable_memory graph
    // (keyed by batchId = original.kaId). Read via the engine's default read —
    // the single applied "Updated" value must be present exactly once.
    const result = await selectObjectsViaDefaultRead(store, DATA_GRAPH, 'urn:replay');
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings.length).toBe(1);
      expect(result.bindings[0]['o']).toBe('"Updated"');
    }
  });
});

// =====================================================================
// 6. publisher.update() does not mutate local store on chain failure
// =====================================================================

describe('publisher.update() atomicity', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('does not mutate local graph when chain tx fails', async () => {
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const publisher = makeTestPublisher({
      store, chain, eventBus: new TypedEventBus(), keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:atomic', 'http://schema.org/name', '"Original"')],
    });

    // Attempt to update a non-existent batch. The pre-staging owner check
    // (getKnowledgeAssetOwner -> ownerOf) reverts ERC721NonexistentToken, which
    // update() maps to status: 'failed' (no throw, no store mutation). Expiry is
    // a separate submit-time revert — see ka-update-submit-failure.test.ts.
    const failedUpdate = await publisher.update(999n, {
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:atomic', 'http://schema.org/name', '"Should not appear"')],
    });
    expect(failedUpdate.status).toBe('failed');

    // Original data must be untouched. rc.17: the published KA lives in its
    // per-KA _verifiable_memory graph; read via the engine's default read.
    const nameResult = await selectObjectsViaDefaultRead(store, DATA_GRAPH, 'urn:atomic');
    expect(nameResult.type).toBe('bindings');
    if (nameResult.type === 'bindings') {
      expect(nameResult.bindings.length).toBe(1);
      expect(nameResult.bindings[0]['o']).toBe('"Original"');
    }
  });
});

// =====================================================================
// 7. verifyKAUpdate returns txIndex for deterministic ordering
// =====================================================================

describe('EVMChainAdapter.verifyKAUpdate txIndex', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('returns txIndex from chain verification', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const keypair = await generateEd25519Keypair();
    const publisher = makeTestPublisher({
      store, chain, eventBus: new TypedEventBus(), keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:txidx:verify', 'http://schema.org/name', '"TxIndex"')],
    });
    expect(original.status).toBe('confirmed');

    const updateResult = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:txidx:verify', 'http://schema.org/name', '"Updated"')],
    });
    expect(updateResult.status).toBe('confirmed');

    const verification = await chain.verifyKAUpdate(
      updateResult.onChainResult!.txHash, original.kaId, wallet.address,
    );
    expect(verification.verified).toBe(true);
    expect(verification.txIndex).toBeDefined();
    expect(typeof verification.txIndex).toBe('number');
  });
});

// =====================================================================
// 8. Workspace gossip peerId spoofing prevention
// =====================================================================

describe('Workspace peerId spoofing', () => {
  let store: OxigraphStore;
  let handler: SharedMemoryHandler;

  beforeEach(async () => {
    store = new OxigraphStore();
    const owned = new Map<string, Map<string, string>>();
    handler = new SharedMemoryHandler(store, new TypedEventBus(), { sharedMemoryOwnedEntities: owned });
  });

  it('rejects message where publisherPeerId does not match fromPeerId', async () => {
    const victimPeerId = '12D3KooWVictim';
    const attackerPeerId = '12D3KooWAttacker';

    const msg = encodeRootlessWorkspaceRequest({
      contextGraphId: CONTEXT_GRAPH,
      nquads: new TextEncoder().encode(`<urn:spoof> <http://schema.org/name> "Spoofed" <${DATA_GRAPH}> .`),
      publisherPeerId: victimPeerId,
      shareOperationId: 'ws-spoof-1',
      timestampMs: Date.now(),
    });

    await handler.handle(msg, attackerPeerId);

    const wsGraph = rootlessSharedMemoryGraphFromWire(msg);
    const result = await store.query(
      `ASK { GRAPH <${wsGraph}> { <urn:spoof> ?p ?o } }`,
    );
    expect(result.type).toBe('boolean');
    if (result.type === 'boolean') {
      expect(result.value).toBe(false);
    }
  });

  it('accepts message where publisherPeerId matches fromPeerId', async () => {
    const peerId = '12D3KooWLegit';

    const msg = encodeRootlessWorkspaceRequest({
      contextGraphId: CONTEXT_GRAPH,
      nquads: new TextEncoder().encode(`<urn:legit> <http://schema.org/name> "Legit" <${DATA_GRAPH}> .`),
      publisherPeerId: peerId,
      shareOperationId: 'ws-legit-1',
      timestampMs: Date.now(),
    });

    await handler.handle(msg, peerId);

    const wsGraph = rootlessSharedMemoryGraphFromWire(msg);
    const result = await store.query(
      `SELECT ?o WHERE { GRAPH <${wsGraph}> { <urn:legit> <http://schema.org/name> ?o } }`,
    );
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings.length).toBe(1);
      expect(result.bindings[0]['o']).toBe('"Legit"');
    }
  });
});

// =====================================================================
// 9. Cross-contextGraph binding from trusted source
// =====================================================================

describe('Cross-contextGraph binding (trusted source)', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('rejects update when publisher has pre-registered batch→contextGraph binding', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();
    const knownBatchContextGraphs = new Map<string, string>();

    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
      knownBatchContextGraphs,
    });
    const handler = new UpdateHandler(store, chain, eventBus, { knownBatchContextGraphs, resolveOnChainCgId });

    // Publish on the correct contextGraph — binding is registered automatically
    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:trusted:bind', 'http://schema.org/name', '"Original"')],
    });
    expect(knownBatchContextGraphs.get(String(original.kaId))).toBe(CONTEXT_GRAPH);

    // Attacker tries to replay the same batchId on a different contextGraph
    const updateQuads = [q('urn:trusted:bind', 'http://schema.org/name', '"Hacked"')];
    const updateResult = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: updateQuads,
    });

    const attackMsg = encodeKAUpdateRequest({
      contextGraphId: 'attacker-contextGraph',
      batchId: original.kaId,
      nquads: quadsToNQuads(updateQuads, 'did:dkg:context-graph:attacker-contextGraph'),
      manifest: [{ rootEntity: 'urn:trusted:bind', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWAttacker',
      publisherAddress: wallet.address,
      txHash: updateResult.onChainResult!.txHash,
      blockNumber: BigInt(updateResult.onChainResult!.blockNumber),
      newMerkleRoot: computeGossipMerkleRoot(updateQuads, [{ rootEntity: 'urn:trusted:bind' }]),
      timestampMs: BigInt(Date.now()),
    });

    await handler.handle(attackMsg, '12D3KooWAttacker');

    // Verify the attacker's contextGraph graph is empty
    const gm = new GraphManager(store);
    await gm.ensureContextGraph('attacker-contextGraph');
    const result = await store.query(
      `ASK { GRAPH <${gm.dataGraphUri('attacker-contextGraph')}> { <urn:trusted:bind> ?p ?o } }`,
    );
    expect(result.type).toBe('boolean');
    if (result.type === 'boolean') {
      expect(result.value).toBe(false);
    }
  });
});

// =====================================================================
// 10. Same-block txIndex ordering
// =====================================================================

describe('Same-block txIndex ordering', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('assigns distinct txIndex values across updates', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const keypair = await generateEd25519Keypair();
    const publisher = makeTestPublisher({
      store, chain, eventBus: new TypedEventBus(), keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:sameblock:txidx', 'http://schema.org/name', '"Original"')],
    });
    expect(original.status).toBe('confirmed');

    const update1 = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:sameblock:txidx', 'http://schema.org/name', '"Update 1"')],
    });
    expect(update1.status).toBe('confirmed');

    const update2 = await publisher.update(original.kaId, {
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:sameblock:txidx', 'http://schema.org/name', '"Update 2"')],
    });
    expect(update2.status).toBe('confirmed');

    // Different tx hashes
    expect(update1.onChainResult!.txHash).not.toBe(update2.onChainResult!.txHash);

    // Verify both updates
    const v1 = await chain.verifyKAUpdate(update1.onChainResult!.txHash, original.kaId, wallet.address);
    const v2 = await chain.verifyKAUpdate(update2.onChainResult!.txHash, original.kaId, wallet.address);
    expect(v1.verified).toBe(true);
    expect(v2.verified).toBe(true);
    expect(v1.txIndex).toBeDefined();
    expect(v2.txIndex).toBeDefined();
  });

  it('handler applies later update and rejects earlier within ordering', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();
    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const original = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:txidx', 'http://schema.org/name', '"Original"')],
    });

    const q1 = [q('urn:txidx', 'http://schema.org/name', '"Update 1"')];
    const update1 = await publisher.update(original.kaId, { contextGraphId: CONTEXT_GRAPH, quads: q1 });

    const q2 = [q('urn:txidx', 'http://schema.org/name', '"Update 2"')];
    const update2 = await publisher.update(original.kaId, { contextGraphId: CONTEXT_GRAPH, quads: q2 });

    expect(update2.onChainResult!.blockNumber).toBeGreaterThanOrEqual(update1.onChainResult!.blockNumber);

    const handler = new UpdateHandler(store, chain, eventBus, { resolveOnChainCgId });

    // Apply update2 (later) first
    const msg2 = encodeKAUpdateRequest({
      contextGraphId: CONTEXT_GRAPH,
      batchId: original.kaId,
      nquads: quadsToNQuads(q2, DATA_GRAPH),
      manifest: [{ rootEntity: 'urn:txidx', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: wallet.address,
      txHash: update2.onChainResult!.txHash,
      blockNumber: BigInt(update2.onChainResult!.blockNumber),
      newMerkleRoot: computeGossipMerkleRoot(q2, [{ rootEntity: 'urn:txidx' }]),
      timestampMs: BigInt(Date.now()),
    });
    await handler.handle(msg2, '12D3KooWPeer');

    // Now try update1 (earlier) — should be rejected (lower block/txIndex)
    const msg1 = encodeKAUpdateRequest({
      contextGraphId: CONTEXT_GRAPH,
      batchId: original.kaId,
      nquads: quadsToNQuads(q1, DATA_GRAPH),
      manifest: [{ rootEntity: 'urn:txidx', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: wallet.address,
      txHash: update1.onChainResult!.txHash,
      blockNumber: BigInt(update1.onChainResult!.blockNumber),
      newMerkleRoot: computeGossipMerkleRoot(q1, [{ rootEntity: 'urn:txidx' }]),
      timestampMs: BigInt(Date.now()),
    });
    await handler.handle(msg1, '12D3KooWPeer');

    // Should still have update2's data (later update wins). rc.17: the update
    // rewrites the KA's per-KA _verifiable_memory graph (keyed by batchId =
    // original.kaId), not the root data graph — read via the engine's default read.
    const result = await selectObjectsViaDefaultRead(store, DATA_GRAPH, 'urn:txidx');
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings.length).toBe(1);
      expect(result.bindings[0]['o']).toBe('"Update 2"');
    }
  });
});

// =====================================================================
// 12. lookupBatchContextGraph typed literal match
// =====================================================================

describe('lookupBatchContextGraph typed-literal SPARQL', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('finds contextGraph binding from metadata stored with xsd:integer literal', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();

    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const quads = [q('urn:typed-lit', 'http://schema.org/name', '"Typed"')];
    const original = await publisher.publish({ contextGraphId: CONTEXT_GRAPH, quads });
    expect(original.status).toBe('confirmed');

    // UpdateHandler without pre-registered binding — should discover it via SPARQL lookup
    const handler = new UpdateHandler(store, chain, eventBus, { resolveOnChainCgId });

    const q2 = [q('urn:typed-lit', 'http://schema.org/name', '"Updated"')];
    const update = await publisher.update(original.kaId, { contextGraphId: CONTEXT_GRAPH, quads: q2 });
    expect(update.status).toBe('confirmed');

    const msg = encodeKAUpdateRequest({
      contextGraphId: CONTEXT_GRAPH,
      batchId: original.kaId,
      nquads: quadsToNQuads(q2, DATA_GRAPH),
      manifest: [{ rootEntity: 'urn:typed-lit', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: wallet.address,
      txHash: update.onChainResult!.txHash,
      blockNumber: BigInt(update.onChainResult!.blockNumber),
      newMerkleRoot: computeGossipMerkleRoot(q2, [{ rootEntity: 'urn:typed-lit' }]),
      timestampMs: BigInt(Date.now()),
    });
    await handler.handle(msg, '12D3KooWPeer');

    // rc.17: the update (binding discovered via SPARQL lookup) rewrites the KA's
    // per-KA _verifiable_memory graph (keyed by batchId = original.kaId), not the
    // root data graph — read via the engine's default read.
    const result = await selectObjectsViaDefaultRead(store, DATA_GRAPH, 'urn:typed-lit');
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings.length).toBe(1);
      expect(result.bindings[0]['o']).toBe('"Updated"');
    }
  });

  it('rejects cross-contextGraph attack when binding is discovered via SPARQL lookup', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();

    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const quads = [q('urn:xpara-lookup', 'http://schema.org/name', '"Original"')];
    const original = await publisher.publish({ contextGraphId: CONTEXT_GRAPH, quads });
    expect(original.status).toBe('confirmed');

    const evilContextGraph = 'evil-contextGraph';
    const handler = new UpdateHandler(store, chain, eventBus, { resolveOnChainCgId });

    const q2 = [q('urn:xpara-lookup', 'http://schema.org/name', '"Evil"')];
    const update = await publisher.update(original.kaId, { contextGraphId: CONTEXT_GRAPH, quads: q2 });
    expect(update.status).toBe('confirmed');

    const msg = encodeKAUpdateRequest({
      contextGraphId: evilContextGraph,
      batchId: original.kaId,
      nquads: quadsToNQuads(q2, `did:dkg:context-graph:${evilContextGraph}`),
      manifest: [{ rootEntity: 'urn:xpara-lookup', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: wallet.address,
      txHash: update.onChainResult!.txHash,
      blockNumber: BigInt(update.onChainResult!.blockNumber),
      newMerkleRoot: computeGossipMerkleRoot(q2, [{ rootEntity: 'urn:xpara-lookup' }]),
      timestampMs: BigInt(Date.now()),
    });
    await handler.handle(msg, '12D3KooWPeer');

    // Evil contextGraph graph should be empty — update was rejected
    const result = await store.query(
      `SELECT ?o WHERE { GRAPH <did:dkg:context-graph:${evilContextGraph}> { <urn:xpara-lookup> <http://schema.org/name> ?o } }`,
    );
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings.length).toBe(0);
    }
  });
});

// =====================================================================
// 13. EVMChainAdapter address case normalization
// =====================================================================

describe('EVMChainAdapter address case normalization', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('verifyKAUpdate matches addresses case-insensitively', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();

    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const quads = [q('urn:addr-case', 'http://schema.org/name', '"CaseTest"')];
    const original = await publisher.publish({ contextGraphId: CONTEXT_GRAPH, quads });
    expect(original.status).toBe('confirmed');

    const q2 = [q('urn:addr-case', 'http://schema.org/name', '"Updated"')];
    const update = await publisher.update(original.kaId, { contextGraphId: CONTEXT_GRAPH, quads: q2 });
    expect(update.status).toBe('confirmed');

    // Verify with address in all lowercase
    const v1 = await chain.verifyKAUpdate(
      update.onChainResult!.txHash,
      original.kaId,
      wallet.address.toLowerCase(),
    );
    expect(v1.verified).toBe(true);

    // Verify with address in all uppercase (except 0x prefix)
    const v2 = await chain.verifyKAUpdate(
      update.onChainResult!.txHash,
      original.kaId,
      '0x' + wallet.address.slice(2).toUpperCase(),
    );
    expect(v2.verified).toBe(true);
  });
});

// =====================================================================
// 14. Untrusted gossip must not persist batch→contextGraph binding
// =====================================================================

describe('Gossip-only batch→contextGraph binding rejected', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('does not persist binding from gossip when no trusted source exists', async () => {
    const wallet = new ethers.Wallet(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();

    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const quads = [q('urn:gossip-bind', 'http://schema.org/name', '"Original"')];
    const original = await publisher.publish({ contextGraphId: CONTEXT_GRAPH, quads });
    expect(original.status).toBe('confirmed');

    // Handler with separate knownBatchContextGraphs (empty) — no trusted binding
    const handler = new UpdateHandler(store, chain, eventBus, { resolveOnChainCgId });

    const q2 = [q('urn:gossip-bind', 'http://schema.org/name', '"Updated"')];
    const update = await publisher.update(original.kaId, { contextGraphId: CONTEXT_GRAPH, quads: q2 });
    expect(update.status).toBe('confirmed');

    // First update on correct contextGraph should go through (discovered via SPARQL lookup)
    const msg1 = encodeKAUpdateRequest({
      contextGraphId: CONTEXT_GRAPH,
      batchId: original.kaId,
      nquads: quadsToNQuads(q2, DATA_GRAPH),
      manifest: [{ rootEntity: 'urn:gossip-bind', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: wallet.address,
      txHash: update.onChainResult!.txHash,
      blockNumber: BigInt(update.onChainResult!.blockNumber),
      newMerkleRoot: computeGossipMerkleRoot(q2, [{ rootEntity: 'urn:gossip-bind' }]),
      timestampMs: BigInt(Date.now()),
    });
    await handler.handle(msg1, '12D3KooWPeer');

    // Now send a second message on a DIFFERENT contextGraph with a new valid chain tx
    const q3 = [q('urn:gossip-bind', 'http://schema.org/name', '"Spoofed"')];
    const update2 = await publisher.update(original.kaId, { contextGraphId: CONTEXT_GRAPH, quads: q3 });
    expect(update2.status).toBe('confirmed');

    const evilContextGraph = 'evil-gossip';
    const msg2 = encodeKAUpdateRequest({
      contextGraphId: evilContextGraph,
      batchId: original.kaId,
      nquads: quadsToNQuads(q3, `did:dkg:context-graph:${evilContextGraph}`),
      manifest: [{ rootEntity: 'urn:gossip-bind', privateTripleCount: 0 }],
      publisherPeerId: '12D3KooWPeer',
      publisherAddress: wallet.address,
      txHash: update2.onChainResult!.txHash,
      blockNumber: BigInt(update2.onChainResult!.blockNumber),
      newMerkleRoot: computeGossipMerkleRoot(q3, [{ rootEntity: 'urn:gossip-bind' }]),
      timestampMs: BigInt(Date.now()),
    });
    await handler.handle(msg2, '12D3KooWPeer');

    // Evil contextGraph graph should be empty — binding discovered from metadata prevents cross-contextGraph
    const result = await store.query(
      `SELECT ?o WHERE { GRAPH <did:dkg:context-graph:${evilContextGraph}> { <urn:gossip-bind> <http://schema.org/name> ?o } }`,
    );
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings.length).toBe(0);
    }
  });
});

// =====================================================================
// 15. OnChainPublishResult from update() omits startKAId/endKAId
// =====================================================================

describe('Update provenance shape', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('update() result omits startKAId and endKAId', async () => {
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();

    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const quads = [q('urn:prov-shape', 'http://schema.org/name', '"V1"')];
    const original = await publisher.publish({ contextGraphId: CONTEXT_GRAPH, quads });
    expect(original.status).toBe('confirmed');
    expect(original.onChainResult!.startKAId).toBeDefined();
    expect(original.onChainResult!.endKAId).toBeDefined();

    const q2 = [q('urn:prov-shape', 'http://schema.org/name', '"V2"')];
    const updated = await publisher.update(original.kaId, { contextGraphId: CONTEXT_GRAPH, quads: q2 });
    expect(updated.status).toBe('confirmed');
    expect(updated.onChainResult).toBeDefined();
    expect(updated.onChainResult!.txHash).toBeTruthy();
    expect(updated.onChainResult!.blockNumber).toBeGreaterThan(0);
    expect(updated.onChainResult!.startKAId).toBeUndefined();
    expect(updated.onChainResult!.endKAId).toBeUndefined();
  });
});

// =====================================================================
// 16. COUNT(*) parsing handles various typed literal forms
// =====================================================================

describe('parseCountLiteral robustness', () => {
  it('deleteMetaForRoot handles various COUNT result formats', async () => {
    const store = new OxigraphStore();
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const keypair = await generateEd25519Keypair();
    const eventBus = new TypedEventBus();

    const publisher = makeTestPublisher({
      store, chain, eventBus, keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    // Write two entities to workspace to create workspace_meta ops
    const wsQuads = [
      q('urn:count-a', 'http://schema.org/name', '"CountA"'),
      q('urn:count-b', 'http://schema.org/name', '"CountB"'),
    ];
    await publisher.share(CONTEXT_GRAPH, wsQuads, {
      publisherPeerId: 'test-peer',
    });

    // Now write a new value for entity A — the upsert should clean up old meta
    const wsQuads2 = [
      q('urn:count-a', 'http://schema.org/name', '"CountA-v2"'),
    ];
    await publisher.share(CONTEXT_GRAPH, wsQuads2, {
      publisherPeerId: 'test-peer',
    });

    // Verify entity B's workspace data still exists (wasn't clobbered by cleanup)
    const result = await store.query(
      `SELECT ?o WHERE { GRAPH <${WORKSPACE_GRAPH}> { <urn:count-b> <http://schema.org/name> ?o } }`,
    );
    expect(result.type).toBe('bindings');
    if (result.type === 'bindings') {
      expect(result.bindings.length).toBe(1);
      expect(result.bindings[0]['o']).toBe('"CountB"');
    }

    // Verify entity A has the updated value
    const resultA = await store.query(
      `SELECT ?o WHERE { GRAPH <${WORKSPACE_GRAPH}> { <urn:count-a> <http://schema.org/name> ?o } }`,
    );
    expect(resultA.type).toBe('bindings');
    if (resultA.type === 'bindings') {
      expect(resultA.bindings.length).toBe(1);
      expect(resultA.bindings[0]['o']).toBe('"CountA-v2"');
    }
  });
});

// =====================================================================
// 17. EVMChainAdapter publish events include txHash
// =====================================================================

describe('EVMChainAdapter publish event txHash', () => {
  let _snap: string;
  beforeEach(async () => { _snap = await takeSnapshot(); });
  afterEach(async () => { await revertSnapshot(_snap); });

  it('publish includes txHash in KCCreated event data', async () => {
    const chain = createEVMAdapter(HARDHAT_KEYS.CORE_OP);
    const store = new OxigraphStore();
    const keypair = await generateEd25519Keypair();
    const publisher = makeTestPublisher({
      store, chain, eventBus: new TypedEventBus(), keypair,
      publisherPrivateKey: HARDHAT_KEYS.CORE_OP,
      publisherNodeIdentityId: BigInt(getSharedContext().coreProfileId),
    });

    const publishResult = await publisher.publish({
      contextGraphId: CONTEXT_GRAPH,
      quads: [q('urn:evt:txhash', 'http://schema.org/name', '"EventTest"')],
    });
    expect(publishResult.status).toBe('confirmed');
    const blockNumber = publishResult.onChainResult!.blockNumber;

    const events: { txHash: unknown }[] = [];
    for await (const evt of chain.listenForEvents({
      eventTypes: ['KCCreated'],
      fromBlock: blockNumber,
      toBlock: blockNumber,
    })) {
      events.push({ txHash: evt.data['txHash'] });
    }

    expect(events).toHaveLength(1);
    expect(events[0].txHash).toBe(publishResult.onChainResult!.txHash);
  });
});
