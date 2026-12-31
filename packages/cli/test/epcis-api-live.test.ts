/**
 * The EPCIS routes of a running node, over HTTP: capture three events of one
 * bicycle, then ask for them the ways the API offers.
 *
 * The node is this test's own (`startLiveDaemon`), never one that happens to run
 * on the machine. It is an edge node without peers, so nothing is published here
 * and every question reads shared memory (`finalized=false`). The step to
 * finalized data is in `epcis-events-publication.test.ts`, the validation rules
 * are in the tests of `packages/epcis`, and the route's own refusals without a
 * daemon in `epcis-route-readiness.test.ts`.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  EMPTY_EVENT_LIST_DOC, INVALID_DOC, VALID_AGGREGATION_EVENT_DOC, VALID_OBJECT_EVENT_DOC, VALID_TRANSFORMATION_EVENT_DOC,
} from '../../epcis/test/fixtures/bicycle-story.js';
import { authHeaders, getJson, postJson, sleep, startLiveDaemon, stopLiveDaemon, type LiveDaemon } from './helpers/live-daemon.js';

const CG = `epcis-live-${Date.now().toString(36)}`;
const RECEIVED = 'urn:uuid:fixture-obj-1';
const ASSEMBLED = 'urn:uuid:fixture-transform-1';
const PACKED = 'urn:uuid:fixture-aggregation-1';
const FRAME = 'urn:epc:id:sgtin:4012345.011111.1001';
const BICYCLE = 'urn:epc:id:sgtin:4012345.099999.9001';
const PALLET = 'urn:epc:id:sscc:4012345.0000000001';
const GOODS_IN = 'urn:epc:id:sgln:4012345.00001.0';
const CAPTURE_STATES = ['accepted', 'claimed', 'validated', 'broadcast', 'included', 'finalized', 'failed'];

let daemon: LiveDaemon;
const receipts: Record<string, any>[] = [];

const eventsPath = (filter: Record<string, string> = {}) =>
  `/api/epcis/events?${new URLSearchParams({ finalized: 'false', ...filter })}`;
const eventList = (body: any): Record<string, any>[] => body.epcisBody.queryResults.resultsBody.eventList;
const eventIds = (body: any): string[] => eventList(body).map((event) => event.eventID);

/**
 * The first capture makes the node register the graph on the chain. While that
 * runs it refuses the next one, before anything of it is shared, and the caller
 * asks again. Every other answer is given back at once.
 */
async function capture(document: unknown) {
  const deadline = Date.now() + 60_000;
  for (;;) {
    const answer = await postJson(daemon, '/api/epcis/capture', { epcisDocument: { public: document } });
    const registering = answer.status === 503 && answer.body?.error === 'EnqueueFailed'
      && String(answer.body.message).includes('(local-chain-binding-unavailable)');
    if (!registering || Date.now() > deadline) return answer;
    await sleep(500);
  }
}

beforeAll(async () => {
  daemon = await startLiveDaemon({ publisherEnabled: true, extraConfig: { epcis: { contextGraphId: CG } }, readyTimeoutMs: 90_000 });
  const created = await postJson(daemon, '/api/context-graph/create', { id: CG, name: CG, accessPolicy: 0 });
  expect(created.status, JSON.stringify(created.body)).toBeLessThan(300);
  for (const document of [VALID_OBJECT_EVENT_DOC, VALID_TRANSFORMATION_EVENT_DOC, VALID_AGGREGATION_EVENT_DOC]) {
    const captured = await capture(document);
    expect(captured.status, JSON.stringify(captured.body)).toBe(202);
    receipts.push(captured.body);
  }
}, 360_000);

afterAll(async () => {
  await stopLiveDaemon(daemon);
});

