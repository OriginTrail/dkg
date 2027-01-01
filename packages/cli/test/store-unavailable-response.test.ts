import { classifyAssertionError, respondAssertionError, respondAsyncVmPublishError } from '../src/daemon/routes/knowledge-assets-error-mapping.js';
import { classifySynchronousShareFailure, partialDurableShareFailure } from '../src/daemon/routes/durable-share-response.js';
import { DurableShareFailure } from '../src/daemon/routes/durable-share-failure.js';
import { renderAssertionFailure } from '../src/daemon/routes/assertion-failure-response.js';
import { Logger } from '@origintrail-official/dkg-core';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { handleContextGraphRoutes } from '../src/daemon/routes/context-graph.js';
import type { RequestContext } from '../src/daemon/routes/context.js';
import { requestAuthentication } from './_helpers/request-authentication.js';
import { ListContextGraphsBudgetExceeded } from '@origintrail-official/dkg-agent/context-graph-list-budget-error';
import type { ServerResponse } from 'node:http';
import { describe, expect, it, vi } from 'vitest';
import {
  StoreOperationTimeoutError,
  StoreSchedulerBusyError,
} from '@origintrail-official/dkg-storage';
import {
  classifyStoreUnavailable,
  jsonResponse,
  respondIfStoreUnavailable,
  respondWithDaemonError,
} from '../src/daemon/http-utils.js';
import { createStoreInternalLimitDiagnostics, isStoreInternalLimit } from '../src/daemon/store-internal-limit.js';

function mockResponse(): ServerResponse & {
  headers: Record<string, string>;
  body?: string;
} {
  return {
    statusCode: 200,
    headersSent: false,
    writableEnded: false,
    headers: {},
    writeHead(status: number, headers?: Record<string, string>) {
      this.statusCode = status;
      if (headers) Object.assign(this.headers, headers);
      this.headersSent = true;
      return this;
    },
    setHeader(key: string, value: string) {
      this.headers[key] = value;
      return this;
    },
    end(body?: string) {
      this.body = body;
      this.writableEnded = true;
      return this;
    },
  } as unknown as ServerResponse & { headers: Record<string, string>; body?: string };
}

