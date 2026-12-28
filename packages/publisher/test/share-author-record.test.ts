// SPDX-License-Identifier: Apache-2.0

/** How a share record names its author: known, or claimed. */
import { describe, expect, it } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import {
  DKGPublisher,
  SHARE_AUTHOR_PREDICATE,
  SHARE_CLAIMED_AUTHOR_PREDICATE,
  isShareAuthorPredicate,
  receivedShareAuthorRows,
  servedShareAuthorPredicate,
} from '../src/index.js';

const META = 'did:dkg:context-graph:records/_shared_memory_meta';
const AGENTS = 'did:dkg:context-graph:agents';
const REGISTRY = 'https://dkg.network/ontology#';
const OTHER_PEER = '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6';
const AGENT = `0x${'ab'.repeat(20)}`;
const row = (predicate: string, object: string, graph = META): Quad => ({ subject: 'urn:dkg:share:records:op', predicate, object, graph });

describe('share author rows in a sync', () => {
  it('are kept as claims, except for a peer id and for rows of other graphs', () => {
    const others = [
      row(SHARE_AUTHOR_PREDICATE, `"${OTHER_PEER}"`),
      row(SHARE_AUTHOR_PREDICATE, `did:dkg:agent:${AGENT}`, 'did:dkg:context-graph:records/_meta'),
      row('http://dkg.io/ontology/publisherPeerId', `"${OTHER_PEER}"`),
    ];
    expect(receivedShareAuthorRows([row(SHARE_AUTHOR_PREDICATE, `did:dkg:agent:${AGENT}`), ...others]))
      .toEqual([row(SHARE_CLAIMED_AUTHOR_PREDICATE, `did:dkg:agent:${AGENT}`), ...others]);
  });

  it('come without what the serving node says about their proof', () => {
    const elsewhere = row('http://dkg.io/ontology/authorProof', '"seal"', 'did:dkg:context-graph:records/_meta');
    expect(receivedShareAuthorRows([
      ...['"seal"', '"none"'].map((proof) => row('http://dkg.io/ontology/authorProof', proof)), elsewhere,
    ])).toEqual([elsewhere]);
  });

  it('are served under the one name every version reads', () => {
    expect(servedShareAuthorPredicate(SHARE_CLAIMED_AUTHOR_PREDICATE)).toBe(SHARE_AUTHOR_PREDICATE);
    expect(servedShareAuthorPredicate(SHARE_AUTHOR_PREDICATE)).toBe(SHARE_AUTHOR_PREDICATE);
    expect(servedShareAuthorPredicate('urn:other')).toBe('urn:other');
    expect([SHARE_AUTHOR_PREDICATE, SHARE_CLAIMED_AUTHOR_PREDICATE, 'urn:other'].map(isShareAuthorPredicate)).toEqual([true, true, false]);
  });
});

describe('the peer id in an old share record', () => {
  it('becomes a claim of the agent that the peer\'s profile names, at the next start', async () => {
    const store = new OxigraphStore();
    const publisher = new DKGPublisher({ store, chain: new MockChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair() });
    const agent = `did:dkg:agent:${AGENT}`;
    await store.insert([
      { subject: agent, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: `${REGISTRY}Agent`, graph: AGENTS },
      { subject: agent, predicate: `${REGISTRY}peerId`, object: `"${OTHER_PEER}"`, graph: AGENTS },
      row(SHARE_AUTHOR_PREDICATE, `"${OTHER_PEER}"`),
    ]);
    expect(await publisher.migrateSwmAttributionToAgentDid()).toMatchObject({ rewritten: 1, skipped: 0 });
    const names = await store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { ?s ?p ?o . FILTER(isIRI(?o)) } }`);
    expect(names.type === 'bindings' && names.bindings.map((name) => ({ ...name }))).toEqual([{ p: SHARE_CLAIMED_AUTHOR_PREDICATE, o: agent }]);
    expect(await publisher.migrateSwmAttributionToAgentDid()).toMatchObject({ rewritten: 0 });
  });
});
