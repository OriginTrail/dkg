/**
 * A capture sent again is a new asset. The route may invite a resend only while nothing of the capture's content has
 * been written, whatever kind of failure it was; `publishAsync` tells it when the writing begins. Here the route runs
 * the agent's own `publishAsync` and the real publish queue, with a failure at one step at a time.
 */
import { EventEmitter } from 'node:events';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { DKGAgent } from '@origintrail-official/dkg-agent';
import { RpcRequestGovernorQueueFullError } from '@origintrail-official/dkg-chain';
import { TripleStoreAsyncLiftPublisher } from '@origintrail-official/dkg-publisher';
import { ChangelogStore, OxigraphStore, StoreOperationTimeoutError, StoreSchedulerBusyError, type TripleStore } from '@origintrail-official/dkg-storage';
import { kaVmPublishRequest } from '../../../scripts/testing/ka-vm-publish.js';
import { createRequestActor, type RequestContext } from '../src/daemon/routes/context.js';
import { handleEpcisRoutes } from '../src/daemon/routes/epcis.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

const AUTHOR = '0x1111111111111111111111111111111111111111';
const DOCUMENT = {
  '@context': { '@vocab': 'https://gs1.github.io/EPCIS/', type: '@type', id: '@id', eventID: '@id' },
  type: 'EPCISDocument', schemaVersion: '2.0', creationDate: '2024-03-01T08:00:00Z',
  epcisBody: { eventList: [{ eventID: 'urn:uuid:one', type: 'ObjectEvent', eventTime: '2024-03-01T08:00:00.000Z',
    eventTimeZoneOffset: '+00:00', epcList: ['urn:epc:id:sgtin:4012345.011111.1001'], action: 'ADD' }] },
};

type Step = 'graphLookup' | 'draft' | 'contentWrite' | 'finalize' | 'share' | 'jobWrite' | 'afterJobWrite';

/** Capture through the route with `failure` thrown at `step`; also returns the publish jobs that were stored. */
async function captureFailingAt(step: Step, failure: Error) {
  const at = <T>(here: Step, value: T) => async () => { if (step === here) throw failure; return value; };
  const inner = new OxigraphStore();
  let jobWritten = false;
  const writeRecord = inner.replaceSubjectAndInsert!.bind(inner);
  inner.replaceSubjectAndInsert = async (...args: Parameters<typeof writeRecord>) => {
    if (step === 'jobWrite') throw failure;
    await writeRecord(...args);
    jobWritten = true;
  };
  const hasGraph = inner.hasGraph.bind(inner);
  inner.hasGraph = async (...args: Parameters<typeof hasGraph>) => {
    // The change log looks for the job's graph once the job is stored.
    if (step === 'afterJobWrite' && jobWritten) throw failure;
    return hasGraph(...args);
  };
  const store: TripleStore = step === 'afterJobWrite' ? new ChangelogStore(inner) : inner;
  const agent = Object.create(DKGAgent.prototype);
  const fakes = {
    config: {}, store, localAgents: new Map(), defaultAgentAddress: AUTHOR, publicSnapshotStore: undefined,
    node: { peerId: { toString: () => 'peer' } },
    chain: { isV10Ready: () => true, getEvmChainId: async () => 31337n, getKnowledgeAssetsLifecycleAddress: async () => AUTHOR },
    publisher: {
      publisherFallbackAuthorAddress: async () => AUTHOR,
      assertionCreate: at('draft', 'urn:test:draft'), assertionWrite: at('contentWrite', undefined),
      assertionWritePrivate: at('contentWrite', undefined), assertionPromote: at('share', { shareOperationId: 'share-1' }),
    },
    contextGraphExists: at('graphLookup', true), assertionFinalize: at('finalize', undefined),
    admitConfirmedCatalogPublicationV1: () => {}, getDefaultAgentAddress: () => AUTHOR,
    resolveWorkspaceGossipSigningAgent: async () => undefined, buildCuratorAckConfirmer: async () => undefined,
    afterDurableSwmPromotionV1: async () => {},
    resolveFinalizedAssertionVmPublishIntent: async (contextGraphId: string, name: string) => kaVmPublishRequest({ contextGraphId, name }),
  };
  for (const [key, value] of Object.entries(fakes)) Object.defineProperty(agent, key, { value, configurable: true });

  const req = Readable.from([Buffer.from(JSON.stringify({ epcisDocument: DOCUMENT, contextGraphId: 'team' }))]);
  Object.assign(req, { method: 'POST', url: '/api/epcis/capture', headers: {} });
  const res = Object.assign(new EventEmitter(), {
    statusCode: 0, headers: {} as Record<string, string>, body: '', writableEnded: false,
    writeHead(status: number, headers: Record<string, string>) { this.statusCode = status; this.headers = headers; return this; },
    end(body?: string) { this.body = body ?? ''; this.writableEnded = true; return this; },
  });
  const authentication = requestAuthentication({ kind: 'agent', agentAddress: AUTHOR, token: 'token' });
  await handleEpcisRoutes({
    req, res, agent, authentication, actor: createRequestActor(authentication, AUTHOR), requestAgentAddress: AUTHOR,
    config: {}, path: '/api/epcis/capture', url: new URL('http://127.0.0.1/api/epcis/capture'),
    publisherState: { availability: { available: true } },
  } as unknown as RequestContext);

  const jobs = await new TripleStoreAsyncLiftPublisher(inner).list();
  await inner.close();
  return { status: res.statusCode, retryAfter: res.headers['Retry-After'], body: JSON.parse(res.body) as Record<string, unknown>, jobs };
}

const FAILURES = [
  ['a busy store', new StoreSchedulerBusyError('queue_full', 'normal', 'insert')],
  ['a time limit of the store', new StoreOperationTimeoutError({ backend: 'sparql-http', operation: 'insert' })],
] as const;

describe.each(FAILURES)('EPCIS capture stopped by %s', (_case, failure) => {
  it.each(['graphLookup', 'draft'] as const)('before the content is written (%s), can be sent again', async (step) => {
    const answer = await captureFailingAt(step, failure);

    expect(answer.status).toBe(503);
    expect(answer.body).toEqual({ error: 'EnqueueFailed', message: failure.message, retryable: true });
    expect(answer.retryAfter).toBe('1');
    expect(answer.jobs).toEqual([]);
  });

  it.each([
    ['contentWrite', 0], ['share', 0], ['jobWrite', 0], ['afterJobWrite', 1],
  ] as const)('from the content write on (%s), may have been stored', async (step, storedJobs) => {
    const answer = await captureFailingAt(step, failure);

    expect(answer.status).toBe(503);
    expect(answer.body).toMatchObject({ error: 'EnqueueFailed', retryable: false });
    expect(answer.body['message']).toContain(`${failure.message}. The capture may have been stored`);
    expect(answer.retryAfter).toBeUndefined();
    expect(answer.jobs).toHaveLength(storedJobs);
  });
});

describe('EPCIS capture stopped by a full chain queue', () => {
  it('can be sent again while nothing of the content is written', async () => {
    const failure = new RpcRequestGovernorQueueFullError(10);
    const answer = await captureFailingAt('graphLookup', failure);

    expect(answer.body).toEqual({ error: 'EnqueueFailed', message: failure.message, retryable: true });
    expect(answer.retryAfter).toBe('1');
  });

  it('may have been stored once the content is written', async () => {
    const answer = await captureFailingAt('finalize', new RpcRequestGovernorQueueFullError(10));

    expect(answer.body).toMatchObject({ retryable: false });
    expect(answer.body['message']).toContain('may have been stored');
  });
});