describe('respondIfStoreUnavailable', () => {
  it('classifies without rendering so partial-success routes can extend the body', () => {
    const classified = classifyStoreUnavailable(new StoreOperationTimeoutError({
      backend: 'oxigraph-server',
      operation: 'publish',
      timeoutMs: 30_000,
    }));

    expect(classified).toEqual({
      outcome: 'indeterminate',
      body: {
        error: 'oxigraph-server publish exceeded its store deadline after 30000ms',
        code: 'STORE_OPERATION_TIMEOUT',
        retryable: true,
        outcome: 'indeterminate',
        backend: 'oxigraph-server',
        operation: 'publish',
        timeoutMs: 30_000,
      },
    });
  });

  it('maps a control-path refusal to the same retryable not-started 503, naming the control lane', () => {
    for (const reason of ['queue_full', 'queue_wait_timeout'] as const) {
      const res = mockResponse();
      const error = new StoreSchedulerBusyError(reason, 'control', 'publisher.asyncPromote.writeJob');

      expect(respondIfStoreUnavailable(res, error)).toBe('not_started');
      expect(res.statusCode).toBe(503);
      expect(res.headers['Retry-After']).toBe('1');
      expect(JSON.parse(res.body ?? '{}')).toMatchObject({
        code: 'STORE_SCHEDULER_BUSY',
        reason,
        priority: 'control',
        retryable: true,
        outcome: 'not_started',
      });
    }
  });

  it('maps pre-dispatch scheduler shedding to retryable 503 with a known outcome', () => {
    const res = mockResponse();
    const error = new StoreSchedulerBusyError(
      'queue_wait_timeout',
      'normal',
      'knowledge-assets.write',
    );

    expect(respondIfStoreUnavailable(res, error)).toBe('not_started');
    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe('1');
    expect(JSON.parse(res.body ?? '{}')).toMatchObject({
      code: 'STORE_SCHEDULER_BUSY',
      reason: 'queue_wait_timeout',
      priority: 'normal',
      retryable: true,
      outcome: 'not_started',
    });
  });

  it('keeps other active work out of a scheduler-busy HTTP response', () => {
    const res = mockResponse();
    const error = new StoreSchedulerBusyError('queue_wait_timeout', 'normal', 'request.read');
    Object.assign(error, { activeAtTimeout: [{
      priority: 'normal', operation: 'tenant/acme/private-sync', count: 7, oldestAgeMs: 1234,
    }] });
    expect(respondIfStoreUnavailable(res, error)).toBe('not_started');
    expect(res.statusCode).toBe(503);
    expect(res.body).not.toContain('tenant/acme/private-sync');
    expect(res.body).not.toContain('1234');
    expect(res.body).not.toContain('activeAtTimeout');
  });

  it('maps an adapter deadline to retryable 503 with an indeterminate outcome', () => {
    const res = mockResponse();
    const error = new StoreOperationTimeoutError({
      backend: 'oxigraph-server',
      operation: 'query',
      timeoutMs: 30_000,
    });

    expect(respondIfStoreUnavailable(res, error)).toBe('indeterminate');
    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe('1');
    expect(JSON.parse(res.body ?? '{}')).toEqual({
      error: 'oxigraph-server query exceeded its store deadline after 30000ms',
      code: 'STORE_OPERATION_TIMEOUT',
      retryable: true,
      outcome: 'indeterminate',
      backend: 'oxigraph-server',
      operation: 'query',
      timeoutMs: 30_000,
    });
  });

  it.each(['queue_full', 'queue_wait_timeout'] as const)(
    'accepts a canonical structural scheduler error (%s) without an Error prototype',
    (reason) => {
      const res = mockResponse();
      // Error.message is non-enumerable; package-boundary copies may omit it.
      const error = { ...new StoreSchedulerBusyError(reason, 'normal', 'query') };
      expect(respondIfStoreUnavailable(res, error)).toBe('not_started');
      expect(res.statusCode).toBe(503);
      expect(res.headers['Retry-After']).toBe('1');
      expect(JSON.parse(res.body ?? '{}')).toMatchObject({
        code: 'STORE_SCHEDULER_BUSY', reason, priority: 'normal',
        retryable: true, outcome: 'not_started',
        error: 'Store scheduler is temporarily busy; retry the request',
      });
    },
  );

  it.each(['scheduler capacity exhausted', ''])(
    'preserves a structural scheduler error message (%j)',
    (message) => {
      const classified = classifyStoreUnavailable({
        ...new StoreSchedulerBusyError('queue_full', 'normal', 'query'), message,
      });
      expect(classified).toMatchObject({
        outcome: 'not_started', body: { code: 'STORE_SCHEDULER_BUSY', error: message },
      });
    },
  );

  it.each([null, 42, { detail: 'not a message' }])(
    'rejects structural busy errors with malformed message metadata (%j)',
    (message) => {
      expect(classifyStoreUnavailable({
        ...new StoreSchedulerBusyError('queue_full', 'normal', 'query'), message,
      })).toBeNull();
    },
  );

  it('does not treat a scheduler code or retryable flag alone as admission evidence', () => {
    expect(classifyStoreUnavailable({ code: 'STORE_SCHEDULER_BUSY', retryable: true })).toBeNull();
    expect(classifyStoreUnavailable({
      ...new StoreSchedulerBusyError('queue_full', 'normal', 'query'),
      outcome: 'indeterminate',
    })).toBeNull();
  });

  it('accepts a code-only timeout crossing a package/prototype boundary', () => {
    const res = mockResponse();

    expect(respondIfStoreUnavailable(res, {
      code: 'STORE_OPERATION_TIMEOUT',
      message: 'wrapped store timeout',
    })).toBe('indeterminate');
    expect(JSON.parse(res.body ?? '{}')).toEqual({
      error: 'wrapped store timeout',
      code: 'STORE_OPERATION_TIMEOUT',
      retryable: true,
      outcome: 'indeterminate',
    });
  });

  it('does not reclassify unrelated failures', () => {
    const res = mockResponse();
    expect(respondIfStoreUnavailable(res, new Error('invalid query'))).toBeNull();
    expect(respondIfStoreUnavailable(res, {
      code: 'STORE_OPERATION_TIMEOUT',
      outcome: 'completed',
    })).toBeNull();
    expect(res.writableEnded).toBe(false);
  });
});

