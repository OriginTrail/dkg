import { expect, it } from 'vitest';
import { computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { materializeVerifiedGraphScopedAsset, type VerifiedGraphScopedAsset } from '../src/sync/requester/graph-scoped-materialization.js';

const CG = 'did:dkg:context-graph:replaced-copy';
const AUTHOR = '0x1111111111111111111111111111111111111111';
const ual = `did:dkg:otp:2043/${AUTHOR}/1`;
const metaGraph = `${CG}/_meta`;
const assertionGraph = `${CG}/_verifiable_memory/${AUTHOR}/1`;
const copyGraph = `${CG}/context/42`;

function version(n: number): VerifiedGraphScopedAsset {
  const dataQuads: Quad[] = [{ subject: 'urn:asset:one', predicate: 'urn:value', object: `"v${n}"`, graph: assertionGraph }];
  const merkleRootHex = Buffer.from(computeFlatKCRootV10(dataQuads, [])).toString('hex');
  const rows = { contentScopeVersion: '"2"', kaUal: ual, assertionVersion: `"${n}"`, assertionGraph, merkleRoot: `"${merkleRootHex}"` };
  return { contextGraphId: 'replaced-copy', ual, assertionVersion: BigInt(n), assertionGraph, metaGraph, merkleRootHex, dataQuads,
    metadataQuads: Object.entries(rows).map(([name, object]) =>
      ({ subject: ual, predicate: `http://dkg.io/ontology/${name}`, object, graph: metaGraph })) };
}

it('removes the copy an earlier release made of a version when sync brings the next one', async () => {
  const store = new OxigraphStore();
  const [first, second] = [version(1), version(2)];
  await expect(materializeVerifiedGraphScopedAsset({ store, asset: first })).resolves.toBe('applied');
  await store.insert([
    { ...first.dataQuads[0]!, graph: copyGraph },
    { subject: ual, predicate: 'http://dkg.io/ontology/merkleRoot', object: `"${first.merkleRootHex}"`, graph: `${copyGraph}/_meta` },
    { subject: 'urn:asset:other', predicate: 'urn:value', object: '"kept"', graph: copyGraph },
  ]);

  await expect(materializeVerifiedGraphScopedAsset({ store, asset: second })).resolves.toBe('applied');

  const held = await store.query('SELECT ?g ?value WHERE { GRAPH ?g { ?s <urn:value> ?value } } ORDER BY ?value');
  expect(held.type === 'bindings' && held.bindings.map(row => [row['g'], row['value']]))
    .toEqual([[copyGraph, '"kept"'], [assertionGraph, '"v2"']]);
  expect(await store.countQuads(`${copyGraph}/_meta`)).toBe(0);
});
