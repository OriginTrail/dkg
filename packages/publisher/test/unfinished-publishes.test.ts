// SPDX-License-Identifier: Apache-2.0
/** Which queued publishes count as unfinished, over jobs that the queue itself has written. On Oxigraph, and in the Blazegraph lane there. */
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  BlazegraphNamespaceManager, BlazegraphStore, OxigraphStore, blazegraphNamespaceApiUrlFromSparqlEndpoint, type TripleStore,
} from '@origintrail-official/dkg-storage';
import { KA_VM_BROADCAST_TX, KA_VM_INCLUSION, KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { CONTROL_FAILURE_CODE, DEFAULT_CONTROL_GRAPH_URI, jobSubject } from '../src/async-lift-control-plane.js';
import { remainsOfShare } from '../src/expired-share.js';
import { TripleStoreAsyncLiftPublisher } from '../src/index.js';
import { readUnfinishedPublishShares } from '../src/unfinished-publishes.js';

type Queue = TripleStoreAsyncLiftPublisher;
type State = 'claimed' | 'validated' | 'broadcast' | 'included';

/** Oxigraph; in the Blazegraph lane a namespace of its own there, gone after the test. */
async function openStore(cleanups: Array<() => Promise<unknown>>): Promise<TripleStore> {
  const url = process.env['BLAZEGRAPH_TEST_URL'];
  if (process.env['DKG_REQUIRE_BLAZEGRAPH'] === '1' && !url) throw new Error('Blazegraph endpoint required');
  let store: TripleStore;
  if (url) {
    const manager = new BlazegraphNamespaceManager({ namespaceApiUrl: blazegraphNamespaceApiUrlFromSparqlEndpoint(url) });
    const handles = await manager.acquireMany([`open-publish-${randomUUID()}`]);
    cleanups.push(() => manager.disposeAll(handles));
    store = new BlazegraphStore(handles[0]!.sparqlUrl);
  } else store = new OxigraphStore();
  cleanups.push(() => store.close());
  return store;
}

describe('the queued publishes that are not finished', () => {
  const cleanups: Array<() => Promise<unknown>> = [];
  afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

  const goTo = async (queue: Queue, id: string, state: State) => {
    await queue.claimNext('wallet-1');
    if (state === 'claimed') return;
    await queue.update(id, 'validated', { validation: KA_VM_VALIDATION });
    if (state === 'validated') return;
    await queue.update(id, 'broadcast', { broadcast: KA_VM_BROADCAST_TX });
    if (state === 'broadcast') return;
    await queue.update(id, 'included', { broadcast: KA_VM_BROADCAST_TX, inclusion: KA_VM_INCLUSION });
  };
  const failAt = (state: State, message: string) => async (queue: Queue, id: string) => {
    await goTo(queue, id, state);
    await queue.recordPublishFailure(id, { error: new Error(message), failedFromState: state, errorPayloadRef: 'urn:error' });
  };

  it.each<[string, (queue: Queue, id: string) => Promise<unknown>, boolean, string]>([
    ['waits for its turn', async () => {}, true, 'accepted'],
    ['is claimed', (queue, id) => goTo(queue, id, 'claimed'), true, 'claimed'],
    ['is validated', (queue, id) => goTo(queue, id, 'validated'), true, 'validated'],
    ['has sent its transaction', (queue, id) => goTo(queue, id, 'broadcast'), true, 'broadcast'],
    ['is in a block', (queue, id) => goTo(queue, id, 'included'), true, 'included'],
    ['failed, and its transaction is unaccounted for', failAt('included', 'on-chain confirmation mismatch'), true, 'failed confirmation_mismatch'],
    ['failed for want of funds, and is tried again', failAt('broadcast', 'insufficient funds for gas'), true, 'failed insufficient_funds'],
    ['failed, and its transaction had no effect', failAt('broadcast', 'execution reverted'), false, 'failed tx_reverted'],
    ['failed before it sent anything', queue => queue.processNext('wallet-1'), false, 'failed publish_intent_stale'],
  ])('%s', async (_what, arrange, unfinished, state) => {
    const store = await openStore(cleanups);
    const queue = new TripleStoreAsyncLiftPublisher(store, { knowledgeAssetVmPublishHandler: {
      preflight: async () => { throw Object.assign(new Error('the share has changed'), { code: 'PUBLISH_INTENT_STALE' }); },
      execute: async () => { throw new Error('nothing may be sent'); },
    } });
    const request = { ...kaVmPublishRequest({ shareOperationId: 'the-share' }), agentAddress: '0x1111111111111111111111111111111111111111' };
    const id = await queue.enqueueKnowledgeAssetVmPublish(request);
    await arrange(queue, id);
    const job = (await queue.getStatus(id))!;
    expect(`${job.status} ${'failure' in job && job.failure ? job.failure.code : ''}`.trim()).toContain(state);

    const expected = unfinished ? ['the-share'] : [];
    expect(await readUnfinishedPublishShares(store, 'test')).toEqual(expected);
    expect(await readUnfinishedPublishShares(store, 'test', ['the-share', 'another-share'])).toEqual(expected);
    expect(await readUnfinishedPublishShares(store, 'test', ['another-share'])).toEqual([]);
    // The rule for one asset by its name gives the same answer.
    expect(await remainsOfShare(store, {
      contextGraphId: request.contextGraphId, name: request.name, agentAddress: request.agentAddress, kaUal: request.kaUal!, sharedMemoryGraph: 'urn:none',
    })).toBe(unfinished ? 'in-use' : 'nothing');
  });

  it('counts no job that is done', async () => {
    const store = await openStore(cleanups);
    const queue = new TripleStoreAsyncLiftPublisher(store);
    const id = await queue.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ shareOperationId: 'the-share' }));
    await goTo(queue, id, 'validated');
    await queue.update(id, 'finalized', { finalization: { mode: 'local' } });

    expect(await readUnfinishedPublishShares(store, 'test')).toEqual([]);
    expect(await store.query(`ASK { GRAPH <${DEFAULT_CONTROL_GRAPH_URI}> { <${jobSubject(id)}> <${CONTROL_FAILURE_CODE}> ?code } }`))
      .toEqual({ type: 'boolean', value: false });
  });

  it('names each share once, whatever its name is made of, and asks nothing about no share', async () => {
    const store = await openStore(cleanups);
    const queue = new TripleStoreAsyncLiftPublisher(store);
    const odd = 'a "quoted" \\ share\nwith two lines';
    for (const [name, shareOperationId] of [['one', odd], ['two', odd], ['three', 'plain']] as const) {
      await queue.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name, shareOperationId }));
    }

    expect((await readUnfinishedPublishShares(store, 'test')).sort()).toEqual([odd, 'plain'].sort());
    expect(await readUnfinishedPublishShares(store, 'test', [odd])).toEqual([odd]);
    const query = vi.spyOn(store, 'query');
    expect(await readUnfinishedPublishShares(store, 'test', [])).toEqual([]);
    expect(query).not.toHaveBeenCalled();
  });
});
