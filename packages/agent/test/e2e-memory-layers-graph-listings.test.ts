import { describe, it, expect } from 'vitest';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, registerTripleStoreAdapter, type GraphSetMutationEvent } from '@origintrail-official/dkg-storage';
import {
  CG_ID, createAgent, processIntent, registerGraph, shareReady, writeDraft,
  type DKGAgent,
} from './_helpers/memory-layers.js';

const OVERTAKE_WAIT_MS = 30_000;

/** A store the node manages, whose full graph listing is counted and can be held back once it has read the store. */
class CountedListingStore extends OxigraphStore {
  listings = 0;
  /** Holds back the answer of the next listing only. It is told what that listing found. */
  holdNext: ((graphs: readonly string[]) => Promise<void>) | null = null;

  override async listGraphs(...args: Parameters<OxigraphStore['listGraphs']>): Promise<string[]> {
    this.listings++;
    const graphs = await super.listGraphs(...args);
    const hold = this.holdNext;
    this.holdNext = null;
    await hold?.(graphs);
    return graphs;
  }

  /** What the store holds now, read past the index and the count. */
  async held(): Promise<string[]> { return (await super.listGraphs()).sort(); }
}

async function managedAgent(name: string) {
  const adapter = new CountedListingStore();
  const backend = `counted-listing-${name}`;
  registerTripleStoreAdapter(backend, async () => adapter);
  const observers = new Set<(event: GraphSetMutationEvent) => void>();
  const agent = await createAgent(name, {
    // No revalidation falls due during the test: every listing it counts was caused by a write.
    storeConfig: {
      backend, options: { managedByDkg: true },
      graphSetIndex: { revalidateMs: 3_600_000, onMutation: (event) => observers.forEach((observe) => observe(event)) },
    },
  });
  await registerGraph(agent, name);
  const queue = new TripleStoreAsyncLiftPublisher(agent.store, {
    knowledgeAssetVmPublishHandler: {
      preflight: ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
      execute: async ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
    },
  });
  await agent.store.listGraphs();
  /** Resolves when a finished write that named its graphs has made this listing wrong, and rejects if none does. */
  const namedWriteOvertakes = (listed: readonly string[]) => new Promise<void>((resolve, reject) => {
    const observe = (event: GraphSetMutationEvent) => {
      if (event.type === 'graph-set-revalidated' || event.source === 'revalidate') return;
      if (listed.includes(event.graph) === (event.type === 'graph-added')) return;
      done();
      resolve();
    };
    const timer = setTimeout(() => { done(); reject(new Error('no write overtook the listing')); }, OVERTAKE_WAIT_MS);
    const done = () => { clearTimeout(timer); observers.delete(observe); };
    observers.add(observe);
  });
  return { adapter, agent, queue, namedWriteOvertakes };
}

async function share(agent: DKGAgent, name: string): Promise<void> {
  await writeDraft(agent, name, [{ subject: `urn:listing:${name}`, predicate: 'http://schema.org/name', object: `"${name}"` }]);
  await shareReady(agent, name);
}

async function publish(agent: DKGAgent, queue: TripleStoreAsyncLiftPublisher, name: string): Promise<void> {
  const { processed } = await processIntent(queue, await agent.resolveFinalizedAssertionVmPublishIntent(CG_ID, name));
  expect(processed?.status).toBe('finalized');
}

describe('full graph listings of a share and a publish on a store the node manages', () => {
  it('causes none, alone or next to other shares', async () => {
    const { adapter, agent, queue } = await managedAgent('GraphListingsQuiet');
    const seeded = adapter.listings;
    await share(agent, 'alone');
    expect(await agent.store.listGraphs()).toEqual(await adapter.held());
    await publish(agent, queue, 'alone');
    expect(await agent.store.listGraphs()).toEqual(await adapter.held());
    await Promise.all(['one', 'two', 'three'].map((name) => share(agent, name)));
    await Promise.all([publish(agent, queue, 'one'), share(agent, 'four'), share(agent, 'five')]);
    expect(await agent.store.listGraphs()).toEqual(await adapter.held());
    expect(adapter.listings - seeded).toBe(0);
  }, 120_000);

  it('does not repeat a listing that a share and a publish overtake', async () => {
    const { adapter, agent, queue, namedWriteOvertakes } = await managedAgent('GraphListingsOvertaken');
    await share(agent, 'published');
    // A write that names no graph asks for one listing. That one reads the store, and answers once another write made it wrong.
    await agent.store.update!('INSERT DATA { GRAPH <urn:listing:opaque> { <urn:s> <urn:p> "v" } }');
    const before = adapter.listings;
    adapter.holdNext = namedWriteOvertakes;
    const reading = agent.store.listGraphs();
    await Promise.all([reading, share(agent, 'overtaking'), publish(agent, queue, 'published')]);
    expect(adapter.listings - before).toBe(1);
    expect(await agent.store.listGraphs()).toEqual(await adapter.held());
    expect(adapter.listings - before).toBe(1);
  }, 120_000);
});
