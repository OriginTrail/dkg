// SPDX-License-Identifier: Apache-2.0
/** Which queued publishes the pattern counts as unfinished, over jobs that the queue itself has written. */
import { afterEach, describe, expect, it } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { KA_VM_BROADCAST_TX, KA_VM_INCLUSION, KA_VM_VALIDATION, kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { CONTROL_FAILURE_CODE, DEFAULT_CONTROL_GRAPH_URI, jobSubject, literal } from '../src/async-lift-control-plane.js';
import { remainsOfShare } from '../src/expired-share.js';
import { TripleStoreAsyncLiftPublisher } from '../src/index.js';
import { unfinishedPublishPattern } from '../src/unfinished-publish-pattern.js';

type Queue = TripleStoreAsyncLiftPublisher;
type State = 'claimed' | 'validated' | 'broadcast' | 'included';

describe('the pattern for an unfinished publish', () => {
  const stores: OxigraphStore[] = [];
  afterEach(async () => { await Promise.all(stores.splice(0).map(store => store.close())); });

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
    const store = new OxigraphStore();
    stores.push(store);
    const queue = new TripleStoreAsyncLiftPublisher(store, { knowledgeAssetVmPublishHandler: {
      preflight: async () => { throw Object.assign(new Error('the share has changed'), { code: 'PUBLISH_INTENT_STALE' }); },
      execute: async () => { throw new Error('nothing may be sent'); },
    } });
    const request = { ...kaVmPublishRequest({ shareOperationId: 'the-share' }), agentAddress: '0x1111111111111111111111111111111111111111' };
    const id = await queue.enqueueKnowledgeAssetVmPublish(request);
    await arrange(queue, id);
    const job = (await queue.getStatus(id))!;
    expect(`${job.status} ${'failure' in job && job.failure ? job.failure.code : ''}`.trim()).toContain(state);

    const holds = async (shareOperationId: string) => {
      const result = await store.query(`ASK { ${unfinishedPublishPattern(literal(shareOperationId), 'Test')} }`);
      return result.type === 'boolean' && result.value;
    };
    expect(await holds('the-share')).toBe(unfinished);
    expect(await holds('another-share')).toBe(false);
    // The rule for one asset by its name gives the same answer.
    expect(await remainsOfShare(store, {
      contextGraphId: request.contextGraphId, name: request.name, agentAddress: request.agentAddress, kaUal: request.kaUal!, sharedMemoryGraph: 'urn:none',
    })).toBe(unfinished ? 'in-use' : 'nothing');
  });

  it('counts no job that is done', async () => {
    const store = new OxigraphStore();
    stores.push(store);
    const queue = new TripleStoreAsyncLiftPublisher(store);
    const id = await queue.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ shareOperationId: 'the-share' }));
    await goTo(queue, id, 'validated');
    await queue.update(id, 'finalized', { finalization: { mode: 'local' } });

    expect(await store.query(`ASK { ${unfinishedPublishPattern('"the-share"', 'Test')} }`)).toEqual({ type: 'boolean', value: false });
    expect(await store.query(`ASK { GRAPH <${DEFAULT_CONTROL_GRAPH_URI}> { <${jobSubject(id)}> <${CONTROL_FAILURE_CODE}> ?code } }`))
      .toEqual({ type: 'boolean', value: false });
  });
});
