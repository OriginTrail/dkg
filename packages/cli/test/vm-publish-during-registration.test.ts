import { createServer } from 'node:http';
import { describe, it, expect, vi } from 'vitest';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { createKnowledgeAssetVmPublishHandler } from '../src/daemon/lifecycle.js';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import { handleKnowledgeAssetsRoutes } from '../src/daemon/routes/knowledge-assets.js';
import { firstPublishGraph, type RegistrationEnd } from '../../agent/test/_helpers/first-publish-graph.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

/** A real agent, queue and routes. Only the transactions are replaced. */
async function daemon(label: string) {
  const graph = await firstPublishGraph(DKGAgent, label, ['first', 'late-queued', 'late-direct']);
  const { node, id, owner } = graph;
  const clock = { now: Date.now() };
  const queue = new TripleStoreAsyncLiftPublisher(node.store, {
    now: () => clock.now,
    retryJitterRatio: 0,
    publicSnapshotStore: node.publicSnapshotStore,
    knowledgeAssetVmPublishHandler: createKnowledgeAssetVmPublishHandler(node),
  });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    const context = {
      req, res, url, path: url.pathname, agent: node, publisherControl: queue, config: {},
      requestAgentAddress: owner, authentication: requestAuthentication({ kind: 'nodeOperator' }),
      emitMemoryGraphChanged: () => {}, emitNotification: () => {}, dashDb: { insertNotification: () => 1 },
    } as any;
    await (url.pathname.startsWith('/api/context-graph/') ? handleContextGraphRoutes : handleKnowledgeAssetsRoutes)(context);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as { port: number };
  const post = async (path: string, body: unknown) => {
    const response = await fetch(`http://127.0.0.1:${port}${path}`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() as any };
  };
  return {
    ...graph, clock, queue,
    enqueue: async (name: string) => queue.enqueueKnowledgeAssetVmPublish(
      await node.resolveFinalizedAssertionVmPublishIntent(id, name, { agentAddress: owner }),
      { admittedByAgentAddress: owner },
    ),
    /** One of the queue's two wallets takes a job. */
    take: (wallet: '11' | '33' = '11') => queue.processNext(`0x${wallet.repeat(20)}`),
    direct: (name: string) => post(`/api/knowledge-assets/${name}/vm/publish`, { contextGraphId: id }),
    register: () => post('/api/context-graph/register', { id }),
    close: () => new Promise((resolve) => server.close(resolve)),
  };
}

/** Registering a graph takes some seconds. Until then every publish into it has to wait for that one registration. */
describe('a job and a direct publish that arrive while the graph\'s registration is out', () => {
  let graphs = 0;
  const starters = ['job', 'direct publish', 'register route'] as const;
  const ends: RegistrationEnd[] = ['success', 'no funds', 'unknown'];

  it.each(starters.flatMap((starter) => ends.map((end) => [starter, end] as const)))(
    'started by: %s, end of the transaction: %s',
    async (starter, end) => {
      const d = await daemon(`during-${++graphs}`);
      try {
        if (starter === 'job') await d.enqueue('first');
        const first = starter === 'job' ? d.take('33') : starter === 'direct publish' ? d.direct('first') : d.register();
        await d.transactionIsOut();
        const jobId = await d.enqueue('late-queued');
        const late = [d.take(), d.direct('late-direct')] as const;
        await d.met(2);
        d.next.later = end;
        d.end(end);
        await first;
        await late[0];
        const direct = await late[1];
        const job = await d.queue.getStatus(jobId);

        if (end === 'success') {
          expect(job).toMatchObject({ status: 'finalized' });
          expect(direct).toMatchObject({ status: 200, body: { status: 'confirmed' } });
          expect(d.registrations).toEqual(['success']);
          expect(d.published).toHaveLength(starter === 'register route' ? 2 : 3);
        } else if (end === 'no funds') {
          expect(job).toMatchObject({
            status: 'failed', failure: { code: 'insufficient_funds' }, timestamps: { nextRetryAt: d.clock.now + 30_000 },
          });
          expect(direct).toMatchObject({ status: 400, body: { error: expect.stringContaining('insufficient funds') } });
          expect(d.published).toEqual([]);

          // After a top-up the job goes through by itself.
          d.next.later = 'success';
          d.clock.now += 30_000;
          await d.take();
          if (starter === 'job') await d.take();
          expect(await d.queue.getStatus(jobId)).toMatchObject({ status: 'finalized' });
          expect(d.registrations.filter((sent) => sent === 'success')).toHaveLength(1);
        } else {
          // The transaction may still be mined, so nobody sends another one.
          const waiting = { status: 'failed', failure: {
            code: 'workspace_unavailable', failedFromState: 'validated', retryable: true,
            message: expect.stringContaining('The context graph is being registered on chain, and the result is not known yet.'),
          } };
          expect(job).toMatchObject(waiting);
          expect(direct.status).toBe(400);
          for (let attempt = 0; attempt < 3; attempt += 1) {
            d.clock.now += 60_000;
            await d.take();
            if (starter === 'job') await d.take();
          }
          expect(await d.queue.getStatus(jobId)).toMatchObject({ ...waiting, retries: { retryCount: 3 } });
          expect(d.registrations).toEqual(['unknown']);
          expect(d.published).toEqual([]);

          await d.mine();
          d.clock.now += 60_000;
          await d.take();
          if (starter === 'job') await d.take();
          expect(await d.queue.getStatus(jobId)).toMatchObject({ status: 'finalized' });
          expect(d.registrations).toEqual(['unknown']);
        }
      } finally {
        await d.close();
      }
    },
  );

  it.each(starters)('taken after the id is stored and before the registration is over, started by: %s', async (starter) => {
    const d = await daemon(`stored-${++graphs}`);
    try {
      if (starter === 'job') await d.enqueue('first');
      const first = starter === 'job' ? d.take('33') : starter === 'direct publish' ? d.direct('first') : d.register();
      await d.transactionIsOut();
      // The registration stores the graph's id and flushes the store. Hold it there: its last writes are still to come.
      const flush = d.node.store.flush?.bind(d.node.store);
      const idIsStored = Promise.withResolvers<void>();
      const goOn = Promise.withResolvers<void>();
      d.node.store.flush = async () => {
        d.node.store.flush = flush;
        idIsStored.resolve();
        await goOn.promise;
        await flush?.();
      };
      const encryption = vi.spyOn(d.node, '_resolveInlineEncryption');
      const jobId = await d.enqueue('late-queued');
      d.end('success');
      await idIsStored.promise;
      const late = d.take();
      await vi.waitFor(() => expect(encryption.mock.settledResults[0]?.type).toBe('rejected'));
      goOn.resolve();
      await Promise.all([first, late]);

      expect(await d.queue.getStatus(jobId)).toMatchObject({ status: 'finalized' });
      expect(d.registrations).toEqual(['success']);
      expect(d.published).toEqual(starter === 'register route' ? ['1'] : ['1', '1']);
    } finally {
      await d.close();
    }
  });
});
