import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { namedNode, Store } from 'oxigraph';
import { MP, NS, TYPE, iri, value } from '../rdf.js';
import { projectOffers } from '../projection.js';
import { type CallOffer } from '@origintrail-official/dkg-marketplace';
import { here, home, json, LocalNode, marketGraph, save, until, type Chain } from './network.js';
import { read, sha } from './approve.js';
import { offerIri, query, unique } from './market.js';
import { capabilities } from './documents.js';

const triples = (store: Store) =>
  store
    .match(null, null, null)
    .map((q) => q.toString() + ' .')
    .sort()
    .join('\n') + '\n';
export const coreIri = (id: bigint) => 'urn:dkg:core:31337:' + id;
export const corpus = 'urn:dkg:marketplace:' + marketGraph;

export function describe(store: Store, offer: CallOffer, skill: string) {
  if (offer.definition.kind !== 'graph-operation') throw new Error('Expected a Graph Computer operation');
  const base = 'urn:local:listing:' + offer.serviceId + ':';
  const profile = base + 'profile',
    operation = base + 'operation',
    implementation = base + 'implementation';
  iri(store, profile, MP + 'describesOffer', offerIri(offer));
  iri(store, profile, NS + 'operation', operation);
  iri(store, operation, TYPE, NS + 'OperationDescriptor');
  iri(store, operation, NS + 'operationIri', offer.target);
  iri(store, operation, NS + 'provider', coreIri(offer.seller));
  iri(store, operation, NS + 'implementation', implementation);
  iri(store, implementation, TYPE, NS + 'Implementation');
  iri(store, implementation, NS + 'implementsSkill', skill);
  iri(store, implementation, NS + 'program', offer.definition.programIri);
  value(store, implementation, NS + 'sourceHash', offer.definition.sourceHash);
  return { base, profile, operation, implementation };
}

export function catalog(offers: CallOffer[]) {
  const store = new Store();
  store.load(read('local/capabilities.ttl'), { format: 'text/turtle' });
  for (const { name } of capabilities) {
    const offer = unique(offers, 'urn:local:operation:' + name);
    const { profile } = describe(store, offer, 'urn:local:skill:' + name);
    iri(store, profile, TYPE, MP + 'ServiceProfile');
  }
  return store;
}

export async function publish(c: Chain, name: string, store: Store) {
  const publisher = new LocalNode(3);
  const text = triples(store);
  const asset = name + '-' + sha(text).slice(0, 12);
  const path = join(home, asset + '.nt'),
    receipt = join(home, asset + '.json');
  if (existsSync(receipt)) {
    const known = json(receipt);
    if (known.digest !== sha(text) || (await c.rpc.getTransactionReceipt(known.tx))?.status !== 1)
      throw new Error('Asset no longer agrees with devnet');
    return known;
  }
  writeFileSync(path, text, { mode: 0o600 });
  async function cli(verb: string, args: string[]) {
    const argv = [
      join(here, '../../../packages/cli/dist/cli.js'),
      'ka',
      verb,
      asset,
      '--context-graph-id',
      marketGraph,
      ...args,
    ];
    const r = await promisify(execFile)(process.execPath, argv, {
      cwd: join(here, '../../..'),
      env: { ...process.env, DKG_HOME: publisher.dir, DKG_NO_BLUE_GREEN: '1', DKG_WALLETS_NO_MIGRATE: '1' },
      timeout: 240_000,
    });
    return r.stdout;
  }
  await cli('create', ['--input-file', path, '--share']);
  const published = await cli('publish', []);
  const id = published.match(/K[AC] ID:\s*(\d+)/i)?.[1];
  const tx = published.match(/Tx hash:\s*(0x[0-9a-f]+)/i)?.[1];
  if (!id || !tx) throw new Error('Missing Knowledge Asset or transaction ID for ' + asset);
  const txReceipt = await c.rpc.getTransactionReceipt(tx);
  if (txReceipt?.status !== 1) throw new Error('Publication did not complete for ' + asset);
  const result = { asset, id, tx, block: txReceipt.blockNumber, digest: sha(text) };
  save(receipt, result);
  console.log(`Published ${asset}: KA ${id}, block ${result.block}`);
  return result;
}

// Reconstruct the approved semantic projection from each node's VM. The
// expected content digest is the buyer's pin for this small local corpus.
export async function readProjection(node: LocalNode, expected: Store) {
  const subjects = [...new Set(expected.match(null, null, null).map((q) => q.subject.toString()))];
  const sparql = `SELECT DISTINCT ?s ?p ?o WHERE { VALUES ?s { ${subjects.join(' ')} } ?s ?p ?o . } LIMIT 512`;
  return until('verified projection at node ' + node.num, async () => {
    const rows = await query(node, sparql);
    if (rows.length === 512) throw new Error('Projection exceeds row bound');
    const store = new Store();
    for (const { s, p, o } of rows) {
      const object = o.startsWith('"') ? o : namedNode(o).toString();
      store.load([namedNode(s), namedNode(p), object, '.'].join(' '), { format: 'application/n-triples' });
    }
    if (store.size < expected.size) return;
    if (triples(store) !== triples(expected))
      throw new Error('Projection digest mismatch at node ' + node.num);
    return store;
  });
}
export function snapshot(store: Store, offers: CallOffer[], createdAt: string) {
  const entries = capabilities.map(({ name }) => {
    const offer = unique(offers, 'urn:local:operation:' + name);
    const impl = 'urn:local:listing:' + offer.serviceId + ':implementation';
    const terms = store.match(namedNode(impl), namedNode(NS + 'implementsSkill'), null);
    if (terms.length !== 1 || terms[0].object.termType !== 'NamedNode')
      throw new Error('Ambiguous capability');
    return {
      ...offer,
      capability: terms[0].object.value,
      sellerIri: coreIri(offer.seller),
      serviceKind: 'graph-operation',
      offerIri: offerIri(offer),
      documentKey: ['evm:31337', marketGraph, offer.seller, offer.serviceId].join('|'),
    };
  });
  return projectOffers(store, entries, sha(triples(store)), createdAt);
}