describe('capture', () => {
  it('answers with a receipt, and the capture can be followed with its ID', async () => {
    expect(new Set(receipts.map((receipt) => receipt.captureID)).size).toBe(3);
    for (const receipt of receipts) {
      expect(receipt).toEqual({
        captureID: expect.stringMatching(/\S/), status: 'accepted', eventCount: 1, receivedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/),
      });
      const { status, body } = await getJson(daemon, `/api/epcis/capture/${encodeURIComponent(receipt.captureID)}`);
      expect(status, JSON.stringify(body)).toBe(200);
      expect(body.captureID).toBe(receipt.captureID);
      expect(CAPTURE_STATES).toContain(body.state);
      expect(Number.isNaN(Date.parse(body.receivedAt))).toBe(false);
    }
  });

  it('is taken up by the node\'s publisher', async () => {
    const deadline = Date.now() + 60_000;
    let state = 'accepted';
    while (state === 'accepted') {
      if (Date.now() > deadline) throw new Error('the capture stayed "accepted" for 60 s');
      state = (await getJson(daemon, `/api/epcis/capture/${encodeURIComponent(receipts[0].captureID)}`)).body.state;
      if (state === 'accepted') await sleep(250);
    }
    expect(CAPTURE_STATES).toContain(state);
  }, 90_000);

  it('has no answer for an ID it never gave out', async () => {
    expect(await getJson(daemon, '/api/epcis/capture/00000000-0000-0000-0000-000000000000'))
      .toEqual({ status: 404, body: { error: 'CaptureNotFound' } });
  });

  it.each([
    ['no document', {}, /Missing "epcisDocument"/],
    ['a document that is null', { epcisDocument: null }, /Missing "epcisDocument"/],
    ['a request that is a list', [1, 2, 3], /Missing "epcisDocument"/],
    ['a request that is a string', JSON.stringify({ epcisDocument: VALID_OBJECT_EVENT_DOC }), /Missing "epcisDocument"/],
  ])('refuses %s', async (_name, request, message) => {
    const { status, body } = await postJson(daemon, '/api/epcis/capture', request);
    expect({ status, error: body.error }).toEqual({ status: 400, error: 'InvalidContent' });
    expect(body.message).toMatch(message);
  });

  it.each([
    ['a number', 42],
    ['a list', [1, 2, 3]],
    ['an empty object', {}],
    ['a document without its required parts', INVALID_DOC],
    ['a document without events', EMPTY_EVENT_LIST_DOC],
    ['an event with a time that is none', {
      ...VALID_OBJECT_EVENT_DOC, epcisBody: { eventList: [{ ...VALID_OBJECT_EVENT_DOC.epcisBody!.eventList![0], eventTime: 'not-a-date' }] },
    }],
  ])('refuses %s and says what is wrong with it', async (_name, epcisDocument) => {
    const { status, body } = await postJson(daemon, '/api/epcis/capture', { epcisDocument });
    expect({ status, error: body.error }).toEqual({ status: 400, error: 'InvalidContent' });
    expect(body.details.join(' ')).toMatch(/\S/);
  });

  it.each([['broken JSON', '{"epcisDocument": '], ['nothing', '']])('refuses a request body with %s', async (_name, body) => {
    const response = await fetch(`${daemon.base}/api/epcis/capture`, { method: 'POST', headers: authHeaders(daemon), body });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'InvalidContent', message: 'Invalid JSON in request body' });
  });
});

