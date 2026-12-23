import { describe, it, expect } from 'vitest';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { OxigraphStore, registerTripleStoreAdapter } from '@origintrail-official/dkg-storage';
import {
  CG_ID, createAgent, processIntent, registerGraph, shareReady, sleep, writeDraft,
  type DKGAgent,
} from './_helpers/memory-layers.js';

/** A store the node manages, whose full graph listing is counted and can be made slower than writes. */
class CountedListingStore extends OxigraphStore {
  listings = 0;
  writes = 0;
  /** How many writes finish before a listing answers, unless they stop for `WRITE_WAIT_MS`. */
  overtakenBy = 0;

  override async listGraphs(...args: Parameters<OxigraphStore['listGraphs']>): Promise<string[]> {
    this.listings++;
    const graphs = await super.listGraphs(...args);
    const target = this.writes + this.overtakenBy;
    for (let waited = 0; this.writes < target && waited < WRITE_WAIT_MS; waited += 5) await sleep(5);
    return graphs;
  }

  /** What the store holds now, read past the index and the count. */
  async held(): Promise<string[]> { return (await super.listGraphs()).sort(); }
}

const WRITE_WAIT_MS = 2_000;
const WRITES = [
  'insert', 'delete', 'deleteByPattern', 'deleteByPatternWithoutCount', 'deleteBySubjectPrefix', 'dropGraph', 'update',
  'replaceGraph', 'replaceSubject', 'replaceSubjectAndInsert', 'replaceGraphAndSubject', 'replaceAssetGroup',
] as const;
for (const name of WRITES) {
  const write = OxigraphStore.prototype[name] as ((...args: unknown[]) => Promise<unknown>) | undefined;
  if (!write) continue;
  Object.defineProperty(CountedListingStore.prototype, name, {
    async value(this: CountedListingStore, ...args: unknown[]) {
      const result = await write.apply(this, args);
      this.writes++;
      return result;
    },
  });
}

async function managedAgent(name: string) {
  const adapter = new CountedListingStore();
  const backend = `counted-listing-${name}`;
  registerTripleStoreAdapter(backend, async () => adapter);
  const agent = await createAgent(name, {
    // No revalidation falls due during the test: every listing it counts was caused by a write.
    storeConfig: { backend, options: { managedByDkg: true }, graphSetIndex: { revalidateMs: 3_600_000 } },
  });
  await registerGraph(agent, name);
  const queue = new TripleStoreAsyncLiftPublisher(agent.store, {
    knowledgeAssetVmPublishHandler: {
      preflight: ({ request }) => agent.preflightQueuedKnowledgeAssetVmPublishExecution(request),
      execute: async ({ request, publishOptions }) => agent.publishQueuedKnowledgeAssetVmPublish(request, publishOptions),
    },
  });
  await agent.store.listGraphs();
  return { adapter, agent, queue };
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
    const { adapter, agent, queue } = await managedAgent('GraphListingsOvertaken');
    await share(agent, 'published');
    // A write that names no graph asks for one listing, which answers only after other writes finished.
    await agent.store.update!('INSERT DATA { GRAPH <urn:listing:opaque> { <urn:s> <urn:p> "v" } }');
    const before = adapter.listings;
    adapter.overtakenBy = 5;
    const reading = agent.store.listGraphs();
    await Promise.all([share(agent, 'overtaking'), publish(agent, queue, 'published')]);
    await reading;
    adapter.overtakenBy = 0;
    expect(adapter.listings - before).toBe(1);
    expect(await agent.store.listGraphs()).toEqual(await adapter.held());
    expect(adapter.listings - before).toBe(1);
  }, 120_000);
});
