import { describe, it, expect } from 'vitest';
import { DKGAgent } from '@origintrail-official/dkg-agent';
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

  it('leaves the primary wallet to the next job when it lacks only the TRAC for the registration deposit', async () => {
    const store = new OxigraphStore();
    await stageKnowledgeAssetShareSnapshot({ store });
    const agent = {
      async publishQueuedKnowledgeAssetVmPublish(request: { name: string }) {
        if (request.name === 'unregistered') {
          throw Object.assign(new Error('context graph not registered on-chain'), { code: 'CG_NOT_REGISTERED' });
        }
        return completeResult();
      },
      async ensureRegisteredForPublish() {
        throw Object.defineProperties(
          Object.assign(new Error('insufficient funds, TRAC is missing'), { code: 'INSUFFICIENT_FUNDS' }),
          { refusedWalletAddress: { value: PRIMARY_WALLET }, refusedForDeposit: { value: true } },
        );
      },
    } as any;
    const publisher = new TripleStoreAsyncLiftPublisher(store, {
      now: () => 1_000,
      knowledgeAssetVmPublishHandler: { ...createKnowledgeAssetVmPublishHandler(agent), preflight: async () => {} },
    });
    const refused = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'unregistered' }));
    expect(await publisher.processNext(PRIMARY_WALLET)).toMatchObject({
      jobId: refused,
      status: 'failed',
      failure: { code: 'insufficient_funds', message: expect.stringContaining('TRAC is missing') },
      timestamps: { nextRetryAt: 31_000 },
    });
    const next = await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name: 'registered' }));
    expect(await publisher.processNext(PRIMARY_WALLET)).toMatchObject({ jobId: next, status: 'finalized' });
  });

  /** Three jobs, three funded queue wallets and a short primary wallet, over the agent's own way to share a registration. */
  async function threeWaitingJobs() {
    const store = new OxigraphStore();
    await stageKnowledgeAssetShareSnapshot({ store });
    const clock = { now: 1_000 };
    const node = { funded: false, onChainId: null as string | null, registrations: 0 };
    const inFlight = new Set<string>();
    const agent = {
      contextGraphRegistrationsInFlight: inFlight,
      getContextGraphOnChainId: async () => node.onChainId,
      getStoredContextGraphRegistrationOptions: async () => ({}),
      async registerContextGraph(id: string) {
        if (inFlight.has(id)) throw new Error(`Context graph "${id}" registration is already in flight`);
        inFlight.add(id);
        node.registrations += 1;
        try {
          await new Promise((resolve) => setTimeout(resolve, 100));
          if (!node.funded) {
            throw Object.defineProperty(
              Object.assign(new Error('insufficient funds for gas * price + value'), { code: 'INSUFFICIENT_FUNDS' }),
              'refusedWalletAddress', { value: PRIMARY_WALLET, enumerable: false },
            );
          }
          node.onChainId = '7';
        } finally {
          inFlight.delete(id);
        }
      },
      ensureRegisteredForPublish: DKGAgent.prototype.ensureRegisteredForPublish,
      async publishQueuedKnowledgeAssetVmPublish() {
        if (!node.onChainId) throw Object.assign(new Error('context graph not registered on-chain'), { code: 'CG_NOT_REGISTERED' });
        return completeResult();
      },
    } as any;
    const publisher = new TripleStoreAsyncLiftPublisher(store, {
      now: () => clock.now,
      knowledgeAssetVmPublishHandler: { ...createKnowledgeAssetVmPublishHandler(agent), preflight: async () => {} },
    });
    const jobs: string[] = [];
    for (const name of ['a', 'b', 'c']) jobs.push(await publisher.enqueueKnowledgeAssetVmPublish(kaVmPublishRequest({ name })));
    const wallets = ['33', '44', '55'].map((byte) => `0x${byte.repeat(20)}`);
    return {
      clock, node,
      states: () => Promise.all(jobs.map((job) => publisher.getStatus(job))),
      /** Every wallet takes a job at the same moment. */
      round: () => Promise.all(wallets.map((wallet) => publisher.processNext(wallet))),
    };
  }

  it('gives jobs that need the same registration at the same moment one attempt and one next try, and all go through after a top-up', async () => {
    const { clock, node, states, round } = await threeWaitingJobs();
    for (const [index, wait] of [30_000, 60_000, 120_000].entries()) {
      await round();
      const waiting = await states();
      expect(waiting.map((job) => [job?.status, job?.failure?.code, job?.timestamps.nextRetryAt]))
        .toEqual(waiting.map(() => ['failed', 'insufficient_funds', clock.now + wait]));
      expect(node.registrations).toBe(index + 1);
      clock.now += wait;
    }

    node.funded = true;
    await round();
    expect((await states()).map((job) => job?.status)).toEqual(['finalized', 'finalized', 'finalized']);
    expect(node.registrations).toBe(4);
  });
});
