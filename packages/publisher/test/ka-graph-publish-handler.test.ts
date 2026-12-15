import { memoryPublishJournal } from './helpers/publish-journal-fixture.js';
import { describe, expect, it } from 'vitest';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION,
  MemoryLayer,
  TypedEventBus,
  createGraphKnowledgeAssetScope,
  decodePublishAck,
  encodePublishRequest,
  knowledgeAssetLayerGraphUri,
  type PublishRequestMsg,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { PublishHandler } from '../src/publish-handler.js';
import { computeFlatKCRootV10 } from '../src/merkle.js';
import { journalEntry, publishPeer } from './helpers/chain-event-lane-fixture.js';

const CONTEXT_GRAPH = '42';
const CHAIN_ID = 'otp:20430';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const KA_NUMBER = 7n;
const KA_ID = (BigInt(AUTHOR) << 96n) | KA_NUMBER;
const UAL = `did:dkg:${CHAIN_ID}/${AUTHOR}/${KA_NUMBER}`;
const SCOPE = createGraphKnowledgeAssetScope(UAL, 1);
const VM_GRAPH = knowledgeAssetLayerGraphUri(
  CONTEXT_GRAPH,
  MemoryLayer.VerifiableMemory,
  SCOPE,
);
const SWM_GRAPH = knowledgeAssetLayerGraphUri(
  CONTEXT_GRAPH,
  MemoryLayer.SharedWorkingMemory,
  SCOPE,
);
const PEER = publishPeer('12D3KooWPublisher');

function request(graph = VM_GRAPH, overrides: Omit<Partial<PublishRequestMsg>, 'accessPolicy'> & { accessPolicy?: string } = {}): Uint8Array {
  const { accessPolicy = 'allowList', ...fields } = overrides;
  return encodePublishRequest({
    ual: UAL,
    nquads: new TextEncoder().encode(
      `<urn:asset:subject> <urn:asset:predicate> "value" <${graph}> .`,
    ),
    contextGraphId: CONTEXT_GRAPH,
    kas: [],
    publisherIdentity: new Uint8Array(32),
    publisherAddress: AUTHOR,
    startKAId: KA_ID,
    endKAId: KA_ID,
    chainId: CHAIN_ID,
    publisherSignatureR: new Uint8Array(0),
    publisherSignatureVs: new Uint8Array(0),
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION,
    assertionVersion: '1',
    publicTripleCount: 1,
    privateTripleCount: 0,
    // Negative protocol fixtures intentionally encode invalid policy strings.
    accessPolicy: accessPolicy as PublishRequestMsg['accessPolicy'],
    allowedPeers: ['12D3KooWReader'],
    ...fields,
  });
}

