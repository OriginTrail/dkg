import { describe, expect, it } from 'vitest';
import {
  CATALOG_CLASSES,
  CATALOG_PREDICATES,
  catalogPartitionProblem,
  partitionCatalogQuads,
  type CatalogQuadLike,
} from '../src/catalog.js';
import { contextGraphDataUri } from '../src/constants.js';
import { DKG_ONTOLOGY } from '../src/genesis.js';

const NAME = '0x1111111111111111111111111111111111111111/reports';
const ON_CHAIN_ID = '7';
const DID = contextGraphDataUri(NAME);
const quad = (predicate: string, object: string, subject = DID): CatalogQuadLike => ({ subject, predicate, object });

/** A private graph's catalog entry, as `buildPublicProjection` writes it. */
const ENTRY = [
  quad(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DCAT_DATASET),
  quad(DKG_ONTOLOGY.RDF_TYPE, DKG_ONTOLOGY.DKG_PRIVATE_CONTEXT_GRAPH),
  quad(DKG_ONTOLOGY.DCT_IDENTIFIER, `"${NAME}"`),
  quad(DKG_ONTOLOGY.DCT_PUBLISHER, 'did:dkg:agent:0x1111111111111111111111111111111111111111'),
];
/** Each is close to a catalog quad, but not one: another subject, another predicate, another type. */
const ANOTHER_SUBJECT = quad(DKG_ONTOLOGY.DCT_IDENTIFIER, '"report-1"', 'urn:report:1');
const ANOTHER_PREDICATE = quad('https://schema.org/name', '"Reports"');
const ANOTHER_TYPE = quad(DKG_ONTOLOGY.RDF_TYPE, 'https://schema.org/Report');
const DATA = [ANOTHER_SUBJECT, ANOTHER_PREDICATE, ANOTHER_TYPE];

describe('a context graph\'s catalog entry among other quads', () => {
  it('is what lies on the graph\'s own DID with a catalog predicate, and with a catalog class if it is a type', () => {
    const mixed = [ENTRY[0], DATA[0], ENTRY[1], DATA[1], ENTRY[2], DATA[2], ENTRY[3]];
    expect(partitionCatalogQuads(mixed, DID)).toEqual({ catalogQuads: ENTRY, otherQuads: DATA });
  });

  it('is nothing for another graph, or with no subject given', () => {
    expect(partitionCatalogQuads(ENTRY, contextGraphDataUri(`${NAME}-2`))).toEqual({ catalogQuads: [], otherQuads: ENTRY });
    expect(partitionCatalogQuads(ENTRY, '')).toEqual({ catalogQuads: [], otherQuads: ENTRY });
    const nameless = [quad(DKG_ONTOLOGY.DCT_IDENTIFIER, '"report-1"', '')];
    expect(partitionCatalogQuads(nameless, '')).toEqual({ catalogQuads: [], otherQuads: nameless });
  });

  // Every node may read a catalog entry, also a private graph's: a term added to either list becomes public there.
  it('has these terms and no others', () => {
    expect([...CATALOG_PREDICATES].sort()).toEqual([
      DKG_ONTOLOGY.RDF_TYPE,
      DKG_ONTOLOGY.DCT_IDENTIFIER,
      DKG_ONTOLOGY.DCT_ACCESS_RIGHTS,
      DKG_ONTOLOGY.DCT_PUBLISHER,
      DKG_ONTOLOGY.DCT_CONFORMS_TO,
      DKG_ONTOLOGY.DCAT_ACCESS_SERVICE,
      DKG_ONTOLOGY.DKG_BLINDED_ANCHOR,
      DKG_ONTOLOGY.DKG_COMMITTED_ROOT,
    ].sort());
    expect([...CATALOG_CLASSES].sort()).toEqual([
      DKG_ONTOLOGY.DCAT_DATASET,
      DKG_ONTOLOGY.DCAT_DISTRIBUTION,
      DKG_ONTOLOGY.DCAT_DATA_SERVICE,
      DKG_ONTOLOGY.DCAT_CATALOG,
      DKG_ONTOLOGY.DKG_PRIVATE_CONTEXT_GRAPH,
    ].sort());
  });
});

describe('quads another node sends as a context graph\'s catalog', () => {
  it('are taken on the DID of its name or of its on-chain id', () => {
    expect(catalogPartitionProblem(ENTRY, [ON_CHAIN_ID, NAME])).toBeUndefined();
    const byId = ENTRY.map((entry) => ({ ...entry, subject: contextGraphDataUri(ON_CHAIN_ID) }));
    expect(catalogPartitionProblem(byId, [ON_CHAIN_ID, NAME])).toBeUndefined();
  });

  it('are refused for another graph, and when there are none', () => {
    const problem = "subject is not this Context Graph's DID";
    expect(catalogPartitionProblem(ENTRY, [ON_CHAIN_ID])).toBe(problem);
    expect(catalogPartitionProblem(ENTRY, [`${NAME}-2`])).toBe(problem);
    expect(catalogPartitionProblem([], [ON_CHAIN_ID, NAME])).toBe(problem);
  });

  it.each([
    ['another subject', ANOTHER_SUBJECT],
    ['another predicate', ANOTHER_PREDICATE],
    ['another type', ANOTHER_TYPE],
  ])('are refused whole when one has %s', (_, other) => {
    expect(catalogPartitionProblem([...ENTRY, other], [NAME])).toMatch(/^carries 1 quad\(s\) outside the catalog partition/);
  });

  it('are refused when the entry of a second graph follows', () => {
    const second = ENTRY.map((entry) => ({ ...entry, subject: contextGraphDataUri(ON_CHAIN_ID) }));
    expect(catalogPartitionProblem([...ENTRY, ...second], [ON_CHAIN_ID, NAME])).toMatch(/^carries 4 quad\(s\) outside/);
  });
});