describe('node-side store limit (STORE_INTERNAL_LIMIT)', () => {
  const internalLimit = (fields: Record<string, unknown> = {}) => Object.assign(
    new Error('Graph catalog exceeds the node-side limit'),
    { code: 'STORE_INTERNAL_LIMIT', limitName: 'STORE_GRAPH_CATALOG_MAX_BYTES', limitBytes: 1024, actualBytes: 2048, ...fields },
  );

  it('answers a retryable 503 that names the limit, for an error and for its structural copy', () => {
    for (const error of [internalLimit(), { ...internalLimit() }]) {
      const res = mockResponse();
      expect(respondIfStoreUnavailable(res, error)).toBe('indeterminate');
      expect(res.statusCode).toBe(503);
      expect(res.headers['Retry-After']).toBe('1');
      expect(JSON.parse(res.body ?? '{}')).toEqual({
        error: 'The node reached one of its internal store limits; retry later',
        code: 'STORE_INTERNAL_LIMIT',
        retryable: true,
        outcome: 'indeterminate',
        limitName: 'STORE_GRAPH_CATALOG_MAX_BYTES',
        limitBytes: 1024,
        actualBytes: 2048,
        hint: 'A node-side condition, not the size of this request. The node operator can see it in the node log.',
      });
    }
  });

  it('drops malformed limit fields instead of echoing them', () => {
    const throwing = internalLimit({ limitBytes: -1, actualBytes: 1.5 });
    Object.defineProperty(throwing, 'limitName', { get() { throw new Error('getter failed'); } });
    for (const error of [internalLimit({ limitName: 'two words; <b>', limitBytes: '1024', actualBytes: Number.NaN }), throwing]) {
      const classified = classifyStoreUnavailable(error);
      expect(classified?.body).toMatchObject({ code: 'STORE_INTERNAL_LIMIT', limitName: 'unknown' });
      expect(classified?.body).not.toHaveProperty('limitBytes');
      expect(classified?.body).not.toHaveProperty('actualBytes');
    }
  });

  it('is a 503 at the top-level route boundary, not a 500', () => {
    const res = mockResponse();
    respondWithDaemonError(res, internalLimit());
    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body ?? '{}')).toMatchObject({ code: 'STORE_INTERNAL_LIMIT', retryable: true });
  });

  it('leaves a caller-size error and a bare lookalike message to their own mappings', () => {
    expect(classifyStoreUnavailable(Object.assign(new Error('too large'), {
      code: 'STORE_RESPONSE_TOO_LARGE', maxBytes: 1, actualBytes: 2,
    }))).toBeNull();
    expect(classifyStoreUnavailable(new Error('STORE_INTERNAL_LIMIT'))).toBeNull();
    expect(isStoreInternalLimit(null)).toBe(false);
    expect(isStoreInternalLimit(new Proxy({}, { get() { throw new Error('trap'); } }))).toBe(false);
  });

  it('logs one warning per limit per window, naming the limit, and counts the repeats in between', () => {
    let now = 0;
    const logger = { warn: vi.fn(), info: vi.fn() };
    const record = createStoreInternalLimitDiagnostics({ logger, now: () => now, intervalMs: 1_000 });
    const catalog = { limitName: 'STORE_GRAPH_CATALOG_MAX_BYTES', limitBytes: 1024, actualBytes: 2048 };
    record(catalog);
    record(catalog);
    record({ limitName: 'OTHER_LIMIT' });
    now = 1_000;
    record(catalog);
    expect(logger.warn.mock.calls.map(([, message]) => message)).toEqual([
      'Node-side store limit reached, answered 503 STORE_INTERNAL_LIMIT: limit=STORE_GRAPH_CATALOG_MAX_BYTES limitBytes=1024 actualBytes=2048',
      'Node-side store limit reached, answered 503 STORE_INTERNAL_LIMIT: limit=OTHER_LIMIT',
      'Node-side store limit reached, answered 503 STORE_INTERNAL_LIMIT: limit=STORE_GRAPH_CATALOG_MAX_BYTES limitBytes=1024 actualBytes=2048 (1 more since the last warning)',
    ]);
    expect(logger.info.mock.calls.map(([, message]) => message)).toEqual([
      'Node-side store limit reached, answered 503 STORE_INTERNAL_LIMIT (repeat): limit=STORE_GRAPH_CATALOG_MAX_BYTES limitBytes=1024 actualBytes=2048',
    ]);
  });
});

