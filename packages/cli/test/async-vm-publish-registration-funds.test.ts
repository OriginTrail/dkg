import { describe, it, expect } from 'vitest';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { createKnowledgeAssetVmPublishHandler } from '../src/daemon/lifecycle.js';
import { kaVmPublishRequest, stageKnowledgeAssetShareSnapshot } from '../../../scripts/testing/ka-vm-publish.js';
import { completeResult } from '../../publisher/test/_helpers/journal-completion.js';

const CLAIMING_WALLET = `0x${'11'.repeat(20)}`;
const PRIMARY_WALLET = `0x${'22'.repeat(20)}`;

/** A registration is paid by the node's primary wallet. Its refusal for funds is no verdict on the wallet that claimed the job. */
describe('a queued publish whose graph cannot be registered for lack of funds', () => {
  it('reaches the queue as the refusal of the named wallet, and the claiming wallet takes the next job', async () => {
    const store = new OxigraphStore();
    await stageKnowledgeAssetShareSnapshot({ store });
    const refusal = Object.defineProperty(
      Object.assign(new Error('insufficient funds for gas * price + value'), { code: 'INSUFFICIENT_FUNDS' }),
      'refusedWalletAddress', { value: PRIMARY_WALLET, enumerable: false },
    );
    const agent = {
      async publishQueuedKnowledgeAssetVmPublish(request: { name: string }) {
        if (request.name === 'unregistered') {
          throw Object.assign(new Error('context graph not registered on-chain'), { code: 'CG_NOT_REGISTERED' });
        }
        return completeResult();
      },
      async ensureRegisteredForPublish() { throw refusal; },
    } as any;
    const now = 1_000;
    const publisher = new TripleStoreAsyncLiftPublisher(store, {
      now: () => now,
      knowledgeAssetVmPublishHandler: { ...createKnowledgeAssetVmPublishHandler(agent), preflight: async () => {} },
    });

    const refused = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'unregistered' }));
    expect(await publisher.processNext(CLAIMING_WALLET)).toMatchObject({
      jobId: refused, status: 'failed', failure: { code: 'insufficient_funds' }, timestamps: { nextRetryAt: now + 30_000 },
    });
    const next = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'registered' }));
    expect(await publisher.processNext(CLAIMING_WALLET)).toMatchObject({ jobId: next, status: 'finalized' });
  });
});
