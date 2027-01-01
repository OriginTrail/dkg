// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { expect, it, vi } from 'vitest';
import { contextGraphDataUri, contextGraphMetaUri, contextGraphSubGraphUri } from '@origintrail-official/dkg-core';
import { generateKCMetadata, computeFlatKCRootV10 } from '@origintrail-official/dkg-publisher';
import {
  BlazegraphNamespaceManager, blazegraphNamespaceApiUrlFromSparqlEndpoint, BlazegraphStore,
} from '@origintrail-official/dkg-storage';
import { legacyPublishedPresence } from '../src/legacy-published-presence.js';

it('reads both published and private members in one native Blazegraph snapshot', async () => {
  const endpoint = process.env.BLAZEGRAPH_TEST_URL;
  if (!endpoint) throw new Error('BLAZEGRAPH_TEST_URL is required');
  const manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint) });
  const handles = await manager.acquireMany([`legacy-members-${randomUUID()}`]);
  try {
    const store = new BlazegraphStore(handles[0]!.sparqlUrl, { timeout: 15_000 });
    try {
      const contextGraphId = 'legacy-members';
      const ual = `did:dkg:otp:20430/0x${'ab'.repeat(20)}/187`;
      const graph = contextGraphDataUri(contextGraphId, '42');
      const child = { subject: 'urn:one/.well-known/genid/0', predicate: 'urn:name', object: '"one"', graph };
      const pub = { subject: 'urn:one', predicate: 'urn:child', object: child.subject, graph };
      const privateMerkleRoot = new Uint8Array(32).fill(17);
      const merkleRoot = computeFlatKCRootV10([pub, child], [privateMerkleRoot]);
      const metadata = generateKCMetadata({
        contextGraphId, ual, merkleRoot, publisherPeerId: 'fixture', timestamp: new Date(),
      }, [
        { kcUal: ual, rootEntity: pub.subject, tokenId: 1n, publicTripleCount: 2, privateTripleCount: 0 },
        { kcUal: ual, rootEntity: 'urn:two', tokenId: 2n, publicTripleCount: 0, privateTripleCount: 1, privateMerkleRoot },
      ]);
      await store.insert([...metadata, pub, child, {
        subject: ual, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: contextGraphMetaUri(contextGraphId),
      }]);
      const local = { contextGraphId, onChainCgId: '42', ual };
      const asset = { ...local, merkleRoot };
      const anchors = metadata.filter(row => row.subject === ual && row.predicate === 'http://dkg.io/ontology/merkleRoot');
      expect(anchors.length).toBeGreaterThan(0);
      const duplicate = metadata.find(row => row.predicate === 'http://dkg.io/ontology/partOf')!;
      await store.insert([{ ...duplicate, graph: contextGraphMetaUri(contextGraphId, '42') }]);
      await store.insert(Array.from({ length: 1_024 }, (_, i) => ({
        ...child, subject: `urn:unrelated:${i}/.well-known/genid/0`,
      })));
      const linked = vi.spyOn(store, 'query');
      expect((await legacyPublishedPresence(store, local)).status).toBe('present');
      const memberReads = linked.mock.calls.filter(([, opts]) => opts?.source === 'agent.finalization.legacyPrivateMembers');
      expect(memberReads).toHaveLength(2);
      expect(memberReads[0]![0]).not.toContain('BIND("child" AS ?kind)');
      expect(memberReads[1]![0]).toContain(`VALUES ?root { <${child.subject}> }`);
      expect(memberReads.some(([text]) => text.includes('CONTAINS(STR(?root)'))).toBe(false);
      linked.mockRestore();
      await store.delete(anchors);
      expect((await legacyPublishedPresence(store, local)).status).toBe('unknown');
      expect((await legacyPublishedPresence(store, asset)).status).toBe('present');
      const links = metadata.filter(row => row.object === 'urn:two');
      expect(links.length).toBeGreaterThan(0);
      await store.delete(links);
      expect((await legacyPublishedPresence(store, asset)).status).toBe('missing');
      await store.insert(links);
      expect((await legacyPublishedPresence(store, asset)).status).toBe('present');
      await store.delete([child]);
      expect((await legacyPublishedPresence(store, asset)).status).toBe('missing');
      // Use the same payload graph and a different marker partition.
      // Data for the missing subject in an unrelated graph must not count.
      const first = { ...child, subject: 'urn:direct:first' };
      const second = { ...child, subject: 'urn:direct:second' };
      const direct = { ...asset, ual: ual + '-direct', merkleRoot: computeFlatKCRootV10([first, second], []) };
      const meta = contextGraphMetaUri(contextGraphId);
      const directLink = (object: string) => ({
        subject: direct.ual, predicate: 'http://dkg.io/ontology/entity', object, graph: meta,
      });
      await store.insert([
        { subject: direct.ual, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: contextGraphMetaUri(contextGraphId, '42') },
        first, directLink(first.subject), directLink(second.subject), { ...second, graph: 'urn:elsewhere' },
      ]);
      expect((await legacyPublishedPresence(store, direct)).status).toBe('missing');
      await store.insert([second]);
      expect((await legacyPublishedPresence(store, direct)).status).toBe('present');

      const neighbor = direct.ual + '-neighbor';
      const third = { ...first, object: '"neighbor"' };
      await store.insert([
        { subject: neighbor, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: meta },
        { ...directLink(first.subject), subject: neighbor },
        { subject: neighbor, predicate: 'http://dkg.io/ontology/merkleRoot',
          object: `"0x${Buffer.from(computeFlatKCRootV10([third], [])).toString('hex')}"`, graph: meta },
        third,
      ]);
      expect((await legacyPublishedPresence(store, direct)).status).toBe('present');
      await store.delete([first]);
      expect((await legacyPublishedPresence(store, direct)).status).toBe('missing');
      await store.insert([first]);
      expect((await legacyPublishedPresence(store, direct)).status).toBe('present');

      // A neighboring token's anchor belongs to its parent UAL, even across partitions.
      await store.delete([{ ...directLink(first.subject), subject: neighbor }]);
      await store.insert([
        { ...directLink(first.subject), subject: neighbor + '/1', graph: contextGraphMetaUri(contextGraphId, '42') },
        { subject: neighbor + '/1', predicate: 'http://dkg.io/ontology/partOf', object: neighbor, graph: meta },
      ]);
      expect((await legacyPublishedPresence(store, direct)).status).toBe('present');

      // The token layout uses the guarded public snapshot for the same decision.
      await store.delete([
        directLink(first.subject), third,
        { ...directLink(first.subject), subject: neighbor + '/1', graph: contextGraphMetaUri(contextGraphId, '42') },
      ]);
      const reads = vi.spyOn(store, 'query');
      const token = direct.ual + '/1';
      await store.insert([
        { ...directLink(first.subject), subject: token },
        // An entity-only duplicate across partitions is still this token.
        { ...directLink(first.subject), subject: token, graph: contextGraphMetaUri(contextGraphId, '42') },
        { subject: token, predicate: 'http://dkg.io/ontology/partOf', object: direct.ual, graph: meta },
      ]);
      expect((await legacyPublishedPresence(store, direct)).status).toBe('present');
      await store.delete([first]);
      expect((await legacyPublishedPresence(store, direct)).status).toBe('missing');
      expect(reads.mock.calls.map(([, opts]) => opts?.source)).toEqual([
        'agent.finalization.legacyRoute', 'agent.finalization.legacyPresence',
        'agent.finalization.legacyPrivateMembers',
        'agent.finalization.legacyRoute', 'agent.finalization.legacyPresence',
        'agent.finalization.legacyPrivateMembers',
      ]);

      await store.insert([first, {
        subject: token, predicate: 'http://dkg.io/ontology/privateTripleCount',
        object: '"1"^^<http://www.w3.org/2001/XMLSchema#integer>', graph: contextGraphMetaUri(contextGraphId, '42'),
      }]);
      expect((await legacyPublishedPresence(store, direct)).status).toBe('missing');

      const named = { contextGraphId, onChainCgId: '42', subGraphName: 'alpha', ual: ual + '-alpha' };
      const sameRoot = 'urn:shared:name';
      const nameRow = (subject: string, name: string) => ({
        subject, predicate: 'http://dkg.io/ontology/subGraphName', object: `"${name}"`, graph: meta,
      });
      for (const name of ['alpha', 'beta']) {
        const subject = ual + '-' + name;
        await store.insert([
          { subject, predicate: 'http://dkg.io/ontology/status', object: '"confirmed"', graph: meta },
          { ...directLink(sameRoot), subject }, nameRow(subject, name),
          { ...first, subject: sameRoot, graph: contextGraphSubGraphUri(contextGraphId, name) },
        ]);
      }
      expect(await legacyPublishedPresence(store, named)).toMatchObject({ status: 'present' });
      await store.insert([nameRow(ual + '-beta', 'alpha')]);
      expect(await legacyPublishedPresence(store, named)).toMatchObject({ status: 'unknown' });
      expect(await legacyPublishedPresence(store, { ...named, merkleRoot: new Uint8Array(32) }))
        .toMatchObject({ status: 'missing' });
    } finally {
      await store.close();
    }
  } finally {
    await manager.disposeAll(handles);
  }
});