describe('events', () => {
  it('gives the whole answer as an EPCIS query document', async () => {
    const { status, body } = await getJson(daemon, eventsPath({ epc: FRAME }));
    expect(status, JSON.stringify(body)).toBe(200);
    expect(body).toMatchObject({
      type: 'EPCISQueryDocument', schemaVersion: '2.0', epcisBody: { queryResults: { queryName: 'SimpleEventQuery' } },
    });
    expect(body['@context']).toContainEqual(expect.objectContaining({ dkg: 'http://dkg.io/ontology/' }));
    expect(eventList(body)).toEqual([{
      eventID: RECEIVED, type: 'ObjectEvent', eventTime: '2024-03-01T08:00:00.000Z', eventTimeZoneOffset: '+00:00', action: 'ADD',
      epcList: [FRAME], bizStep: 'https://ref.gs1.org/cbv/BizStep-receiving', disposition: 'https://ref.gs1.org/cbv/Disp-in_progress',
      readPoint: { id: GOODS_IN }, bizLocation: { id: GOODS_IN }, 'dkg:ual': expect.stringMatching(/^did:dkg:/),
    }]);
  });

  // Newest first. Each filter leaves at least one of the three events out.
  it.each<[string, Record<string, string>, string[]]>([
    ['an EPC', { epc: FRAME }, [RECEIVED]],
    ['the standard name of the EPC filter', { MATCH_epc: BICYCLE }, [PACKED]],
    ['an EPC in any field', { MATCH_anyEPC: FRAME }, [ASSEMBLED, RECEIVED]],
    ['the full trace of an EPC', { epc: BICYCLE, fullTrace: 'true' }, [PACKED, ASSEMBLED]],
    ['the parent', { parentID: PALLET }, [PACKED]],
    ['a child', { childEPC: BICYCLE }, [PACKED]],
    ['an input', { inputEPC: FRAME }, [ASSEMBLED]],
    ['an output', { outputEPC: BICYCLE }, [ASSEMBLED]],
    ['the type', { eventType: 'TransformationEvent' }, [ASSEMBLED]],
    ['the action', { EQ_action: 'ADD' }, [PACKED, RECEIVED]],
    ['the short name of a step', { bizStep: 'receiving' }, [RECEIVED]],
    ['the full name of a step', { EQ_bizStep: 'https://ref.gs1.org/cbv/BizStep-receiving' }, [RECEIVED]],
    ['the short name of a disposition', { EQ_disposition: 'in_progress' }, [PACKED, RECEIVED]],
    ['the read point', { EQ_readPoint: GOODS_IN }, [RECEIVED]],
    ['the location', { bizLocation: GOODS_IN }, [RECEIVED]],
    ['a time range, without its end', { from: '2024-03-01T08:00:00Z', to: '2024-03-01T14:00:00Z' }, [ASSEMBLED, RECEIVED]],
    ['two filters together', { MATCH_anyEPC: FRAME, bizStep: 'commissioning' }, [ASSEMBLED]],
    ['two filters that no event meets together', { epc: FRAME, bizStep: 'packing' }, []],
    ['an EPC with quotes and braces', { epc: `${FRAME}" . } #\\` }, []],
  ])('finds events by %s', async (_name, filter, expected) => {
    const { status, body } = await getJson(daemon, eventsPath(filter));
    expect(status, JSON.stringify(body)).toBe(200);
    expect(eventIds(body)).toEqual(expected);
  });

  it('gives every event once when read page by page through the Link header', async () => {
    const pages: string[][] = [];
    let next: string | undefined = eventsPath({ perPage: '2' });
    while (next) {
      const response: Response = await fetch(`${daemon.base}${next}`, { headers: authHeaders(daemon) });
      expect(response.status).toBe(200);
      pages.push(eventIds(await response.json()));
      expect(pages.length).toBeLessThanOrEqual(2);
      next = response.headers.get('link')?.match(/^<([^>]+)>; rel="next"$/)?.[1];
    }
    expect(pages).toEqual([[PACKED, ASSEMBLED], [RECEIVED]]);
  });

  it.each([
    ['ends before it starts', { from: '2024-12-31T00:00:00Z', to: '2024-01-01T00:00:00Z' }],
    ['has a start that is no date', { from: 'not-a-date', to: '2024-03-02T00:00:00Z' }],
  ])('refuses a time range that %s', async (_name, filter) => {
    const { status, body } = await getJson(daemon, eventsPath(filter));
    expect(status).toBe(400);
    expect(body.error).toMatch(/Invalid date range/);
  });
});

describe('access and methods', () => {
  const requests: [string, string, unknown?][] = [
    ['GET', eventsPath()],
    ['GET', '/api/epcis/capture/00000000-0000-0000-0000-000000000000'],
    ['POST', '/api/epcis/capture', { epcisDocument: { public: VALID_OBJECT_EVENT_DOC } }],
  ];

  it.each([['no token', {}], ['a token the node did not give out', { Authorization: 'Bearer not-a-token' }]])(
    'answers 401 to a request with %s', async (_name, headers) => {
      for (const [method, path, body] of requests) {
        const response = await fetch(`${daemon.base}${path}`, {
          method, headers: { 'Content-Type': 'application/json', ...headers }, ...(body ? { body: JSON.stringify(body) } : {}),
        });
        expect(response.status, `${method} ${path}`).toBe(401);
      }
    });

  it.each([
    ['GET', '/api/epcis/capture'], ['PUT', '/api/epcis/capture'], ['POST', '/api/epcis/events'], ['DELETE', '/api/epcis/events'],
  ])('has no %s %s', async (method, path) => {
    const response = await fetch(`${daemon.base}${path}`, { method, headers: authHeaders(daemon), ...(method === 'GET' ? {} : { body: '{}' }) });
    expect(response.status).toBe(404);
  });
});
