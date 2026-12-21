import { join } from 'node:path';
import { Store } from 'oxigraph';
import type { CallOffer } from '@origintrail-official/dkg-marketplace';
import { MP, NS, TYPE, iri, value } from '../rdf.js';
import type { Snapshot } from '../features.js';
import { digest } from '../search-index.js';
import { searchMapping } from '../mapping.js';
import type { CoordinatorProfile, Method } from '../coordinator-contracts.js';
import { LocalNode, buyer, home, save, type Chain } from './network.js';
import { approve, bundle, price, read, sell, sha } from './approve.js';
import { active, offerIri, unique, waitForOffers } from './market.js';
import { capabilities } from './documents.js';
import { buildIndex } from './retrieval.js';
import { catalog, coreIri, corpus, describe, publish, readProjection, snapshot } from './knowledge.js';

export const channels = [
  { num: 1, method: 'bm25' },
  { num: 2, method: 'vector' },
] as const;
export const stateFile = join(home, 'approved-search.json');

export function retrievalSource(method: Method, data: Snapshot) {
  const manifestDigest = digest({
    method,
    projection: data.projectionDigest,
    algorithm: method === 'bm25' ? 'bm25-k1-1.2-b-0.75-v1' : 'tfidf-float32-cosine-v1',
    code: sha(read('local/retrieval.ts') + read('features.ts')),
  });
  const generation = digest([manifestDigest, data.ref]);
  const index = buildIndex(data, method, manifestDigest, generation);
  const source = bundle(
    'main.ts',
    ['local/retrieval.ts', 'features.ts', 'coordinator-contracts.ts', 'contracts.ts'],
    {
      'index.json': JSON.stringify(index),
      'main.ts': `import {retrieve, type Index} from './local/retrieval.ts';
import data from './index.json' with {type:'json'};
import type {SearchRequest} from './contracts.ts';
export function run(request:SearchRequest) {return retrieve(data as unknown as Index,request);}`,
    },
  );
  return { index, source };
}

export type Provider = {
  method: Method;
  serviceId: string;
  offerIri: string;
  provider: string;
  manifestDigest: string;
  generation: string;
  sourceHash: string;
};
function description(offers: CallOffer[], providers: Provider[], data: Snapshot, publisher: string) {
  const store = new Store();
  for (const p of providers) {
    const offer = unique(offers, 'urn:local:operation:' + p.method);
    const skill = 'urn:local:skill:' + p.method;
    const { base, profile, implementation } = describe(store, offer, skill);
    iri(store, skill, TYPE, NS + (p.method === 'bm25' ? 'LexicalRetrieval' : 'VectorRetrieval'));
    iri(store, profile, TYPE, NS + 'SearchCapabilityProfile');
    // The daemon evaluates each asset independently. Retain the signed offer
    // reference's ID here and verify it against the original before each call.
    value(store, p.offerIri, MP + 'serviceId', p.serviceId);
    const manifest = base + 'manifest',
      state = base + 'state';
    iri(store, implementation, NS + 'indexManifest', manifest);
    iri(store, manifest, TYPE, NS + 'IndexManifest');
    iri(store, manifest, NS + 'corpus', corpus);
    value(store, manifest, NS + 'manifestDigest', p.manifestDigest);
    value(store, manifest, NS + 'projectionDigest', data.projectionDigest);
    iri(store, manifest, NS + 'method', NS + (p.method === 'bm25' ? 'BM25' : 'Cosine'));
    iri(store, state, TYPE, NS + 'IndexState');
    iri(store, state, NS + 'provider', p.provider);
    iri(store, state, NS + 'indexManifest', manifest);
    value(store, state, NS + 'ready', true);
    value(store, state, NS + 'generation', p.generation);
    iri(store, state, NS + 'sourceRevisionManifest', data.ref);
    iri(store, state, NS + 'snapshotPublisher', publisher);
    value(store, state, NS + 'snapshotSequence', 1);
  }
  return store;
}

export function coordinatorBundle() {
  return bundle('programs/coordinator.ts', [
    'programs/coordinator.ts',
    'programs/rrf.ts',
    'coordinator-contracts.ts',
    'contracts.ts',
  ]);
}