describe('respondWithDaemonError store fallback', () => {
  it('preserves the retryable store-timeout contract at the top-level route boundary', () => {
    const res = mockResponse();
    respondWithDaemonError(res, new StoreOperationTimeoutError({
      backend: 'blazegraph',
      operation: 'insert',
      timeoutMs: 30_000,
    }));

    expect(res.statusCode).toBe(503);
    expect(JSON.parse(res.body ?? '{}')).toMatchObject({
      code: 'STORE_OPERATION_TIMEOUT',
      retryable: true,
      outcome: 'indeterminate',
      backend: 'blazegraph',
      operation: 'insert',
    });
  });
});


describe('context graph listing scan deadline', () => {
  it.each(['instance', 'structural'])('renders a retryable 503 for the %s budget error', representation => {
    const error = new ListContextGraphsBudgetExceeded('private internal scan detail', 5000);
    const res = mockResponse();
    respondWithDaemonError(res, representation === 'instance' ? error : { ...error });
    expect(res.statusCode).toBe(503);
    expect(res.headers['Retry-After']).toBe('1');
    expect(JSON.parse(res.body!)).toEqual({
      error: 'Context graph listing is temporarily busy; retry the request',
      code: 'CONTEXT_GRAPH_LIST_BUDGET_EXCEEDED', retryable: true,
    });
    expect(res.body).not.toContain('private internal scan');
  });
  it('keeps an unrelated error and a malformed budget error as server failures', () => {
    for (const error of [new Error('unrelated listing failure'), {
      code: 'CONTEXT_GRAPH_LIST_BUDGET_EXCEEDED', retryable: true, timeoutMs: NaN,
    }]) {
      const res = mockResponse();
      respondWithDaemonError(res, error);
      expect(res.statusCode).toBe(500);
      expect(res.headers['Retry-After']).toBeUndefined();
    }
  });
});


