// SPDX-License-Identifier: Apache-2.0
import { expect, it, vi } from 'vitest';
import { TypedEventBus } from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore } from '@origintrail-official/dkg-storage';
import { PublishHandler } from '../src/publish-handler.js';
import { journalEntry } from './helpers/chain-event-lane-fixture.js';
import { memoryPublishJournal } from './helpers/publish-journal-fixture.js';

it('retains legacy cleanup evidence across restart when a root has another owner', async () => {
  vi.useFakeTimers();
  const store = new OxigraphStore();
  const graphs = new GraphManager(store);
  const graph = graphs.dataGraphUri('cg');
  const meta = graphs.metaGraphUri('cg');
  const ual = 'urn:expired', subject = 'urn:shared';
  let saved = [journalEntry({ ual, contextGraphId: 'cg', createdAt: Date.now() - 7_200_000, rootEntities: [subject] })];
  const journal = memoryPublishJournal({ load: async () => saved, save: async next => { saved = next; } });
  const owner = { graph: meta, subject: 'urn:live', predicate: 'http://dkg.io/ontology/rootEntity', object: subject };
  const open = () => new PublishHandler(store, new TypedEventBus(), { journal, confirmationRecovery: 'disabled' });
  let handler = open();
  try {
    await store.insert([owner, ...['old', 'both', 'current'].map(key => ({ subject, predicate: 'urn:' + key, object: '"v"', graph }))]);
    for (let pass = 0; pass < 2; pass++) {
      expect(await handler.restorePendingPublishes()).toBe(1);
      await vi.advanceTimersByTimeAsync(10);
      expect(saved).toMatchObject([{ ual, cleanupStarted: true }]);
      const rows = await store.query(`SELECT ?p WHERE { GRAPH <${graph}> { <${subject}> ?p ?o } }`);
      if (rows.type !== 'bindings') throw new Error('expected triples');
      expect(rows.bindings.map(row => row.p).sort()).toEqual(['urn:both', 'urn:current', 'urn:old']);
      if (pass === 0) { await handler.pausePendingExpiry(); handler = open(); }
    }
    // Only after the last competing owner is gone is a root-wide delete safe.
    await store.delete([owner]);
    await vi.advanceTimersByTimeAsync(30_001);
    expect(saved).toEqual([]);
    await expect(store.query(`ASK { GRAPH <${graph}> { <${subject}> ?p ?o } }`)).resolves.toMatchObject({ value: false });
  } finally { await handler.pausePendingExpiry(); await store.close(); vi.useRealTimers(); }
});