describe('PublishHandler graph-scoped protocol', () => {
  it.each([
    [{ publicTripleCount: 0, privateTripleCount: 0, accessPolicy: '' }, 'invalid content envelope'],
    [{ accessPolicy: '', allowedPeers: ['reader', 'reader'] }, 'invalid accessPolicy'],
    [{ allowedPeers: ['reader', ' reader '] }, 'invalid access-policy peer envelope'],
    [{ accessPolicy: 'public', allowedPeers: ['reader'] }, 'invalid access-policy peer envelope'],
  ])('retains rejection precedence and avoids writes for %j', async (overrides, reason) => {
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());
    const ack = decodePublishAck(await handler.handler(request(VM_GRAPH, overrides), PEER));
    expect(ack.accepted).toBe(false);
    expect(ack.rejectionReason).toContain(reason);
    expect(await store.countQuads(VM_GRAPH)).toBe(0);
  });

  it('stores one exact tentative VM graph, confirms it, and drops exact SWM', async () => {
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());

    const ack = decodePublishAck(await handler.handler(request(), PEER));

    expect(ack.accepted).toBe(true);
    expect(await store.countQuads(VM_GRAPH)).toBe(1);
    expect(await store.countQuads(`did:dkg:context-graph:${CONTEXT_GRAPH}`)).toBe(0);
    const metaGraph = `did:dkg:context-graph:${CONTEXT_GRAPH}/_meta`;
    const metadata = await store.query(
      `CONSTRUCT { <${UAL}> ?p ?o } WHERE { GRAPH <${metaGraph}> { <${UAL}> ?p ?o } }`,
    );
    expect(metadata.type).toBe('quads');
    if (metadata.type !== 'quads') throw new Error('expected graph-scoped metadata');
    expect(metadata.quads.some((quad) => quad.predicate.endsWith('rootEntity'))).toBe(false);
    expect(metadata.quads.some((quad) => quad.predicate.endsWith('tokenId'))).toBe(false);
    expect(metadata.quads).toEqual(expect.arrayContaining([
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/accessPolicy',
        object: '"allowList"',
      }),
      expect.objectContaining({
        predicate: 'http://dkg.io/ontology/allowedPeer',
        object: '"12D3KooWReader"',
      }),
    ]));

    await store.insert([{
      subject: 'urn:asset:subject',
      predicate: 'urn:asset:predicate',
      object: '"value"',
      graph: SWM_GRAPH,
    }]);
    const confirmed = await handler.confirmPublish(UAL, {
      publisherAddress: AUTHOR,
      merkleRoot: new Uint8Array(ack.merkleRoot),
      startKAId: KA_ID,
      endKAId: KA_ID,
    });

    expect(confirmed).toBe(true);
    expect(await store.countQuads(SWM_GRAPH)).toBe(0);
    const status = await store.query(
      `SELECT ?status WHERE { GRAPH <${metaGraph}> { <${UAL}> <http://dkg.io/ontology/status> ?status } }`,
    );
    expect(status.type).toBe('bindings');
    expect(status.type === 'bindings' ? status.bindings[0]?.status : undefined).toBe('"confirmed"');

    const replayAck = decodePublishAck(await handler.handler(request(), PEER));
    expect(replayAck.accepted).toBe(false);
    expect(replayAck.rejectionReason).toContain('already confirmed');
    expect(await store.countQuads(VM_GRAPH)).toBe(1);
    const statusAfterReplay = await store.query(
      `SELECT ?status WHERE { GRAPH <${metaGraph}> { <${UAL}> <http://dkg.io/ontology/status> ?status } }`,
    );
    expect(statusAfterReplay.type).toBe('bindings');
    expect(statusAfterReplay.type === 'bindings'
      ? statusAfterReplay.bindings[0]?.status
      : undefined).toBe('"confirmed"');
  });

  it.each([
    { assertionVersion: '2', subGraphName: undefined },
    { assertionVersion: '1', subGraphName: 'other' },
  ])('rejects a pending replay in another assertion scope: %j', async overrides => {
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());
    const otherGraph = knowledgeAssetLayerGraphUri(CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(UAL, overrides.assertionVersion), overrides.subGraphName);
    try {
      expect(decodePublishAck(await handler.handler(request(), PEER)).accepted).toBe(true);
      expect(decodePublishAck(await handler.handler(request(), PEER)).accepted).toBe(true);
      const original = await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${VM_GRAPH}> { ?s ?p ?o } }`);
      const ack = decodePublishAck(await handler.handler(request(otherGraph, overrides), PEER));
      expect(ack.accepted).toBe(false);
      expect(ack.rejectionReason).toContain(overrides.assertionVersion === '2'
        ? 'non-canonical initial KA scope' : 'conflicting tentative publish');
      // Assertion versions share one materialized VM graph; subgraphs do not.
      expect(await store.countQuads(otherGraph)).toBe(otherGraph === VM_GRAPH ? 1 : 0);
      expect(await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${VM_GRAPH}> { ?s ?p ?o } }`)).toEqual(original);
      expect(await store.countQuads(VM_GRAPH)).toBe(1);
    } finally { await handler.pausePendingExpiry(); await store.close(); }
  });

  it('rejects a canonical initial request when another assertion version is pending in the journal', async () => {
    const store = new OxigraphStore();
    const previousGraph = knowledgeAssetLayerGraphUri(CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
      createGraphKnowledgeAssetScope(UAL, 2));
    const quads = [{ subject: 'urn:asset:subject', predicate: 'urn:asset:predicate', object: '"value"', graph: previousGraph }];
    const entry = journalEntry({ ual: UAL, contextGraphId: CONTEXT_GRAPH,
      expectedPublisherAddress: AUTHOR, expectedMerkleRoot: '0x' + Buffer.from(computeFlatKCRootV10(quads, [])).toString('hex'),
      expectedStartKAId: KA_ID.toString(), expectedEndKAId: KA_ID.toString(), expectedChainId: CHAIN_ID,
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, assertionVersion: '2' });
    const handler = new PublishHandler(store, new TypedEventBus(), {
      journal: memoryPublishJournal({ load: async () => [entry], save: async () => {} }) });
    try {
      await store.insert(quads);
      expect(await handler.restorePendingPublishes()).toBe(1);
      const ack = decodePublishAck(await handler.handler(request(), PEER));
      expect(ack.accepted).toBe(false);
      expect(ack.rejectionReason).toContain('conflicting tentative publish');
      expect(previousGraph).toBe(VM_GRAPH);
      expect(await store.countQuads(previousGraph)).toBe(1);
      expect(await store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${previousGraph}> { ?s ?p ?o } }`))
        .toMatchObject({ type: 'quads', quads: quads.map(quad => ({ ...quad, graph: '' })) });
    } finally { await handler.pausePendingExpiry(); await store.close(); }
  });

  it('rejects graph-scoped protocol data aimed at a forged graph', async () => {
    const store = new OxigraphStore();
    const handler = new PublishHandler(store, new TypedEventBus());

    const ack = decodePublishAck(await handler.handler(request('urn:forged:graph'), PEER));

    expect(ack.accepted).toBe(false);
    expect(ack.rejectionReason).toContain('UAL-derived VM graph');
    expect(await store.countQuads(VM_GRAPH)).toBe(0);
  });
});