it('GET /api/context-graph/list returns 503 during a bounded scan and 200 on the next read', async () => {
  let calls = 0;
  const seenOptions: unknown[] = [];
  const rows = [{ id: 'example', name: 'Example graph' }];
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://localhost');
    const ctx = { req, res, path: url.pathname, url,
      authentication: requestAuthentication({ kind: 'nodeOperator' }),
      agent: { listContextGraphs: async (options: unknown) => {
        seenOptions.push(options);
        if (++calls === 1) throw new ListContextGraphsBudgetExceeded('ontology/agents definition scan', 5000);
        return rows;
      } },
    } as unknown as RequestContext;
    try { await handleContextGraphRoutes(ctx); }
    catch (error) { respondWithDaemonError(res, error); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/api/context-graph/list`;
  try {
    const busy = await fetch(url);
    expect(busy.status).toBe(503);
    expect(busy.headers.get('Retry-After')).toBe('1');
    expect(await busy.json()).toMatchObject({ code: 'CONTEXT_GRAPH_LIST_BUDGET_EXCEEDED', retryable: true });
    const retry = await fetch(url);
    expect(retry.status).toBe(200);
    expect(retry.headers.get('Retry-After')).toBeNull();
    expect(await retry.json()).toEqual({ contextGraphs: rows });
    expect(calls).toBe(2);
    expect(seenOptions).toEqual([{ callerAgentAddress: null }, { callerAgentAddress: null }]);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});


it('classifies internal limits without logging and logs once when rendering a partial 503', () => {
  const records: string[] = [];
  Logger.setSink(record => { records.push(record.message); });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  try {
    const failure = { code: 'STORE_INTERNAL_LIMIT', limitName: 'TEST_CLASSIFIER_LIMIT', limitBytes: 1, actualBytes: 2 };
    const classified = classifyStoreUnavailable(failure)!;
    classifyStoreUnavailable(failure);
    expect(records).toEqual([]);
    jsonResponse(mockResponse(), 503, { ...classified.body, committed: true });
    expect(records).toEqual([]); // Generic JSON has no store policy.
    const res = mockResponse();
    respondIfStoreUnavailable(res, failure, (response, body, headers) =>
      jsonResponse(response, 503, { ...body, committed: true }, undefined, headers));
    expect(JSON.parse(res.body ?? '{}')).toMatchObject({ committed: true, code: 'STORE_INTERNAL_LIMIT' });
    expect(records.filter(message => message.includes('TEST_CLASSIFIER_LIMIT'))).toHaveLength(1);
    respondIfStoreUnavailable(mockResponse(), failure);
    expect(records.filter(message => message.includes('TEST_CLASSIFIER_LIMIT'))).toHaveLength(2);
  } finally { Logger.setSink(null); stderr.mockRestore(); }
});


it('preserves one diagnostic through assertion, async publish and durable-share rendering', () => {
  const records: boolean[] = [];
  let current: ReturnType<typeof mockResponse> | undefined;
  Logger.setSink(record => {
    if (record.message.includes('TEST_ASSERTION_LIMIT')) records.push(current?.writableEnded === true);
  });
  const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
  const error = { code: 'STORE_INTERNAL_LIMIT', limitName: 'TEST_ASSERTION_LIMIT', limitBytes: 1, actualBytes: 2 };
  const context = { contextGraphId: 'cg', name: 'asset', phase: 'swm-share' as const };
  const count = () => records.length;
  try {
    classifyAssertionError(error);
    expect(count()).toBe(0);
    const ordinary = mockResponse();
    current = ordinary;
    respondAssertionError(ordinary, error);
    expect(count()).toBe(1);
    expect(ordinary.statusCode).toBe(503);
    for (const phase of ['pre-enqueue', 'enqueue'] as const) {
      const before = count(), res = mockResponse();
      current = res;
      respondAsyncVmPublishError(res, error, phase);
      expect(count()).toBe(before + 1);
      expect(res.headers['Retry-After']).toBe('1');
      expect(JSON.parse(res.body!).jobCreated).toBe(phase === 'pre-enqueue' ? false : undefined);
    }
    for (const state of ['pending', 'completed', 'inspection-required', 'unobserved'] as const) {
      const before = count();
      const failure = classifySynchronousShareFailure(new DurableShareFailure(error, { state, jobId: 'job' }), context);
      expect(count()).toBe(before);
      const res = mockResponse();
      current = res;
      renderAssertionFailure(res, failure, partialDurableShareFailure({ status: 'sealed' }, failure.body, 'asset'));
      expect(count()).toBe(before + 1);
      expect(res.statusCode).toBe(503);
      expect(res.headers['Retry-After']).toBe('1');
      expect(JSON.parse(res.body!)).toMatchObject({ created: true, partial: true, status: 'sealed',
        code: 'STORE_INTERNAL_LIMIT', recoveryJobId: 'job', recoveryState: state,
        retryKnowledgeAssetName: 'asset', failedPhase: 'swm-share' });
      expect(JSON.parse(res.body!)).not.toHaveProperty('storeDiagnostic');
    }
    expect(records).toEqual(Array(7).fill(true));
  } finally { Logger.setSink(null); stderr.mockRestore(); }
});
