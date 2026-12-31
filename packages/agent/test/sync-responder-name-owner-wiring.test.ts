// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import { PROTOCOL_SYNC } from '@origintrail-official/dkg-core';
import type { ChangelogReader } from '@origintrail-official/dkg-storage';
import { DKGAgent } from '../src/dkg-agent.js';
import { encodeChangelogRequest } from '../src/sync/changelog/wire.js';

it('a started agent answers sync and changelog requests by the context graphs it keeps', async () => {
  const agent = await DKGAgent.create({
    name: 'NameOwnerWiring', nodeRole: 'edge', listenHost: '127.0.0.1', listenPort: 0, enableMdns: false,
    chainAdapter: new MockChainAdapter(), syncReconcilerEnabled: false, vmReconcilerEnabled: false, randomSamplingUseWorkerThread: false,
  });
  const parent = 'library';
  const child = 'library/notes';
  const graph = (id: string) => `did:dkg:context-graph:${id}`;
  const peer = '12D3KooWRequester';
  const internals = agent as unknown as {
    router: { handlers: Map<string, (data: Uint8Array, peerId: { toString(): string }) => Promise<Uint8Array>> };
    handleChangelogSync(data: Uint8Array, peerId: string, options: undefined, reader: ChangelogReader): Promise<Uint8Array>;
  };
  vi.spyOn(agent, 'authorizeSyncRequest').mockResolvedValue(true);
  try {
    await agent.start();
    await agent.store.insert([parent, child].map(id => (
      { graph: graph(id), subject: `urn:row:${id}`, predicate: 'http://schema.org/name', object: `"row of ${id}"` })));
    // A record of the shorter id's metadata names a graph under the longer id.
    await agent.store.insert(['library', 'library/notes'].flatMap(id => [['memoryLayer', '"VM"'], ['assertionGraph', `${graph(id)}/a`]]
      .map(([name, object]) => ({ graph: `${graph(parent)}/_meta`, subject: `urn:record:${id}`, predicate: `http://dkg.io/ontology/${name}`, object: object! }))));
    const pages = async (id: string, phase = 'data') => new TextDecoder().decode(
      await internals.router.handlers.get(PROTOCOL_SYNC)!(new TextEncoder().encode(`${id}|0|100|${phase}`), { toString: () => peer }));
    const reader: ChangelogReader = {
      changelogHead: async () => ({ era: 'E1', seq: 2 }),
      readChanges: async () => [{ seq: 1, graph: graph(parent), op: 'upsert' }, { seq: 2, graph: graph(child), op: 'upsert' }],
    };
    const changes = async (id: string) => new TextDecoder().decode(await internals.handleChangelogSync(
      encodeChangelogRequest({ contextGraphId: id, sinceSeq: 0, era: 'E1', limit: 100 }), peer, undefined, reader));

    agent.subscribedContextGraphs.set(parent, { name: parent, subscribed: true, synced: true });
    for (const read of [pages, changes]) {
      expect(await read(parent)).toContain('row of library/notes');
    }
    expect(await pages(parent, 'meta')).toContain('urn:record:library/notes');
    agent.subscribedContextGraphs.set(child, { name: child, subscribed: true, synced: true });
    for (const read of [pages, changes]) {
      const own = await read(parent);
      expect(own).toContain('row of library');
      expect(own).not.toContain('notes');
      expect(await read(child)).toContain('row of library/notes');
    }
    const records = await pages(parent, 'meta');
    expect(records).toContain('urn:record:library>');
    expect(records).not.toContain('urn:record:library/notes');
  } finally {
    await agent.stop();
  }
});
