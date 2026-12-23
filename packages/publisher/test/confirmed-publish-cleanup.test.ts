/**
 * A publish that is confirmed on chain stays confirmed when the store then refuses to remove the
 * shared-memory copy. The asset is minted and paid for by that time: an error would hide the result
 * from the caller, and publishing again cannot mint the same id. Real publisher and in-memory store
 * over the mock chain, so every refusal below comes after a real mint.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, createGraphKnowledgeAssetScope,
  generateEd25519Keypair, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore, StoreSchedulerBusyError, type Quad } from '@origintrail-official/dkg-storage';
import { DKGPublisher } from '../src/index.js';
import type { PrecomputedPublishAttestation } from '../src/publisher.js';
import { buildSeal, mockSealCtx } from './_helpers/seal.js';

const AUTHOR = new ethers.Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const CG = '42';
const SWM = `did:dkg:context-graph:${CG}/_shared_memory`;
const ASSET: Quad = { subject: 'urn:asset', predicate: 'http://schema.org/name', object: '"published"', graph: '' };
const DRAFT: Quad = { subject: 'urn:draft', predicate: 'http://schema.org/name', object: '"unpublished"', graph: '' };

const BUSY = new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'test.cleanup');
const OFFLINE = new Error('store offline');

/** The store call of the cleanup to refuse: its method, a part of its first argument, and the error. */
interface Refusal { step: 'query' | 'dropGraph' | 'update' | 'deleteByPattern'; matching: string; error: Error }

const cleanupWarning = (ual: string, { error }: Refusal) => `Failed to clear SWM after confirmed publish of <${ual}>: `
  + `${error.message}. What is left stays in shared memory until it expires (never, if sharedMemoryTtlMs is 0) `
  + 'or a later sync or publish of the asset removes it.';

async function fixture(refusal: Refusal) {
  const store = new OxigraphStore();
  const chain = new MockChainAdapter('mock:31337', AUTHOR.address);
  chain.minimumRequiredSignatures = 0;
  const publisher = new DKGPublisher({ store, chain, eventBus: new TypedEventBus(),
    keypair: await generateEd25519Keypair(), publisherPrivateKey: AUTHOR.privateKey, publisherNodeIdentityId: 1n });

  // The store works until the mint, and refuses only the chosen call after it.
  let minted = false;
  const create = chain.createKnowledgeAssets.bind(chain);
  const mint = vi.spyOn(chain, 'createKnowledgeAssets').mockImplementation(async params => {
    const result = await create(params);
    minted = true;
    return result;
  });
  const run = (store[refusal.step] as (...args: unknown[]) => Promise<unknown>).bind(store);
  const refused = vi.fn();
  vi.spyOn(store, refusal.step as 'query').mockImplementation(async (...args: unknown[]) => {
    if (minted && JSON.stringify(args[0]).includes(refusal.matching)) { refused(); throw refusal.error; }
    return run(...args) as never;
  });

  const seal = await buildSeal({
    quads: [ASSET], author: AUTHOR, contextGraphId: CG, ctx: mockSealCtx(),
  }) as PrecomputedPublishAttestation;
  const publish = (selection: 'all' | { rootEntities: string[] }, options: object) =>
    publisher.publishFromSharedMemory(CG, selection, {
      onChainContextGraphId: CG, publisherPeerId: 'peer-publisher', precomputedAttestation: seal, ...options,
      v10ACKProvider: async () => [{ peerId: 'peer-core', signatureR: new Uint8Array(32), signatureVS: new Uint8Array(32), nodeIdentityId: 1n }],
    });
  const warn = vi.spyOn((publisher as unknown as { log: { warn: (ctx: unknown, message: string) => void } }).log, 'warn');
  const cleanupWarnings = () => warn.mock.calls.map(([, message]) => message).filter(message => message.includes('clear SWM'));
  return { store, mint, refused, publish, cleanupWarnings, kaId: seal.reservedKaId };
}

describe('a confirmed publish whose shared-memory cleanup the store refuses', () => {
  it.each<[string, Refusal]>([
    ['a busy store refuses its first read', { step: 'query', matching: '#dkg-swm-head', error: BUSY }],
    ['a busy store refuses the delete', { step: 'dropGraph', matching: SWM, error: BUSY }],
    ['the delete fails', { step: 'dropGraph', matching: SWM, error: OFFLINE }],
  ])('returns the minted asset and leaves its shared copy when %s', async (_, refusal) => {
    const f = await fixture(refusal);
    const kaNumber = f.kaId & ((1n << 96n) - 1n);
    const { ual } = createGraphKnowledgeAssetScope(`did:dkg:31337/${AUTHOR.address}/${kaNumber}`, 1);
    const graph = (layer: MemoryLayer) => knowledgeAssetLayerGraphUri(CG, layer, createGraphKnowledgeAssetScope(ual, 1));
    await f.store.insert([{ ...ASSET, graph: graph(MemoryLayer.SharedWorkingMemory) }]);

    const result = await f.publish('all', {
      sharedMemoryScope: { kind: 'named-lifecycle', identity: { agentAddress: AUTHOR.address, kaNumber } },
      contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: ual, assertionVersion: 1,
      publicTripleCount: 1, privateTripleCount: 0,
    });

    expect(result).toMatchObject({ status: 'confirmed', ual, onChainResult: { batchId: f.kaId } });
    expect(f.mint).toHaveBeenCalledOnce();
    expect(f.refused).toHaveBeenCalledOnce();
    expect(await f.store.countQuads(graph(MemoryLayer.VerifiableMemory))).toBe(1);
    expect(await f.store.countQuads(graph(MemoryLayer.SharedWorkingMemory))).toBe(1);
    expect(f.cleanupWarnings()).toEqual([cleanupWarning(ual, refusal)]);
  });

  it.each<[string, Refusal, boolean, string[]]>([
    ['a busy store refuses to remove its triples', { step: 'update', matching: ASSET.subject, error: BUSY },
      false, [ASSET.subject, DRAFT.subject]],
    ['removing its triples fails', { step: 'update', matching: ASSET.subject, error: OFFLINE },
      false, [ASSET.subject, DRAFT.subject]],
    ['a busy store refuses to clear the rest', { step: 'deleteByPattern', matching: SWM, error: BUSY },
      true, [DRAFT.subject]],
    ['clearing the rest fails', { step: 'deleteByPattern', matching: SWM, error: OFFLINE },
      true, [DRAFT.subject]],
  ])('returns the minted asset of a root-based publish when %s', async (_, refusal, clearSharedMemoryAfter, left) => {
    const f = await fixture(refusal);
    await f.store.insert([ASSET, DRAFT].map(quad => ({ ...quad, graph: SWM })));

    const result = await f.publish({ rootEntities: [ASSET.subject] }, { clearSharedMemoryAfter });

    expect(result).toMatchObject({ status: 'confirmed', onChainResult: { batchId: f.kaId } });
    expect(result.ual.split('/').at(-1)).toBe(String(f.kaId));
    expect(f.mint).toHaveBeenCalledOnce();
    expect(f.refused).toHaveBeenCalledOnce();
    const remaining = await f.store.query(`SELECT DISTINCT ?s WHERE { GRAPH <${SWM}> { ?s ?p ?o } } ORDER BY ?s`);
    expect(remaining.type === 'bindings' && remaining.bindings.map(row => row['s'])).toEqual(left);
    expect(f.cleanupWarnings()).toEqual([cleanupWarning(result.ual, refusal)]);
  });
});
