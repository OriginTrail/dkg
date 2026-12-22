// SPDX-License-Identifier: Apache-2.0
import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, MemoryLayer } from '@origintrail-official/dkg-core';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import { BlazegraphNamespaceManager, BlazegraphStore, blazegraphNamespaceApiUrlFromSparqlEndpoint } from '@origintrail-official/dkg-storage';
import { AGENT_DATED_PEER_PREDICATE } from '../src/agent-profile-updates.js';
import { DiscoveryClient } from '../src/discovery.js';
import { AGENT_REGISTRY_CONTEXT_GRAPH, AGENT_REGISTRY_GRAPH, buildAgentProfile } from '../src/profile.js';

it('uses the timestamp of the registry copy containing the peer on Blazegraph', async () => {
  const endpoint = process.env.BLAZEGRAPH_TEST_URL;
  if (!endpoint) throw new Error('BLAZEGRAPH_TEST_URL is required for the live Blazegraph suite');
  const manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(endpoint) });
  const handles = await manager.acquireMany([`discovery-${randomUUID()}`]);
  try {
    const store = new BlazegraphStore(handles[0]!.sparqlUrl, { timeout: 15_000 });
    try {
      const wallet = '0x00000000000000000000000000000000000000ab';
      const graph = knowledgeAssetLayerGraphUri(AGENT_REGISTRY_CONTEXT_GRAPH, MemoryLayer.VerifiableMemory,
        createGraphKnowledgeAssetScope(`did:dkg:base:8453/${wallet}/41`, 1));
      const nowMs = Date.parse('2026-10-30T12:00:00Z');
      const profile = (peerId: string, age: number) => buildAgentProfile({
        peerId, name: peerId, skills: [], lastSeen: new Date(nowMs - age).toISOString(),
      });
      const current = profile('peer-z', 60_000);
      const subject = current.rootEntity;
      await store.insert([
        ...current.quads,
        { graph: AGENT_REGISTRY_GRAPH, subject, predicate: 'https://dkg.network/ontology#agentAddress', object: `"${wallet}"` },
        ...profile('peer-a', 10_800_000).quads.map(q => ({ ...q, graph, subject })),
      ]);
      const discovery = new DiscoveryClient(new DKGQueryEngine(store));
      const options = { nowMs, limit: 2, staleAfterMs: 3_600_000 };
      expect(await discovery.findCurrentAgentPeerIds(wallet, options)).toEqual(['peer-z']);
      expect(await discovery.findCurrentAgentPeerIds(wallet, { ...options, staleAfterMs: 14_400_000 }))
        .toEqual(['peer-z', 'peer-a']);
      await store.insert([{ graph, subject, predicate: AGENT_DATED_PEER_PREDICATE,
        object: `"peer-z ${new Date(nowMs - 7_200_000).toISOString()}"` }]);
      expect(await discovery.findCurrentAgentPeerIds(wallet, options)).toEqual([]);
    } finally { await store.close(); }
  } finally { await manager.disposeAll(handles); }
});
