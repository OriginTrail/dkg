/**
 * A Knowledge Asset with content scope version 2 has a verifiable-memory graph of its own. Queries,
 * proofs and private access read it there, so a confirmed publish stores its statements once: nothing
 * goes into `<graph>/context/<on-chain id>`, the shared graph that assets of the older layout are
 * proven from (rs-scoped-promotion.test.ts). Releases up to 10.2.5 did put a copy there, so a node can
 * hold both kinds side by side; an update then removes the copy of the version it replaces. Real publisher, store and query engine over the mock chain.
 */
import { describe, expect, it, vi } from 'vitest';
import { ethers } from 'ethers';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, TypedEventBus, contextGraphDataUri, contextGraphMetaUri,
  createGraphKnowledgeAssetScope, decodeAccessResponse, encodeAccessRequest,
  generateEd25519Keypair, knowledgeAssetLayerGraphUri,
} from '@origintrail-official/dkg-core';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { ChangelogStore, OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { AccessHandler, DKGPublisher, listOldVersionCopies, removeOldVersionCopy } from '../src/index.js';
import { removeCopyOfReplacedVersion } from '../src/replaced-version-copy.js';
import { computeFlatKCRootV10, computePrivateRootV10 } from '../src/merkle.js';
import { buildScopedMinimalMeta } from '../src/metadata.js';
import type { PrecomputedPublishAttestation } from '../src/publisher.js';
import { buildSeal, buildUpdateSeal, mockSealCtx } from './_helpers/seal.js';

const AUTHOR = new ethers.Wallet('0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d');
const CG = 'one-copy';
const ONTOLOGY = 'did:dkg:context-graph:ontology';
const NAME = 'http://schema.org/name';
const NOTE = 'http://schema.org/description';
const ACK = { peerId: 'peer-core', signatureR: new Uint8Array(32), signatureVS: new Uint8Array(32), nodeIdentityId: 1n };

class UpdatableChain extends MockChainAdapter {
  version = 1n;
  publisherUnreadable = false;

  async getUpdateAckDigestFields() {
    return { contextGraphId: 1n, preUpdateMerkleRootCount: this.version, newTokenAmount: 1000n, mintAmount: 0n, burnTokenIds: [] };
  }

  /** As on a real chain: the receipt names no publisher, it is read back in a second request. */
  override async updateKnowledgeCollectionV10(params: Parameters<MockChainAdapter['updateKnowledgeCollectionV10']>[0]) {
    const result = await super.updateKnowledgeCollectionV10(params);
    this.version += 1n;
    if (!this.publisherUnreadable) return result;
    this.getLatestMerkleRootPublisher = async () => { throw new Error('endpoint is down'); };
    return { ...result, publisherAddress: undefined };
  }
}

interface Asset { kaId: bigint; ual: string; merkleRoot: Uint8Array }

const statement = (subject: string, predicate: string, value: string): Quad =>
  ({ subject, predicate, object: `"${value}"`, graph: '' });

async function fixture() {
  const store = new OxigraphStore();
  const chain = new UpdatableChain('mock:31337', AUTHOR.address);
  chain.minimumRequiredSignatures = 0;
  const { contextGraphId } = await chain.createOnChainContextGraph({ accessPolicy: 0, publishPolicy: 1 });
  const onChainId = String(contextGraphId);
  // What creating and registering the graph leaves on a real node.
  await store.insert([
    { subject: contextGraphDataUri(CG), predicate: 'https://dkg.network/ontology#ContextGraphOnChainId',
      object: `"${onChainId}"`, graph: ONTOLOGY },
    { subject: contextGraphDataUri(CG), predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type',
      object: 'https://dkg.network/ontology#ContextGraph', graph: contextGraphMetaUri(CG) },
  ]);
  const eventBus = new TypedEventBus();
  const publisher = new DKGPublisher({ store, chain, eventBus,
    keypair: await generateEd25519Keypair(), publisherPrivateKey: AUTHOR.privateKey, publisherNodeIdentityId: 1n });
  const scopedData = contextGraphDataUri(CG, onChainId);
  const scopedMeta = contextGraphMetaUri(CG, onChainId);

  const envelope = (ual: string, assertionVersion: number, quads: Quad[], privateQuads: Quad[] = []) => ({
    contextGraphId: CG, publishContextGraphId: onChainId, quads, privateQuads, publisherPeerId: 'peer-publisher',
    contentScopeVersion: GRAPH_KA_CONTENT_SCOPE_VERSION, kaUal: ual, assertionVersion,
    publicTripleCount: quads.length, privateTripleCount: privateQuads.length,
    ...(privateQuads.length > 0 ? { privateMerkleRoot: computePrivateRootV10(privateQuads) } : {}),
  });
  const publish = async (quads: Quad[], privateQuads: Quad[] = [], options: object = {}): Promise<Asset> => {
    const seal = await buildSeal({ quads, privateQuads, author: AUTHOR, contextGraphId: onChainId, ctx: mockSealCtx() }) as PrecomputedPublishAttestation;
    const kaNumber = seal.reservedKaId! & ((1n << 96n) - 1n);
    const { ual } = createGraphKnowledgeAssetScope(`did:dkg:31337/${AUTHOR.address}/${kaNumber}`, 1);
    const result = await publisher.publish({ ...envelope(ual, 1, quads, privateQuads), ...options,
      precomputedAttestation: seal, v10ACKProvider: async () => [ACK] });
    expect(result).toMatchObject({ status: 'confirmed', ual });
    return result;
  };
  const update = async (asset: Asset, quads: Quad[], status = 'confirmed') => {
    const seal = await buildUpdateSeal({ kaId: asset.kaId, quads, author: AUTHOR, ctx: mockSealCtx() });
    const result = await publisher.update(asset.kaId, { ...envelope(asset.ual, Number(chain.version) + 1, quads),
      precomputedUpdateAttestation: seal, v10UpdateACKProvider: async () => [ACK] });
    expect(result.status).toBe(status);
    return result;
  };
  /** What a release up to 10.2.5 left beside the asset's own graph. */
  const addOldCopy = (asset: Asset, quads: Quad[], manifest: Parameters<typeof buildScopedMinimalMeta>[3] = []) => store.insert([
    ...quads.map(quad => ({ ...quad, graph: scopedData })),
    ...buildScopedMinimalMeta(asset.ual, asset.kaId, asset.merkleRoot, manifest, scopedMeta),
  ]);
  const graphsHolding = async (subject: string) => {
    const result = await store.query(`SELECT DISTINCT ?g WHERE { GRAPH ?g { <${subject}> ?p ?o } }`);
    return result.type === 'bindings' ? result.bindings.map(row => row['g']).sort() : [];
  };
  const engine = new DKGQueryEngine(store);
  const names = async (subject: string, view?: 'verifiable-memory') => (await engine.query(
    `SELECT ?name WHERE { <${subject}> <${NAME}> ?name }`, { contextGraphId: CG, view })).bindings.map(row => row['name']).sort();
  /** The root a proof gets from what it reads: the confirmed row in `<graph>/_meta` and the graph that row names. */
  const provenRoot = async (asset: Asset) => {
    const result = await store.query(`PREFIX dkg: <http://dkg.io/ontology/> SELECT ?s ?p ?o WHERE {
      GRAPH <${contextGraphMetaUri(CG)}> { <${asset.ual}> dkg:status "confirmed" ; dkg:assertionGraph ?g }
      GRAPH ?g { ?s ?p ?o } }`);
    const rows = result.type === 'bindings' ? result.bindings : [];
    return computeFlatKCRootV10(rows.map(row => ({ subject: row['s'], predicate: row['p'], object: row['o'], graph: '' })), []);
  };
  const ownGraph = (ual: string) => knowledgeAssetLayerGraphUri(CG, MemoryLayer.VerifiableMemory, createGraphKnowledgeAssetScope(ual, 1));
  const listOld = (limit = 10) => listOldVersionCopies(store, { metaGraph: contextGraphMetaUri(CG), scopedMeta, limit });
  return { listOld, store, chain, eventBus, publish, update, addOldCopy, graphsHolding, names, provenRoot, ownGraph, scopedData, scopedMeta };
}

describe('a confirmed publish of a Knowledge Asset with content scope version 2', () => {
  it('stores its statements once and stays readable in queries and proofs, also after an update', async () => {
    const f = await fixture();
    const asset = await f.publish([statement('urn:asset:one', NAME, 'Old name'), statement('urn:asset:one', NOTE, 'First')]);

    expect(await f.graphsHolding('urn:asset:one')).toEqual([f.ownGraph(asset.ual)]);
    expect(await f.graphsHolding(asset.ual)).toEqual([contextGraphMetaUri(CG)]);
    expect(await f.names('urn:asset:one', 'verifiable-memory')).toEqual(['"Old name"']);
    expect(await f.names('urn:asset:one')).toEqual(['"Old name"']);
    expect(await f.provenRoot(asset)).toEqual(asset.merkleRoot);

    const query = vi.spyOn(f.store, 'query');
    const updated = await f.update(asset, [statement('urn:asset:one', NAME, 'New name')]);
    expect(query.mock.calls.filter(([sparql]) => sparql.includes('/context/')), 'one lookup for an old copy').toHaveLength(1);
    query.mockRestore();

    expect(await f.graphsHolding('urn:asset:one')).toEqual([f.ownGraph(asset.ual)]);
    expect(await f.names('urn:asset:one', 'verifiable-memory')).toEqual(['"New name"']);
    expect(await f.provenRoot(asset)).toEqual(updated.merkleRoot);
  });

  it('serves its private statements to an allowed peer', async () => {
    const f = await fixture();
    const secret = statement('urn:asset:private', NOTE, 'For peer-reader only');
    const asset = await f.publish([statement('urn:asset:private', NAME, 'Public name')], [secret],
      { accessPolicy: 'public' });

    const answer = decodeAccessResponse(await new AccessHandler(f.store, f.eventBus)
      .handler(encodeAccessRequest({ kaUal: asset.ual, requesterPeerId: 'peer-reader', paymentProof: new Uint8Array(),
        requesterSignature: new Uint8Array() }), 'peer-reader' as never));

    expect(answer).toMatchObject({ rejectionReason: '', granted: true });
    expect(new TextDecoder().decode(answer.nquads)).toContain('For peer-reader only');
  });

  it('stays readable and provable on a node that still holds a copy from an earlier release', async () => {
    const f = await fixture();
    const quads = [statement('urn:asset:old', NAME, 'Copied')];
    const asset = await f.publish(quads);
    await f.addOldCopy(asset, quads);
    const newer = await f.publish([statement('urn:asset:newer', NAME, 'Not copied')]);

    for (const [held, subject, name] of [[asset, 'urn:asset:old', '"Copied"'], [newer, 'urn:asset:newer', '"Not copied"']] as const) {
      expect(await f.names(subject, 'verifiable-memory')).toEqual([name]);
      expect(await f.names(subject)).toEqual([name]);
      expect(await f.provenRoot(held)).toEqual(held.merkleRoot);
    }
    expect(await f.graphsHolding('urn:asset:newer')).toEqual([f.ownGraph(newer.ual)]);

    const updated = await f.update(asset, [statement('urn:asset:old', NAME, 'Updated')]);

    expect(await f.names('urn:asset:old', 'verifiable-memory')).toEqual(['"Updated"']);
    expect(await f.names('urn:asset:old')).toEqual(['"Updated"']);
    expect(await f.graphsHolding('urn:asset:old')).toEqual([f.ownGraph(asset.ual)]);
    expect(await f.graphsHolding(asset.ual)).toEqual([contextGraphMetaUri(CG)]);
    expect(await f.provenRoot(asset)).toEqual(updated.merkleRoot);
  });

  it('keeps the statements that an older asset with the same subject is proven from', async () => {
    const f = await fixture();
    const shared = [statement('urn:asset:shared', NAME, 'Shared'), statement('urn:asset:shared/.well-known/genid/part', NOTE, 'Part')];
    const quads = [...shared, statement('urn:asset:shared-not', NAME, 'Own')];
    const asset = await f.publish(quads);
    await f.addOldCopy(asset, quads);
    const older = { ual: 'did:dkg:31337/0x1111111111111111111111111111111111111111/5', kaId: 5n, merkleRoot: computeFlatKCRootV10(shared, []) };
    await f.addOldCopy(older, shared, [{ rootEntity: 'urn:asset:shared', tokenId: 1n }]);

    await f.update(asset, [statement('urn:asset:shared-not', NAME, 'Own, updated')]);

    expect(await f.names('urn:asset:shared-not', 'verifiable-memory')).toEqual(['"Own, updated"']);
    const left = await f.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${f.scopedData}> { ?s ?p ?o } }`);
    expect(computeFlatKCRootV10(left.type === 'quads' ? left.quads : [], [])).toEqual(older.merkleRoot);
    expect(await f.graphsHolding(older.ual)).toEqual([f.scopedMeta]);
    // The asset's rows stay with the statements that stayed.
    expect(await f.graphsHolding(asset.ual)).toEqual([contextGraphMetaUri(CG), f.scopedMeta]);
  });

  it('removes the copy when the publisher of the update cannot be read back from the chain', async () => {
    const f = await fixture();
    const quads = [statement('urn:asset:old', NAME, 'Copied')];
    const asset = await f.publish(quads);
    await f.addOldCopy(asset, quads);
    f.chain.publisherUnreadable = true;

    await f.update(asset, [statement('urn:asset:old', NAME, 'Updated')], 'tentative');

    expect(await f.graphsHolding('urn:asset:old')).toEqual([f.ownGraph(asset.ual)]);
    expect(await f.graphsHolding(asset.ual)).toEqual([contextGraphMetaUri(CG)]);
  });

  it('confirms the update when removing the old copy fails, and removes the copy with the next one', async () => {
    const f = await fixture();
    const quads = [statement('urn:asset:old', NAME, 'Copied')];
    const asset = await f.publish(quads);
    await f.addOldCopy(asset, quads);
    const remove = f.store.delete.bind(f.store);
    const failing = vi.fn(async () => { throw new Error('store is busy'); });
    f.store.delete = async rows => (rows.some(row => row.graph === f.scopedData) ? failing() : remove(rows));
    // Another asset's copy in the same place.
    await f.store.insert([{ ...statement('urn:asset:other', NAME, 'Other'), graph: f.scopedData }]);

    const updated = await f.update(asset, [statement('urn:asset:old', NAME, 'Updated')]);

    expect(failing).toHaveBeenCalledOnce();
    expect(await f.names('urn:asset:old')).toEqual(['"Updated"']);
    expect(await f.provenRoot(asset)).toEqual(updated.merkleRoot);

    f.store.delete = remove;
    await f.update(asset, [statement('urn:asset:old', NAME, 'Updated again')]);

    expect(await f.names('urn:asset:old', 'verifiable-memory')).toEqual(['"Updated again"']);
    expect(await f.graphsHolding('urn:asset:old')).toEqual([f.ownGraph(asset.ual)]);
    expect(await f.graphsHolding(asset.ual)).toEqual([contextGraphMetaUri(CG)]);
    expect(await f.graphsHolding('urn:asset:other')).toEqual([f.scopedData]);
  });

  it('leaves an earlier version alone when its copy cannot be told apart', async () => {
    const f = await fixture();
    const quads = [statement('urn:asset:old', NAME, 'Copied')];
    const asset = await f.publish(quads);
    await f.update(asset, [statement('urn:asset:old', NAME, 'Updated')]);
    await f.addOldCopy(asset, quads);
    // Another asset's copy says something about the same subject.
    await f.store.insert([{ ...statement('urn:asset:old', NOTE, 'From another asset'), graph: f.scopedData }]);

    await f.update(asset, [statement('urn:asset:old', NAME, 'Updated again')]);

    expect(await f.names('urn:asset:old', 'verifiable-memory')).toEqual(['"Copied"', '"Updated again"']);
    expect(await f.graphsHolding(asset.ual)).toEqual([contextGraphMetaUri(CG), f.scopedMeta]);
  });
});

describe('a copy of a version that was replaced before the node stopped making copies', () => {
  it('is found and removed without another update, and nothing else is', async () => {
    const f = await fixture();
    const quads = [statement('urn:asset:old', NAME, 'Copied'),
      { ...statement('urn:asset:old', NOTE, ''), object: '"A \\"quoted\\" \\\\ text\\nin two lines"@en' }];
    const asset = await f.publish(quads);
    const updated = await f.update(asset, [statement('urn:asset:old', NAME, 'Updated')]);
    await f.addOldCopy(asset, quads);
    const same = [statement('urn:asset:never-updated', NAME, 'Same')];
    await f.addOldCopy({ ...await f.publish(same) }, same);
    const older = [statement('urn:asset:older', NAME, 'Older layout')];
    await f.addOldCopy({ ual: 'did:dkg:31337/0x1111111111111111111111111111111111111111/5', kaId: 5n, merkleRoot: computeFlatKCRootV10(older, []) },
      older, [{ rootEntity: 'urn:asset:older', tokenId: 1n }]);
    expect(await f.names('urn:asset:old', 'verifiable-memory')).toEqual(['"Copied"', '"Updated"']);

    const copies = await f.listOld();
    expect(copies.map(copy => copy.ual)).toEqual([asset.ual]);
    expect(await removeOldVersionCopy(f.store, copies[0]!)).toEqual({ outcome: 'removed', statementsRead: 3 });

    expect(await f.names('urn:asset:old', 'verifiable-memory')).toEqual(['"Updated"']);
    expect(await f.provenRoot(asset)).toEqual(updated.merkleRoot);
    expect(await f.graphsHolding('urn:asset:old')).toEqual([f.ownGraph(asset.ual)]);
    expect(await f.graphsHolding(asset.ual)).toEqual([contextGraphMetaUri(CG)]);
    for (const subject of ['urn:asset:never-updated', 'urn:asset:older']) expect(await f.graphsHolding(subject)).toContain(f.scopedData);
    expect(await f.listOld()).toEqual([]);
    expect(await removeOldVersionCopy(f.store, copies[0]!)).toEqual({ outcome: 'none', statementsRead: 0 });
  });

  it('goes in one write with its rows, so a failed write leaves it whole for the next try', async () => {
    const f = await fixture();
    const quads = [statement('urn:asset:old', NAME, 'Copied')];
    const asset = await f.publish(quads);
    await f.update(asset, [statement('urn:asset:old', NAME, 'Updated')]);
    await f.addOldCopy(asset, quads);
    const [copy] = await f.listOld();
    const remove = vi.spyOn(f.store, 'delete').mockRejectedValueOnce(new Error('stopped'));

    await expect(removeOldVersionCopy(f.store, copy!)).rejects.toThrow('stopped');
    expect(await f.graphsHolding('urn:asset:old')).toEqual([f.ownGraph(asset.ual), f.scopedData]);
    expect(await f.listOld()).toEqual([copy]);

    expect(await removeOldVersionCopy(f.store, copy!)).toMatchObject({ outcome: 'removed' });
    expect(remove).toHaveBeenCalledTimes(2);
    expect(new Set(remove.mock.lastCall![0].map(quad => quad.graph))).toEqual(new Set([f.scopedData, f.scopedMeta]));
    expect(await f.graphsHolding(asset.ual)).toEqual([contextGraphMetaUri(CG)]);
  });

  it('stays where an older asset needs it, or where it cannot be confirmed', async () => {
    const f = await fixture();
    const shared = [statement('urn:asset:shared', NAME, 'Shared')];
    const first = [...shared, statement('urn:asset:one', NAME, 'Copied')];
    const one = await f.publish(first);
    await f.update(one, [statement('urn:asset:one', NAME, 'Updated'), statement('urn:asset:shared', NAME, 'Changed')]);
    await f.addOldCopy(one, first);
    const older = { ual: 'did:dkg:31337/0x1111111111111111111111111111111111111111/5', kaId: 5n, merkleRoot: computeFlatKCRootV10(shared, []) };
    await f.addOldCopy(older, shared, [{ rootEntity: 'urn:asset:shared', tokenId: 1n }]);

    expect(await removeOldVersionCopy(f.store, (await f.listOld())[0]!)).toMatchObject({ outcome: 'kept' });
    expect(await f.graphsHolding('urn:asset:one')).toEqual([f.ownGraph(one.ual)]);
    expect(await f.graphsHolding('urn:asset:shared')).toEqual([f.ownGraph(one.ual), f.scopedData]);
    expect(await f.graphsHolding(older.ual)).toEqual([f.scopedMeta]);

    // What is left of the copy does not give its Merkle root any more, so nothing else is taken.
    const remove = vi.spyOn(f.store, 'delete');
    expect(await removeOldVersionCopy(f.store, (await f.listOld())[0]!)).toMatchObject({ outcome: 'kept' });
    expect(remove).not.toHaveBeenCalled();
  });

  it('stays while the asset\'s own statements are incomplete, because it can be the only whole place', async () => {
    const f = await fixture();
    const quads = [statement('urn:asset:back', NAME, 'First'), statement('urn:asset:back', NOTE, 'Note')];
    const asset = await f.publish(quads);
    await f.update(asset, [statement('urn:asset:back', NAME, 'Second')]);
    // Version 3 has the content of version 1 again.
    const updated = await f.update(asset, quads);
    await f.addOldCopy(asset, quads);
    const missing = { ...quads[1]!, graph: f.ownGraph(asset.ual) };
    await f.store.delete([missing]);
    const remove = vi.spyOn(f.store, 'delete');

    expect(await removeOldVersionCopy(f.store, (await f.listOld())[0]!)).toEqual({ outcome: 'incomplete', statementsRead: 1 });
    // An update asks the same: the write after it can still fail.
    await removeCopyOfReplacedVersion(f.store, {
      ual: asset.ual, assertionVersion: 4, assertionGraph: f.ownGraph(asset.ual), metaGraph: contextGraphMetaUri(CG),
    });
    expect(remove).not.toHaveBeenCalled();
    expect(await f.store.countQuads(f.scopedData)).toBe(2);

    await f.store.insert([missing]);
    expect(await f.provenRoot(asset)).toEqual(updated.merkleRoot);
    expect(await removeOldVersionCopy(f.store, (await f.listOld())[0]!)).toMatchObject({ outcome: 'removed' });
    expect(await f.graphsHolding('urn:asset:back')).toEqual([f.ownGraph(asset.ual)]);
    expect(await f.provenRoot(asset)).toEqual(updated.merkleRoot);
  });

  it('stays when it is the last one and the change feed would tell peers that the graph was dropped', async () => {
    const f = await fixture();
    for (const name of ['a', 'b']) {
      f.chain.version = 1n;
      const quads = [statement(`urn:asset:${name}`, NAME, 'Copied')];
      const asset = await f.publish(quads);
      await f.update(asset, [statement(`urn:asset:${name}`, NAME, 'Updated')]);
      await f.addOldCopy(asset, quads);
    }
    const ops: string[] = [];
    const store = new ChangelogStore(f.store, { onAppend: ({ op }) => { ops.push(op); } });
    const copies = await f.listOld();

    expect(await removeOldVersionCopy(store, copies[0]!)).toMatchObject({ outcome: 'removed' });
    expect(await removeOldVersionCopy(store, copies[1]!)).toMatchObject({ outcome: 'kept' });
    expect(new Set(ops)).toEqual(new Set(['upsert']));
    expect(await f.listOld()).toEqual([copies[1]]);
    // Without the feed nobody is told.
    expect(await removeOldVersionCopy(f.store, copies[1]!)).toMatchObject({ outcome: 'removed' });
  });

  describe('that says the same about a subject as the copy of another asset', () => {
    const ORG = 'urn:org:shared';
    const said = statement(ORG, NAME, 'Old organisation');
    /** Assets that describe the organisation; the updated ones give it a new name. */
    const assets = async (f: Awaited<ReturnType<typeof fixture>>, updated: string[], unchanged: string[] = []) => {
      const made: Asset[] = [];
      for (const name of [...updated, ...unchanged]) {
        f.chain.version = 1n;
        const quads = [statement(`urn:asset:${name}`, NAME, 'Copied'), said];
        const asset = await f.publish(quads);
        if (updated.includes(name)) await f.update(asset, [statement(`urn:asset:${name}`, NAME, 'Updated'), statement(ORG, NAME, 'New organisation')]);
        await f.addOldCopy(asset, quads);
        made.push(asset);
      }
      return made;
    };

    it('goes, and so do the others, whether one after the other or at once', async () => {
      for (const atOnce of [false, true]) {
        const f = await fixture();
        await assets(f, ['a', 'b', 'c']);
        expect(await f.names(ORG, 'verifiable-memory')).toEqual(['"New organisation"', '"Old organisation"']);
        const copies = await f.listOld();
        const outcomes: string[] = [];
        const remove = async (copy: (typeof copies)[number]) => { outcomes.push((await removeOldVersionCopy(f.store, copy)).outcome); };
        if (atOnce) await Promise.all(copies.map(remove));
        else for (const copy of copies) await remove(copy);

        expect(outcomes).toEqual(['removed', 'removed', 'removed']);
        expect(await f.store.countQuads(f.scopedData) + await f.store.countQuads(f.scopedMeta)).toBe(0);
        expect(await f.names(ORG, 'verifiable-memory')).toEqual(['"New organisation"']);
      }
    });

    it('leaves the copy of an asset in its first version whole, until that one is updated too', async () => {
      const f = await fixture();
      const [, current] = await assets(f, ['a'], ['current']);
      expect(await removeOldVersionCopy(f.store, (await f.listOld())[0]!)).toMatchObject({ outcome: 'removed' });

      const left = await f.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${f.scopedData}> { ?s ?p ?o } }`);
      expect(computeFlatKCRootV10(left.type === 'quads' ? left.quads : [], [])).toEqual(current!.merkleRoot);

      f.chain.version = 1n;
      await f.update(current!, [statement('urn:asset:current', NAME, 'Updated'), statement(ORG, NAME, 'New organisation')]);
      expect(await f.names(ORG, 'verifiable-memory')).toEqual(['"New organisation"']);
      expect(await f.store.countQuads(f.scopedData)).toBe(0);
    });

    it('takes the statement along when the other copy cannot be confirmed anyway, and stops asking after twenty of those', async () => {
      for (const [others, name] of [[20, []], [21, ['"Old organisation"']]] as const) {
        const f = await fixture();
        await assets(f, ['a']);
        const meta = contextGraphMetaUri(CG);
        const row = (subject: string, term: string, object: string, graph: string): Quad => ({ subject, predicate: `http://dkg.io/ontology/${term}`, object, graph });
        await f.store.insert(Array.from({ length: others }, (_, index) => `did:dkg:31337/0x1111111111111111111111111111111111111111/${index + 1}`).flatMap(ual => [
          row(ual, 'contentScopeVersion', '"2"', meta), row(ual, 'assertionVersion', '"2"', meta), row(ual, 'assertionGraph', f.ownGraph(ual), meta),
          row(ual, 'merkleRoot', `"0x${'11'.repeat(32)}"`, f.scopedMeta),
          { ...statement(ORG, NOTE, ual), graph: f.ownGraph(ual) },
        ]));
        const copy = (await f.listOld(50)).find(({ ual }) => !ual.includes('0x1111'))!;
        expect(await removeOldVersionCopy(f.store, copy)).toMatchObject({ outcome: 'removed' });
        const held = await f.store.query(`SELECT ?name WHERE { GRAPH <${f.scopedData}> { ?s <${NAME}> ?name } }`);
        expect(held.type === 'bindings' && held.bindings.map(binding => binding['name'])).toEqual(name);
      }
    });

    /** What the store holds of an updated asset that names `subjects`, with its old copy. `roots`: more of them, that nothing gives. */
    const stored = (f: Awaited<ReturnType<typeof fixture>>, number: number, subjects: string[], roots: string[] = []) => {
      const ual = `did:dkg:31337/0x2222222222222222222222222222222222222222/${number}`;
      const says = (name: string) => [statement(`urn:asset:${number}`, NAME, name), ...subjects.map(subject => statement(subject, NAME, name))];
      const root = (quads: Quad[]) => `"0x${Buffer.from(computeFlatKCRootV10(quads, [])).toString('hex')}"`;
      const row = (term: string, object: string, graph: string): Quad => ({ subject: ual, predicate: `http://dkg.io/ontology/${term}`, object, graph });
      const meta = contextGraphMetaUri(CG);
      return [
        row('contentScopeVersion', '"2"', meta), row('assertionVersion', '"2"', meta), row('assertionGraph', f.ownGraph(ual), meta),
        row('merkleRoot', root(says('new')), meta), ...[root(says('old')), ...roots].map(value => row('merkleRoot', value, f.scopedMeta)),
        ...says('new').map(quad => ({ ...quad, graph: f.ownGraph(ual) })), ...says('old').map(quad => ({ ...quad, graph: f.scopedData })),
      ];
    };

    it('takes its own statements along when more assets name the same subjects than are looked through', async () => {
      const f = await fixture();
      const subjects = Array.from({ length: 10 }, (_, index) => `${ORG}:${index}`);
      await f.store.insert(Array.from({ length: 600 }, (_, index) => stored(f, index + 1, subjects)).flat());
      const before = await f.store.countQuads(f.scopedData);
      const copies = await f.listOld(2);
      for (const copy of copies) expect(await removeOldVersionCopy(f.store, copy)).toMatchObject({ outcome: 'removed' });

      expect(await f.store.countQuads(f.scopedData)).toBe(before - 2);
      for (const { ual } of copies) expect(await f.graphsHolding(`urn:asset:${ual.split('/').pop()}`)).toEqual([f.ownGraph(ual)]);
      for (const subject of subjects) expect(await f.graphsHolding(subject)).toContain(f.scopedData);
    });

    it('leaves a statement to an asset with several roots there when one of them is confirmed', async () => {
      const f = await fixture();
      // The store lists the newest row first, so the right one comes last.
      const roots = ['11', '22', '33', '44', '55', '66'].map(byte => `"0x${byte.repeat(32)}"`);
      await f.store.insert([...stored(f, 1, [ORG]), ...stored(f, 2, [ORG], roots)]);
      const copy = (await f.listOld()).find(({ ual }) => ual.endsWith('/1'))!;

      expect(await removeOldVersionCopy(f.store, copy)).toMatchObject({ outcome: 'removed' });
      expect(await f.graphsHolding('urn:asset:1')).toEqual([f.ownGraph(copy.ual)]);
      expect(await f.graphsHolding(ORG)).toContain(f.scopedData);
    });
  });

  it('is listed up to a limit, and not any more once it is removed', async () => {
    const f = await fixture();
    const uals: string[] = [];
    for (const name of ['a', 'b', 'c']) {
      f.chain.version = 1n;
      const quads = [statement(`urn:asset:${name}`, NAME, 'Copied')];
      const asset = await f.publish(quads);
      await f.update(asset, [statement(`urn:asset:${name}`, NAME, 'Updated')]);
      await f.addOldCopy(asset, quads);
      uals.push(asset.ual);
    }
    expect((await f.listOld()).map(copy => copy.ual).sort()).toEqual(uals.sort());
    const first = await f.listOld(2);
    expect(first).toHaveLength(2);
    for (const copy of first) await removeOldVersionCopy(f.store, copy);
    expect((await f.listOld(2)).map(copy => copy.ual)).toEqual(uals.filter(ual => first.every(copy => copy.ual !== ual)));
  });
});
