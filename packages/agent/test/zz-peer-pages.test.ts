import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { OxigraphStore, sparqlEngineOf } from '@origintrail-official/dkg-storage';
import { DiscoveryClient } from '../src/discovery.js';
import { buildAgentProfile } from '../src/profile.js';

// Trial: which stored forms of a peer id lead to a page out of order, and which form of the question gives it right.
const wallet = '0x00000000000000000000000000000000000000ab';
const peers = Array.from({ length: 60 }, (_, i) => `peer-${String(i).padStart(4, '0')}`);
const STRING = '^^<http://www.w3.org/2001/XMLSchema#string>';
const pattern = `?agent a <https://dkg.network/ontology#Agent> ; <https://dkg.network/ontology#peerId> ?stored .`;
const FORMS: Record<string, (after: string) => string> = {
  'as now': (f) => `SELECT DISTINCT (STR(?stored) AS ?peerId) WHERE { ${pattern} ${f} } ORDER BY ASC(STR(?peerId)) LIMIT 8`,
  'order by the name itself': (f) => `SELECT DISTINCT (STR(?stored) AS ?peerId) WHERE { ${pattern} ${f} } ORDER BY ?peerId LIMIT 8`,
  'bind': (f) => `SELECT DISTINCT ?peerId WHERE { ${pattern} ${f} BIND(STR(?stored) AS ?peerId) } ORDER BY ?peerId LIMIT 8`,
  'group': (f) => `SELECT ?peerId WHERE { ${pattern} ${f} } GROUP BY (STR(?stored) AS ?peerId) ORDER BY ?peerId LIMIT 8`,
  'group by the stored form': (f) => `SELECT (STR(?stored) AS ?peerId) WHERE { ${pattern} ${f} } GROUP BY ?stored ORDER BY ASC(STR(?stored)) LIMIT 8`,
};
describe.each([['plain', ['']], ['plain and string', ['', STRING]], ['plain and language', ['', '@en']], ['all three', ['', '@en', STRING]], ['string only', [STRING]]] as const)('%s', (_name, forms) => {
  const store = new OxigraphStore();
  let graph = '';
  beforeAll(async () => {
    for (const peerId of peers) {
      const { quads } = buildAgentProfile({ peerId, name: peerId, agentAddress: wallet, skills: [] });
      const identity = quads.find(q => q.predicate.endsWith('#peerId'))!;
      graph = identity.graph;
      await store.insert([...quads.filter(q => q !== identity), ...forms.map(form => ({ ...identity, object: `"${peerId}"${form}` }))]);
    }
  });
  afterAll(() => store.close());
  it('stores what it was given', async () => {
    const { bindings } = await store.query(`SELECT ?o WHERE { GRAPH <${graph}> { ?s <https://dkg.network/ontology#peerId> ?o } } ORDER BY STR(?o) LIMIT 3`);
    expect({ engine: sparqlEngineOf(store), stored: bindings.map(b => b.o) }).toEqual({ engine: 'blazegraph', stored: 'SHOW' });
  });
  it('pages through all', async () => {
    const discovery = new DiscoveryClient(new DKGQueryEngine(store));
    const seen: string[] = [];
    let afterPeerId: string | undefined;
    do {
      const page = await discovery.findAgentPeerPageByAddress(wallet, { limit: 7, afterPeerId });
      seen.push(...page.peerIds);
      afterPeerId = page.nextAfterPeerId ?? undefined;
    } while (afterPeerId);
    expect(seen).toEqual(peers);
  });
  it.each(Object.keys(FORMS))('asks %s', async (name) => {
    const { bindings } = await store.query(FORMS[name]!('FILTER(STR(?stored) > "peer-0004")').replace('WHERE', `FROM <${graph}> WHERE`));
    expect(bindings.map(b => b.peerId).join(' ')).toBe(peers.slice(5, 13).map(p => `"${p}"`).join(' '));
  });
});