async function storeCoordinator() {
  const { computer, address } = await new LocalNode(buyer).agent();
  const source = coordinatorBundle();
  const graphId = searchMapping.graphId,
    programIri = 'urn:local:program:marketplace-search:' + sha(source);
  const programLayer = 'wm' as const;
  const ref = { graphId, programIri, programLayer };
  const tools = ['urn:dkg:tool:query', 'urn:dkg:tool:marketplace-call'];
  try {
    await computer.programs.getSource(ref);
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'PROGRAM_NOT_FOUND')) throw error;
    await computer.programs.upload({
      graphId,
      programIri,
      source,
      language: 'typescript-v1',
      requiredTools: tools,
    });
  }
  const stored = await computer.programs.getSource(ref);
  if (stored.source !== source || stored.authorAgentAddress.toLowerCase() !== address.toLowerCase())
    throw new Error('Coordinator source read-back mismatch');
  return { ...ref, sourceHash: sha(source), author: address, mapping: searchMapping.digest };
}

export async function installSearch(c: Chain) {
  const documents = await waitForOffers(
    c,
    capabilities.map((x) => x.name),
  );
  const semantic = catalog(documents);
  const proof = await publish(c, 'document-skills', semantic);
  const block = await c.rpc.getBlock(proof.block);
  if (!block) throw new Error('Missing source publication block');
  const createdAt = new Date(block.timestamp * 1000).toISOString();
  const data = snapshot(await readProjection(new LocalNode(buyer), semantic), documents, createdAt);
  const pins = [];
  for (const { num, method } of channels) {
    const node = new LocalNode(num);
    const local = snapshot(await readProjection(node, semantic), await active(c, node), createdAt);
    if (local.ref !== data.ref) throw new Error('Different marketplace snapshot on node ' + num);
    const { source, index } = retrievalSource(method, local);
    const listing = await approve(node, method, source);
    await sell(node, [listing]);
    const identityId = await node.coreId();
    pins.push({
      method,
      identityId,
      sourceHash: sha(source),
      generation: index.generation,
      manifestDigest: index.manifestDigest,
    });
    console.log(
      `Core ${identityId}: ${method} indexed ${local.documents.length} offers at ${local.ref.slice(-12)}`,
    );
  }
  const offers = await waitForOffers(
    c,
    pins.map((p) => p.method),
  );
  const providers: Provider[] = pins.map(({ identityId, ...p }) => {
    const offer = unique(offers, 'urn:local:operation:' + p.method);
    if (
      offer.definition.kind !== 'graph-operation' ||
      offer.definition.sourceHash !== p.sourceHash ||
      offer.seller !== BigInt(identityId)
    )
      throw new Error('Search provider or source mismatch');
    return { ...p, provider: coreIri(offer.seller), offerIri: offerIri(offer), serviceId: offer.serviceId };
  });
  const publisher = coreIri(BigInt(await new LocalNode(3).coreId()));
  const metadata = description(offers, providers, data, publisher);
  const searchProof = await publish(c, 'search-providers', metadata);
  const epoch = Number(await c.clock.getCurrentEpoch());
  const policy: Omit<CoordinatorProfile, 'digest'> = {
    iri: searchMapping.profileIri,
    discoverySelector: 'marketplace-search',
    discoveryQueryIri: 'urn:local:query:discover',
    corpus,
    projectionDigest: data.projectionDigest,
    snapshotPublisher: publisher,
    trustedProviders: providers.map((p) => p.provider),
    maxSnapshotAgeMs: (Number(await c.clock.timestampForEpoch(epoch + 1)) - block.timestamp) * 1000,
    maxResultLimit: 20,
    candidateLimit: 40,
    rrfK: 60,
    channels: providers.map((p) => ({
      method: p.method,
      manifestDigest: p.manifestDigest,
      weight: 1,
      maxChargeWei: String(price),
    })),
  };
  const profile = { ...policy, digest: digest(policy) };
  const coordinator = await storeCoordinator();
  const state = {
    profile,
    providers,
    data,
    proof,
    searchProof,
    epoch,
    hub: c.hubAddress,
    coordinator,
    discovery: sha(read('discover.rq')),
  };
  save(stateFile, state);
  return state;
}
export type Deployment = Awaited<ReturnType<typeof installSearch>>;
