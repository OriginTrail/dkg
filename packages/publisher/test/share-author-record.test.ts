// SPDX-License-Identifier: Apache-2.0

/** How a share record names its author: known, or claimed. */
import { describe, expect, it } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { OxigraphStore, type Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import {
  DKGPublisher,
  SHARE_AUTHOR_PREDICATE,
  SHARE_CLAIMED_AUTHOR_PREDICATE,
  isShareAuthorPredicate,
  receivedShareAuthorRows,
  servedShareAuthorPredicate,
} from '../src/index.js';
import { peerIdOfPublicKey } from '../src/share-author-record.js';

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

  it('are served under the one name every version reads', () => {
    expect(servedShareAuthorPredicate(SHARE_CLAIMED_AUTHOR_PREDICATE)).toBe(SHARE_AUTHOR_PREDICATE);
    expect(servedShareAuthorPredicate(SHARE_AUTHOR_PREDICATE)).toBe(SHARE_AUTHOR_PREDICATE);
    expect(servedShareAuthorPredicate('urn:other')).toBe('urn:other');
    expect([SHARE_AUTHOR_PREDICATE, SHARE_CLAIMED_AUTHOR_PREDICATE, 'urn:other'].map(isShareAuthorPredicate)).toEqual([true, true, false]);
  });
});

describe('the peer id in an old share record', () => {
  it('is that of a node\'s public key as libp2p writes it', () => {
    expect(peerIdOfPublicKey(ethers.getBytes('0xea4a6c63e29c520abef5507b132ec5f9954776aebebe7b92421eea691446d22c')))
      .toBe('12D3KooWRawPbxPtP1eZaJpumGnyWX2DcUyd3RQnydr3eAto4Az7');
  });

  it.each([
    ['this node', true, SHARE_AUTHOR_PREDICATE],
    ['another node', false, SHARE_CLAIMED_AUTHOR_PREDICATE],
  ])('becomes the agent of %s at the next start', async (_whose, own, predicate) => {
    const store = new OxigraphStore();
    const keypair = await generateEd25519Keypair();
    const publisher = new DKGPublisher({ store, chain: new MockChainAdapter(), eventBus: new TypedEventBus(), keypair });
    const peer = own ? peerIdOfPublicKey(keypair.publicKey) : OTHER_PEER;
    const agent = `did:dkg:agent:${AGENT}`;
    await store.insert([
      { subject: agent, predicate: 'http://www.w3.org/1999/02/22-rdf-syntax-ns#type', object: `${REGISTRY}Agent`, graph: AGENTS },
      { subject: agent, predicate: `${REGISTRY}peerId`, object: `"${peer}"`, graph: AGENTS },
      row(SHARE_AUTHOR_PREDICATE, `"${peer}"`),
    ]);
    expect(await publisher.migrateSwmAttributionToAgentDid()).toMatchObject({ rewritten: 1, skipped: 0 });
    const names = await store.query(`SELECT ?p ?o WHERE { GRAPH <${META}> { ?s ?p ?o . FILTER(isIRI(?o)) } }`);
    expect(names.type === 'bindings' && names.bindings.map((name) => ({ ...name }))).toEqual([{ p: predicate, o: agent }]);
    expect(await publisher.migrateSwmAttributionToAgentDid()).toMatchObject({ rewritten: 0 });
  });
});
