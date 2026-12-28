import { expect, it, vi } from 'vitest';
import { computeFlatKCRootV10, generateKCMetadata } from '@origintrail-official/dkg-publisher';
import { GraphManager, OxigraphStore, PrivateContentStore, type Quad } from '@origintrail-official/dkg-storage';
import { materializeVerifiedGraphScopedGroup } from '../src/sync/requester/graph-scoped-group.js';
import { materializeVerifiedGraphScopedAsset, type VerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';

const CG = 'did:dkg:context-graph:replaced-copy';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const metaGraph = `${CG}/_meta`;
const copyGraph = `${CG}/context/42`;

function version(n: number, number = 1): VerifiedGraphScopedAsset {
  const ual = `did:dkg:otp:2043/${AUTHOR}/${number}`;
  const assertionGraph = `${CG}/_verifiable_memory/${AUTHOR}/${number}`;
  const dataQuads: Quad[] = [{ subject: `urn:asset:${number}`, predicate: 'urn:value', object: `"v${n}"`, graph: assertionGraph }];
  const merkleRootHex = Buffer.from(computeFlatKCRootV10(dataQuads, [])).toString('hex');
  const rows = { contentScopeVersion: '"2"', kaUal: ual, assertionVersion: `"${n}"`, assertionGraph, merkleRoot: `"${merkleRootHex}"` };
  return { contextGraphId: 'replaced-copy', ual, assertionVersion: BigInt(n), assertionGraph, metaGraph, merkleRootHex, dataQuads,
    metadataQuads: Object.entries(rows).map(([name, object]) =>
      ({ subject: ual, predicate: `http://dkg.io/ontology/${name}`, object, graph: metaGraph })) };
}

/** What a release up to 10.2.5 left beside the asset's own graph. */
const oldCopy = (asset: VerifiedGraphScopedAsset): Quad[] => [
  { ...asset.dataQuads[0]!, graph: copyGraph },
  { subject: asset.ual, predicate: 'http://dkg.io/ontology/merkleRoot', object: `"${asset.merkleRootHex}"`, graph: `${copyGraph}/_meta` },
];

it('removes the copy an earlier release made of a version when sync brings the next one', async () => {
  const store = new OxigraphStore();
  const [first, second] = [version(1), version(2)];
  await expect(materializeVerifiedGraphScopedAsset({ store, asset: first })).resolves.toBe('applied');
  await store.insert([...oldCopy(first), { subject: 'urn:asset:other', predicate: 'urn:value', object: '"kept"', graph: copyGraph }]);

  await expect(materializeVerifiedGraphScopedAsset({ store, asset: second })).resolves.toBe('applied');

  const held = await store.query('SELECT ?g ?value WHERE { GRAPH ?g { ?s <urn:value> ?value } } ORDER BY ?value');
  expect(held.type === 'bindings' && held.bindings.map(row => [row['g'], row['value']]))
    .toEqual([[copyGraph, '"kept"'], [second.assertionGraph, '"v2"']]);
  expect(await store.countQuads(`${copyGraph}/_meta`)).toBe(0);
});

it.each([true, false])('replaces a root-scoped asset only when its private part is not here (here: %s)', async privatePart => {
  const store = new OxigraphStore();
  const asset = version(1);
  const member = asset.dataQuads[0]!.subject;
  const metadata = generateKCMetadata(
    { ual: asset.ual, contextGraphId: asset.contextGraphId, merkleRoot: new Uint8Array(32), publisherPeerId: 'owner-peer',
      accessPolicy: 'ownerOnly', timestamp: new Date(0) },
    [{ rootEntity: member, kcUal: asset.ual, tokenId: 1n, publicTripleCount: 1, privateTripleCount: 1 }],
  );
  await store.insert(metadata);
  if (privatePart) {
    await new PrivateContentStore(store, new GraphManager(store)).storePrivateTriples(
      asset.contextGraphId, member, [{ subject: member, predicate: 'urn:value', object: '"private"', graph: '' }]);
  }
  const members = async () => {
    const held = await store.query(`SELECT ?member WHERE { GRAPH <${metaGraph}> { <${asset.ual}> <http://dkg.io/ontology/rootEntity> ?member } }`);
    return held.type === 'bindings' && held.bindings.map(row => row['member']);
  };
  expect(await members()).toEqual([member]);

  await expect(materializeVerifiedGraphScopedAsset({ store, asset })).resolves.toBe(privatePart ? 'stale' : 'applied');

  expect(await store.countQuads(asset.assertionGraph)).toBe(privatePart ? 0 : 1);
  expect(await members()).toEqual(privatePart ? [member] : []);
});

it.each([1, 2])('writes no new version when the run is cancelled while the copy of asset %i of 2 is removed', async cancelledAt => {
  const store = new OxigraphStore();
  const first = [version(1, 1), version(1, 2)];
  for (const asset of first) await materializeVerifiedGraphScopedAsset({ store, asset });
  await store.insert(first.flatMap(oldCopy));
  let current = true;
  let cleaned = 0;
  const remove = store.delete.bind(store);
  store.delete = async quads => {
    await remove(quads);
    if (++cleaned === cancelledAt) current = false;
  };
  const replaceAssetGroup = vi.fn(async () => {});
  store.replaceAssetGroup = replaceAssetGroup;

  await expect(materializeVerifiedGraphScopedGroup({ store, assets: [version(2, 1), version(2, 2)],
    assertCurrent: () => { if (!current) throw new Error('cancelled'); },
    // The binding on chain is the same as before, so nothing asks for a quarantine.
    shouldQuarantineCommitted: () => false })).rejects.toThrow('cancelled');

  expect(replaceAssetGroup).not.toHaveBeenCalled();
  expect(cleaned, 'copies removed before the run stopped').toBe(cancelledAt);
  for (const asset of first) {
    const held = await store.query(`SELECT ?value WHERE { GRAPH <${asset.assertionGraph}> { ?s <urn:value> ?value } }`);
    expect(held.type === 'bindings' && held.bindings.map(row => row['value'])).toEqual(['"v1"']);
  }
});
