import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import type { ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { contextGraphDataUri, contextGraphPrivateUri, contextGraphSharedMemoryUri, contextGraphSubGraphPrivateUri, contextGraphSubGraphUri, contextGraphVerifiableMemoryUri } from '@origintrail-official/dkg-core';
import { DKGQueryEngine, type QueryOptions } from '@origintrail-official/dkg-query';
import { OxigraphStore, StoreOperationTimeoutError, StoreSchedulerBusyError, type Quad } from '@origintrail-official/dkg-storage';
import { createPromoteRetryableFailure, SubGraphLookupUnavailableError } from '@origintrail-official/dkg-publisher';
import { handleEpcisRoutes } from '../src/daemon/routes/epcis.js';
import { createRequestActor, type RequestContext, type RequestContextInputFields } from '../src/daemon/routes/context.js';
import { resolveRfc64PublicCatalogActivation, resolveRfc64PublicCatalogActivationChainIdentityV1 } from '../src/config.js';
import { requestAuthentication } from './_helpers/request-authentication.js';

function expectCapturedEvent(content: unknown): void {
  expect(content).toEqual({ private: expect.any(Array) });
  expect(content).toMatchObject({ private: [expect.objectContaining({
    'https://gs1.github.io/EPCIS/epcisBody': [expect.objectContaining({
      'https://gs1.github.io/EPCIS/eventList': [expect.objectContaining({
        '@id': 'urn:uuid:fixture-obj-1',
        '@type': expect.arrayContaining(['https://gs1.github.io/EPCIS/ObjectEvent']),
        'http://dkg.io/ontology/epcisEventType': [{ '@id': 'https://gs1.github.io/EPCIS/ObjectEvent' }],
      })],
    })],
  })] });
  expect(JSON.stringify(content)).not.toContain('"@context"');
}

const VALID_OBJECT_EVENT_DOC = {
  '@context': {
    '@vocab': 'https://gs1.github.io/EPCIS/',
    epcis: 'https://gs1.github.io/EPCIS/',
    cbv: 'https://ref.gs1.org/cbv/',
    type: '@type',
    id: '@id',
    eventID: '@id',
  },
  type: 'EPCISDocument',
  schemaVersion: '2.0',
  creationDate: '2024-03-01T08:00:00Z',
  epcisBody: {
    eventList: [
      {
        eventID: 'urn:uuid:fixture-obj-1',
        type: 'ObjectEvent',
        eventTime: '2024-03-01T08:00:00.000Z',
        eventTimeZoneOffset: '+00:00',
        epcList: ['urn:epc:id:sgtin:4012345.011111.1001'],
        action: 'ADD',
        bizStep: 'https://ref.gs1.org/cbv/BizStep-receiving',
        disposition: 'https://ref.gs1.org/cbv/Disp-in_progress',
        readPoint: { id: 'urn:epc:id:sgln:4012345.00001.0' },
        bizLocation: { id: 'urn:epc:id:sgln:4012345.00001.0' },
      },
    ],
  },
};

function createResponse() {
  const response = Object.assign(new EventEmitter(), {
    statusCode: 0,
    headers: undefined as Record<string, string> | undefined,
    body: '',
    writableEnded: false,
    writeHead(status: number, headers: Record<string, string>) {
      this.statusCode = status;
      this.headers = headers;
      return this;
    },
    end(body?: string) {
      this.body = body ?? '';
      this.writableEnded = true;
      return this;
    },
  });
  return response;
}

function createRequest(body?: unknown): RequestContext['req'] {
  const request = body === undefined
    ? new Readable({ read() { this.push(null); } })
    : Readable.from([Buffer.from(JSON.stringify(body))]);
  Object.assign(request, {
    method: 'POST',
    url: '/api/epcis/capture',
    headers: {},
  });
  return request as RequestContext['req'];
}

function createGetRequest(url: string): RequestContext['req'] {
  const request = new Readable({ read() { this.push(null); } });
  Object.assign(request, {
    method: 'GET',
    url,
    headers: { host: '127.0.0.1' },
  });
  return request as RequestContext['req'];
}

function unavailablePublisherState(
  reason: 'publisher_disabled' | 'publisher_starting' | 'no_publisher_wallets' | 'publisher_startup_failed',
  retryable = reason === 'publisher_starting',
): RequestContext['publisherState'] {
  return {
    runtime: null,
    availability: {
      available: false,
      reason,
      retryable,
      operatorActionRequired: !retryable,
    },
    ...(reason === 'publisher_startup_failed' ? { error: new Error('test startup failure') } : {}),
  } as RequestContext['publisherState'];
}

function readyPublisherState(): RequestContext['publisherState'] {
  return {
    runtime: {
      walletIds: ['0xpublisher'],
      runner: {},
      publisher: {},
      stop: async () => {},
    },
    availability: { available: true },
  } as RequestContext['publisherState'];
}

function createContext(overrides: Partial<RequestContext> = {}): RequestContext {
  const url = new URL('http://127.0.0.1/api/epcis/capture');
  const context: Omit<RequestContextInputFields, 'actor'> = {
    req: createRequest(),
    res: createResponse() as unknown as ServerResponse,
    agent: {
      publishAsync: async () => {
        throw new Error('publishAsync should not be called when publisher runtime is unavailable');
      },
    } as unknown as RequestContext['agent'],
    publisherControl: {} as RequestContext['publisherControl'],
    rfc64PublicCatalog: resolveRfc64PublicCatalogActivation({}, resolveRfc64PublicCatalogActivationChainIdentityV1('otp:20430')),
    publisherState: unavailablePublisherState('publisher_startup_failed'),
    config: {
      epcis: { contextGraphId: 'epcis-test' },
      publisher: { enabled: true },
    } as RequestContext['config'],
    startedAt: 0,
    dashDb: {} as RequestContext['dashDb'],
    opWallets: { adminWallet: { address: '0x0', privateKey: '0x0' }, wallets: [] } as RequestContext['opWallets'],
    network: null as RequestContext['network'],
    tracker: {} as RequestContext['tracker'],
    memoryManager: {} as RequestContext['memoryManager'],
    bridgeAuthToken: undefined,
    nodeVersion: 'test',
    nodeCommit: 'test',
    catchupTracker: {} as RequestContext['catchupTracker'],
    extractionRegistry: {} as RequestContext['extractionRegistry'],
    fileStore: {} as RequestContext['fileStore'],
    extractionStatus: new Map(),
    assertionImportLocks: new Map(),
    vectorStore: {} as RequestContext['vectorStore'],
    embeddingProvider: null,
    validTokens: new Set(),
    apiHost: '127.0.0.1',
    apiPortRef: { value: 0 },
    routePlugins: [],
    admission: {} as RequestContext['admission'],
    url,
    path: url.pathname,
    authentication: requestAuthentication({ kind: 'anonymous' }),
    requestAgentAddress: '0x0',
    ...overrides,
  };
  if (overrides.publisherState === undefined) {
    context.publisherState = context.config.publisher?.enabled
      ? unavailablePublisherState('publisher_startup_failed')
      : unavailablePublisherState('publisher_disabled');
  }
  // This fixture supplies authentication directly instead of dispatching HTTP.
  return { ...context, actor: overrides.actor ?? createRequestActor(context.authentication, () => context.requestAgentAddress) } as RequestContext;
}

function responseBody(ctx: RequestContext): Record<string, unknown> {
  return JSON.parse((ctx.res as unknown as { body: string }).body) as Record<string, unknown>;
}

describe('EPCIS async capture publisher readiness', () => {
  it('returns 503 when publisher config is enabled but the async runtime is not running', async () => {
    const ctx = createContext();

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(503);
    expect(responseBody(ctx)).toMatchObject({
      error: 'PublisherUnavailable',
    });
  });

  it.each([
    {
      reason: 'publisher_starting' as const,
      retryable: true,
      operatorActionRequired: false,
    },
    {
      reason: 'no_publisher_wallets' as const,
      retryable: false,
      operatorActionRequired: true,
    },
  ])('preserves lifecycle $reason details without invoking capture', async (availability) => {
    let publishCalls = 0;
    const ctx = createContext({
      agent: {
        publishAsync: async () => { publishCalls += 1; },
      } as unknown as RequestContext['agent'],
      publisherState: unavailablePublisherState(availability.reason, availability.retryable),
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(503);
    expect(responseBody(ctx)).toMatchObject({
      error: 'PublisherUnavailable',
      ...availability,
    });
    expect(publishCalls).toBe(0);
  });

  it('keeps disabled publisher config mapped to PublisherDisabled', async () => {
    const ctx = createContext({
      config: {
        epcis: { contextGraphId: 'epcis-test' },
        publisher: { enabled: false },
      } as RequestContext['config'],
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(503);
    expect(responseBody(ctx)).toMatchObject({
      error: 'PublisherDisabled',
    });
  });

  async function captureFailingWith(failure: unknown) {
    const ctx = createContext({
      req: createRequest({ epcisDocument: VALID_OBJECT_EVENT_DOC }),
      agent: { publishAsync: async () => { throw failure; } } as unknown as RequestContext['agent'],
      publisherState: readyPublisherState(),
    });
    await handleEpcisRoutes(ctx);
    const { headers } = ctx.res as unknown as { headers?: Record<string, string> };
    return { status: ctx.res.statusCode, retryAfter: headers?.['Retry-After'], body: responseBody(ctx) };
  }

  it.each([
    ['a busy store', new StoreSchedulerBusyError('queue_full', 'normal', 'insert'), '1'],
    ['a store read past its deadline', new StoreOperationTimeoutError({ backend: 'sparql-http', operation: 'query' }), '1'],
    ['a store write that was not started', new StoreOperationTimeoutError({ backend: 'blazegraph', operation: 'insert', outcome: 'not_started' }), '1'],
    ['a sub-graph still being looked up', new SubGraphLookupUnavailableError('epcis-test', 'events'), '30'],
    ['a share prerequisite that could not be read', createPromoteRetryableFailure(new Error('recipient authority unavailable')), '1'],
    ['a graph authority that could not be read', Object.assign(new Error('authority circuit is open'), { code: 'CONTEXT_GRAPH_AUTHORITY_UNAVAILABLE', reason: 'authority-circuit-open' }), '1'],
  ])('says that a capture refused by %s can be sent again', async (_case, failure, retryAfter) => {
    const answer = await captureFailingWith(failure);

    expect(answer.status).toBe(503);
    expect(answer.body).toEqual({ error: 'EnqueueFailed', message: failure.message, retryable: true });
    expect(answer.retryAfter).toBe(retryAfter);
  });

  it.each([
    ['the write of the job itself', 'replaceSubjectAndInsert'],
    ['an earlier write', 'insert'],
  ] as const)('does not invite a resend after a deadline on %s, and says where to look', async (_case, operation) => {
    const failure = new StoreOperationTimeoutError({ backend: 'sparql-http', operation });
    const answer = await captureFailingWith(failure);
    const message = String(answer.body['message']);

    expect(answer.status).toBe(503);
    expect(answer.body).toEqual({ error: 'EnqueueFailed', message, retryable: false });
    expect(answer.retryAfter).toBeUndefined();
    expect(message.startsWith(`${failure.message}. The capture may have been stored`)).toBe(true);
    expect(message).toMatch(/GET \/api\/publisher\/jobs\?contextGraphId=\S+ \(or `dkg publisher jobs --context-graph \S+`\)/);
  });

  it('takes whole web addresses out of the message of a refused capture', async () => {
    const answer = await captureFailingWith(new Error('no answer from https://rpc.example/v2/SECRET-API-KEY, giving up'));

    expect(answer.body['message']).toBe('no answer from [rpc], giving up');
  });

  it('promises no retry for a capture that failed for an unknown reason', async () => {
    const answer = await captureFailingWith(new Error('something broke'));

    expect(answer.status).toBe(503);
    expect(answer.body).toEqual({ error: 'EnqueueFailed', message: 'something broke' });
    expect(answer.retryAfter).toBeUndefined();
  });

  it('stamps the AUTHENTICATED submitter as the admission owner, and the client cannot forge it', async () => {
    // 3825614158 — an EPCIS capture reaches the same async publisher queue as the daemon's
    // knowledge-assets route, and this PR made admission ownership the sole authorization for the
    // by-id force-clear. Without this stamp the agent's own publish path treats an authenticated
    // capture as an internal producer and assigns it to the node's default agent: the submitting
    // agent loses the only manual exit for a held job, and the node owner gains a destructive
    // capability over a job it never enqueued.
    const SUBMITTER = '0x00000000000000000000000000000000000000a7';
    const FORGED = '0x00000000000000000000000000000000000000ff';
    const published: Array<{ opts: any }> = [];
    const ctx = createContext({
      req: createRequest({
        epcisDocument: VALID_OBJECT_EVENT_DOC,
        // The client tries to name a different owner in its own publish options.
        publishOptions: { admittedByAgentAddress: FORGED },
      }),
      requestAgentAddress: SUBMITTER,
      agent: {
        publishAsync: async (_cg: string, _content: unknown, opts: unknown) => {
          published.push({ opts });
          return { captureID: 'capture-owner-1' };
        },
      } as unknown as RequestContext['agent'],
      publisherState: readyPublisherState(),
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(202);
    // The authenticated identity is what lands. The client's value never arrives at all:
    // `handleCaptureAsync` builds publisher opts from a strict allow-list, so the row below is
    // an end-to-end check that a request body cannot choose the owner — NOT proof that the
    // spread ordering defends it. Reversing that ordering leaves this row green (measured), so
    // the ordering is defence in depth only, and the allow-list is the guard.
    expect(published[0]?.opts?.admittedByAgentAddress).toBe(SUBMITTER);
    expect(published[0]?.opts?.admittedByAgentAddress).not.toBe(FORGED);
  });

  it('accepts capture and publishes bare documents as private content without route public wrapping', async () => {
    const published: Array<{ contextGraphId: string; content: unknown; opts: unknown }> = [];
    const ctx = createContext({
      req: createRequest({
        epcisDocument: VALID_OBJECT_EVENT_DOC,
        publishOptions: { accessPolicy: 'allowList', allowedPeers: ['peer-a'] },
      }),
      agent: {
        publishAsync: async (contextGraphId: string, content: unknown, opts: unknown) => {
          published.push({ contextGraphId, content, opts });
          return { captureID: 'capture-route-1' };
        },
      } as unknown as RequestContext['agent'],
      publisherState: readyPublisherState(),
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(202);
    expect(responseBody(ctx)).toMatchObject({
      captureID: 'capture-route-1',
      status: 'accepted',
      eventCount: 1,
    });
    expectCapturedEvent(published[0]?.content);
    expect(published).toEqual([
      {
        contextGraphId: 'epcis-test',
        content: { private: expect.any(Array) },
        // 3825614158 — the authenticated submitter is stamped as the admission owner on every
        // capture, beside the client's publish options.
        opts: { accessPolicy: 'allowList', allowedPeers: ['peer-a'], admittedByAgentAddress: '0x0' },
      },
    ]);
  });

  it('uses per-request contextGraphId and threads subGraphName into publisher opts', async () => {
    const published: Array<{ contextGraphId: string; content: unknown; opts: unknown }> = [];
    const ctx = createContext({
      req: createRequest({
        contextGraphId: 'per-request-cg',
        subGraphName: 'research',
        epcisDocument: VALID_OBJECT_EVENT_DOC,
      }),
      agent: {
        publishAsync: async (contextGraphId: string, content: unknown, opts: unknown) => {
          published.push({ contextGraphId, content, opts });
          return { captureID: 'capture-route-2' };
        },
      } as unknown as RequestContext['agent'],
      publisherState: readyPublisherState(),
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(202);
    expectCapturedEvent(published[0]?.content);
    expect(published).toEqual([
      {
        contextGraphId: 'per-request-cg',
        content: { private: expect.any(Array) },
        opts: { subGraphName: 'research', admittedByAgentAddress: '0x0' },
      },
    ]);
  });

  it('maps oversized RDF literal publishAsync failures to structured 400 responses', async () => {
    const oversized = Object.assign(
      new Error('RDF literal exceeds safe MUTF-8 byte limit'),
      {
        code: 'OVERSIZED_RDF_LITERAL',
        maxBytes: 60_000,
        actualBytes: 60_002,
        predicate: 'http://schema.org/text',
      },
    );
    const ctx = createContext({
      req: createRequest({ epcisDocument: VALID_OBJECT_EVENT_DOC }),
      agent: {
        publishAsync: async () => {
          throw oversized;
        },
      } as unknown as RequestContext['agent'],
      publisherState: readyPublisherState(),
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(400);
    expect(responseBody(ctx)).toMatchObject({
      code: 'OVERSIZED_RDF_LITERAL',
      limitBytes: 60_000,
      actualBytes: 60_002,
      predicate: 'http://schema.org/text',
    });
  });

  it('returns 400 InvalidContent when neither body nor config supplies a contextGraphId', async () => {
    const ctx = createContext({
      req: createRequest({ epcisDocument: VALID_OBJECT_EVENT_DOC }),
      config: {
        epcis: {},
        publisher: { enabled: true },
      } as RequestContext['config'],
      publisherState: readyPublisherState(),
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(400);
    const body = responseBody(ctx);
    expect(body.error).toBe('InvalidContent');
    expect(body.message).toMatch(/contextGraphId/);
    expect(body.message).toMatch(/epcis\.contextGraphId/);
  });

  it('returns 400 InvalidContent for an invalid per-request contextGraphId', async () => {
    const ctx = createContext({
      req: createRequest({
        contextGraphId: 'bad cg with spaces',
        epcisDocument: VALID_OBJECT_EVENT_DOC,
      }),
      publisherState: readyPublisherState(),
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(400);
    const body = responseBody(ctx);
    expect(body.error).toBe('InvalidContent');
    expect(body.message).toMatch(/contextGraphId/);
  });

  it('returns 400 InvalidContent for an invalid subGraphName', async () => {
    const ctx = createContext({
      req: createRequest({
        subGraphName: '_reserved',
        epcisDocument: VALID_OBJECT_EVENT_DOC,
      }),
      publisherState: readyPublisherState(),
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(400);
    const body = responseBody(ctx);
    expect(body.error).toBe('InvalidContent');
    expect(body.message).toMatch(/subGraphName/);
    expect(body.message).toMatch(/reserved/);
  });
});

describe('EPCIS events query route — per-request CG + sub-graph', () => {
  function createGetContext(rawUrl: string, overrides: Partial<RequestContext> = {}): RequestContext {
    const url = new URL(rawUrl, 'http://127.0.0.1');
    const queryCalls: Array<{ sparql: string; opts: unknown }> = [];
    const baseAgent = {
      query: async (sparql: string, opts: unknown) => {
        queryCalls.push({ sparql, opts });
        return { bindings: [] };
      },
    } as unknown as RequestContext['agent'];

    return createContext({
      req: createGetRequest(`${url.pathname}${url.search}`),
      url,
      path: url.pathname,
      agent: baseAgent,
      ...overrides,
    });
  }

  // Capture agent.query SPARQL for assertions. The route plumbs the
  // resolved CG + sub-graph through to the SPARQL builder, so this is
  // the cleanest end-to-end observation point.
  function captureSparql(): { agent: RequestContext['agent']; calls: Array<{ sparql: string; opts: unknown }> } {
    const calls: Array<{ sparql: string; opts: unknown }> = [];
    const agent = {
      resolveContextGraphReadAuthority: async () => ({
        outcome: 'allowed', source: 'registered-chain', reason: 'chain-participant', metadataBootstrap: 'forbidden',
      }),
      query: async (sparql: string, opts: unknown) => {
        calls.push({ sparql, opts });
        return { bindings: [] };
      },
    } as unknown as RequestContext['agent'];
    return { agent, calls };
  }

  it('keeps existing config-only callers working (back-compat: no contextGraphId in query string)', async () => {
    const { agent, calls } = captureSparql();
    const ctx = createGetContext('/api/epcis/events', { agent });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].sparql).toContain('GRAPH <did:dkg:context-graph:epcis-test>');
    // The EPCIS events query references the CG's `<cg>/_private` partition, so
    // the route must opt into private-graph access via `includePrivate`;
    // otherwise the query engine's scope guard rejects it (see #789 follow-up:
    // packages/query/test/scoped-private-graph.test.ts).
    expect(calls[0].opts).toEqual({ contextGraphId: 'epcis-test', includePrivate: 'root-graph' });
  });

  it('per-request contextGraphId overrides config and reaches the SPARQL builder', async () => {
    const { agent, calls } = captureSparql();
    const ctx = createGetContext('/api/epcis/events?contextGraphId=per-request-cg', { agent });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    expect(calls[0].sparql).toContain('GRAPH <did:dkg:context-graph:per-request-cg>');
    expect(calls[0].sparql).not.toContain('GRAPH <did:dkg:context-graph:epcis-test>');
    expect(calls[0].opts).toEqual({ contextGraphId: 'per-request-cg', includePrivate: 'root-graph' });
  });

  it('per-request subGraphName reaches the SPARQL builder for both public and private graphs', async () => {
    const { agent, calls } = captureSparql();
    const ctx = createGetContext(
      '/api/epcis/events?contextGraphId=per-request-cg&subGraphName=research',
      { agent },
    );

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(200);
    expect(calls).toHaveLength(1);
    // Finalized sub-graph URI is `<cg>/<sub>` (not `<cg>/context/<sub>`) —
    // matches `packages/agent/src/finalization-handler.ts:358-362`, which
    // is where the publisher actually writes finalized sub-graph data.
    // An earlier expectation against `<cg>/context/<sub>` (contextGraphDataUri's
    // 2-arg form) read from a graph URI the publisher never populates.
    expect(calls[0].sparql).toContain('GRAPH <did:dkg:context-graph:per-request-cg/research>');
    expect(calls[0].sparql).toContain('?dataGraph = <did:dkg:context-graph:per-request-cg/research/_private>');
    expect(calls[0].sparql).not.toContain('<did:dkg:context-graph:per-request-cg/_private>');
    expect(calls[0].sparql).not.toContain('GRAPH <did:dkg:context-graph:per-request-cg/context/research>');
  });

  it('per-request subGraphName picks SWM partition when finalized=false', async () => {
    const { agent, calls } = captureSparql();
    const ctx = createGetContext(
      '/api/epcis/events?contextGraphId=per-request-cg&subGraphName=research&finalized=false',
      { agent },
    );

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(200);
    expect(calls[0].sparql).toContain('GRAPH <did:dkg:context-graph:per-request-cg/research/_shared_memory>');
    expect(calls[0].sparql).toContain('?dataGraph = <did:dkg:context-graph:per-request-cg/research/_private>');
    expect(calls[0].sparql).not.toContain('<did:dkg:context-graph:per-request-cg/_private>');
  });

  const PAGED_CG = 'per-request-cg';
  const PAGED_AUTHOR = '0x2222222222222222222222222222222222222222';
  const storedEvent = (day: number, graph: string, subject = `urn:event:${day}`): Quad[] => [
    ['http://www.w3.org/1999/02/22-rdf-syntax-ns#type', 'https://gs1.github.io/EPCIS/ObjectEvent'],
    ['http://dkg.io/ontology/epcisEventType', 'https://gs1.github.io/EPCIS/ObjectEvent'],
    ['https://gs1.github.io/EPCIS/eventTime', `"2024-03-0${day}T08:00:00Z"`],
    ['https://gs1.github.io/EPCIS/action', '"ADD"'],
  ].map(([predicate, object]) => ({ subject, predicate, object, graph }));

  /** Follow the next links through the route and the real query engine. A page is its [eventTime, action] pairs. */
  async function readPages(quads: Quad[], scope = ''): Promise<{ pages: unknown[]; queries: number }> {
    const store = new OxigraphStore();
    const engine = new DKGQueryEngine(store);
    let queries = 0;
    const agent = {
      ...captureSparql().agent,
      query: (sparql: string, { callerAgentAddress: _caller, ...opts }: QueryOptions & { callerAgentAddress?: string }) => {
        queries++;
        return engine.query(sparql, opts);
      },
    } as unknown as RequestContext['agent'];
    try {
      await store.insert(quads);
      const pages: unknown[] = [];
      let next: string | undefined = `/api/epcis/events?contextGraphId=${PAGED_CG}&perPage=2${scope}`;
      while (next && pages.length < 5) {
        const ctx = createGetContext(next, { agent });
        next = undefined;
        Object.assign(ctx.res, { setHeader: (_header: string, link: string) => { next = link.slice(link.indexOf('/api/'), link.indexOf('>')); } });
        await handleEpcisRoutes(ctx);
        expect(ctx.res.statusCode, JSON.stringify(responseBody(ctx))).toBe(200);
        const body = responseBody(ctx) as { epcisBody: { queryResults: { resultsBody: { eventList: Array<Record<string, unknown>> } } } };
        pages.push(body.epcisBody.queryResults.resultsBody.eventList.map(({ eventTime, action }) => [eventTime, action]));
      }
      return { pages, queries };
    } finally {
      await store.close();
    }
  }
  const pagesOfDays = (...pages: number[][]) => pages.map((days) => days.map((day) => [`2024-03-0${day}T08:00:00Z`, 'ADD']));

  it.each([
    ['finalized data', '', contextGraphDataUri(PAGED_CG), contextGraphPrivateUri(PAGED_CG), contextGraphVerifiableMemoryUri(PAGED_CG, PAGED_AUTHOR)],
    ['shared memory', '&finalized=false', contextGraphSharedMemoryUri(PAGED_CG), contextGraphPrivateUri(PAGED_CG),
      `${contextGraphSharedMemoryUri(PAGED_CG)}/${PAGED_AUTHOR}`],
    ['a sub-graph', '&subGraphName=research', contextGraphSubGraphUri(PAGED_CG, 'research'), contextGraphSubGraphPrivateUri(PAGED_CG, 'research'),
      contextGraphVerifiableMemoryUri(PAGED_CG, PAGED_AUTHOR, 'research')],
    ['shared memory of a sub-graph', '&subGraphName=research&finalized=false',
      contextGraphSharedMemoryUri(PAGED_CG, 'research'), contextGraphSubGraphPrivateUri(PAGED_CG, 'research'),
      `${contextGraphSharedMemoryUri(PAGED_CG, 'research')}/${PAGED_AUTHOR}`],
  ])('pages events from %s through the scoped query engine', async (_name, scope, publicGraph, privateGraph, assetGraphs) => {
    const { pages, queries } = await readPages([
      // Two events from before every asset had a graph of its own, and two later ones.
      ...[1, 4].flatMap((day) => storedEvent(day, publicGraph)),
      ...[2, 5].flatMap((day) => storedEvent(day, `${assetGraphs}/${day}`)),
      ...storedEvent(3, privateGraph),
      { subject: 'urn:event:3', predicate: 'http://dkg.io/ontology/privateDataAnchor', object: '"true"', graph: publicGraph },
    ], scope);
    expect(pages).toEqual(pagesOfDays([5, 4], [3, 2], [1]));
    // Each page is found by one query and read by another, and the engine accepts both.
    expect(queries).toBe(6);
  });

  it('pages an event whose IRI the query engine refuses in a query text', async () => {
    const graph = contextGraphDataUri(PAGED_CG);
    const { pages } = await readPages([
      ...[1, 2, 4].flatMap((day) => storedEvent(day, graph)),
      ...storedEvent(3, graph, 'did:dkg:context-graph:example/_~read/state'),
    ]);
    expect(pages).toEqual(pagesOfDays([4, 3], [2, 1]));
  });

  it('returns 400 InvalidContent when neither query nor config supplies a contextGraphId', async () => {
    const ctx = createGetContext('/api/epcis/events', {
      config: {
        epcis: {},
        publisher: { enabled: true },
      } as RequestContext['config'],
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(400);
    const body = responseBody(ctx);
    expect(body.error).toBe('InvalidContent');
    expect(body.message).toMatch(/contextGraphId/);
    expect(body.message).toMatch(/epcis\.contextGraphId/);
  });

  it('returns 400 InvalidContent for an invalid per-request contextGraphId', async () => {
    const ctx = createGetContext('/api/epcis/events?contextGraphId=bad%20cg%20with%20spaces');

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(400);
    const body = responseBody(ctx);
    expect(body.error).toBe('InvalidContent');
    expect(body.message).toMatch(/contextGraphId/);
  });

  it('returns 400 InvalidContent for an invalid subGraphName (reserved underscore prefix)', async () => {
    const ctx = createGetContext(
      '/api/epcis/events?contextGraphId=per-request-cg&subGraphName=_reserved',
    );

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(400);
    const body = responseBody(ctx);
    expect(body.error).toBe('InvalidContent');
    expect(body.message).toMatch(/subGraphName/);
    expect(body.message).toMatch(/reserved/);
  });

  it('does not call agent.query when validation fails (CG)', async () => {
    const { agent, calls } = captureSparql();
    const ctx = createGetContext('/api/epcis/events?contextGraphId=bad%20cg', { agent });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(400);
    expect(calls).toHaveLength(0);
  });
});

describe('EPCIS capture status', () => {
  it('answers a failed capture with a short reason, also when the stored one is long', async () => {
    const stored = `send failed at https://rpc.example/v2/SECRET-API-KEY: ${'refused; '.repeat(80)}`;
    const url = new URL('http://127.0.0.1/api/epcis/capture/capture-1');
    const ctx = createContext({
      req: createGetRequest(url.pathname),
      url,
      path: url.pathname,
      publisherControl: {
        getStatus: async () => ({
          status: 'failed',
          timestamps: { acceptedAt: 1_000 },
          failure: { code: 'rpc_unavailable', message: stored },
        }),
      } as unknown as RequestContext['publisherControl'],
    });

    await handleEpcisRoutes(ctx);

    expect(ctx.res.statusCode).toBe(200);
    const body = responseBody(ctx);
    expect(body).toMatchObject({ captureID: 'capture-1', state: 'failed', finalizedAt: null });
    expect(String(body['error'])).toMatch(/^send failed at rpc\.example: refused; .*…$/);
    expect(String(body['error']).length).toBeLessThanOrEqual(512);
  });
});
