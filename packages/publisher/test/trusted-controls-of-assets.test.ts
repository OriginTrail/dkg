import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  readLocallyTrustedControlsOfAssets,
  readLocallyTrustedKnowledgeAssetControls,
  replaceLocallyTrustedKnowledgeAssetControlEnvelope,
  toHex,
} from '../src/index.js';

const META = 'did:dkg:context-graph:controls-of-assets/_meta';
const DKG = 'http://dkg.io/ontology/';
const ual = (n: number) => `did:dkg:evm:31337/0x70997970c51812dc3a010c7d01b50e0d17dc79c8/${n}`;
const root = (n: number) => Uint8Array.from([...Array<number>(31).fill(0), n]);
const metadata = (n: number, version: number): Quad[] => [
  { subject: ual(n), predicate: `${DKG}assertionVersion`, object: `"${version}"^^<http://www.w3.org/2001/XMLSchema#integer>`, graph: META },
  { subject: ual(n), predicate: `${DKG}merkleRoot`, object: `"${toHex(root(version))}"`, graph: META },
];

let store: OxigraphStore;
beforeEach(() => { store = new OxigraphStore(); });
afterEach(async () => { await store.close(); });

it('reads for several assets at once what it reads for each of them', async () => {
  const trust = (n: number, version: number, peer: string) => replaceLocallyTrustedKnowledgeAssetControlEnvelope(store, ual(n),
    { assertionVersion: String(version), merkleRoot: root(version) }, { accessPolicy: 'allowList', allowedPeers: [peer, `${peer}-2`], publisherPeerId: 'publisher' });
  await trust(1, 1, 'first');
  await trust(1, 2, 'newer');
  await trust(2, 3, 'later-than-the-metadata');
  await trust(9, 1, 'not-asked-for');
  const assets = new Map([[ual(1), metadata(1, 2)], [ual(2), metadata(2, 1)], [ual(3), metadata(3, 1)]]);
  const query = vi.spyOn(store, 'query');
  const read = await readLocallyTrustedControlsOfAssets(store, META, assets, { source: 'test' });
  expect(query).toHaveBeenCalledTimes(1);
  expect(query.mock.calls[0]![1]).toEqual({ source: 'test' });
  const sorted = (rows: readonly Quad[]) => rows.map(row => JSON.stringify(row)).sort();
  for (const [asset, rows] of assets) {
    expect(sorted(read.get(asset)!)).toEqual(sorted(await readLocallyTrustedKnowledgeAssetControls(store, META, asset, rows)));
  }
  expect([...read.values()].map(rows => rows.length > 0)).toEqual([true, false, false]);
  expect(read.get(ual(1))!.some(row => row.object === '"newer"')).toBe(true);
});

it('asks nothing for no asset, and refuses a name that is not an IRI', async () => {
  const query = vi.spyOn(store, 'query');
  expect(await readLocallyTrustedControlsOfAssets(store, META, new Map())).toEqual(new Map());
  await expect(readLocallyTrustedControlsOfAssets(store, META, new Map([['a> <b', []]]))).rejects.toThrow();
  expect(query).not.toHaveBeenCalled();
});
