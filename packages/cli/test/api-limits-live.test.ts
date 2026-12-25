/**
 * The HTTP API settings an operator can put into config.json, on real nodes: `corsOrigins`, `rateLimit`,
 * `maxInFlightRequests` and `maxConnections`. The unit tests cover the functions behind them; here a client sees what
 * the running daemon does with the file's values. Three nodes on the mock chain: one without any of the settings, one
 * with small values for the first three, and one with a small `maxConnections` (which counts every connection, so it
 * can't share a node with other requests).
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { request, type IncomingHttpHeaders } from 'node:http';
import { connect } from 'node:net';
import { networkInterfaces } from 'node:os';
import { SYSTEM_CONTEXT_GRAPHS } from '@origintrail-official/dkg-core';
import { startLiveDaemon, stopLiveDaemon, type LiveDaemon, type StartDaemonOpts } from './helpers/live-daemon.js';

const ALLOWED = 'https://app.example';
const ALSO_ALLOWED = 'http://dash.example:8080';
const FOREIGN = 'https://other.example';
const TTL = '/api/settings/shared-memory-ttl';
const LIMIT = 3;
const HELD = 2;
const CONNECTIONS = 3;

interface Answer { status: number; headers: IncomingHttpHeaders; text: string }
interface Send { host?: string; origin?: string; anonymous?: boolean; headers?: Record<string, string>; body?: unknown }

const startNode = (extraConfig: Record<string, unknown>): Promise<LiveDaemon> => {
  const opts: StartDaemonOpts = {
    extraConfig: { chain: { type: 'mock' }, ...extraConfig },
    // Either variable would win over the config file, which is what is under test.
    env: { DKG_MAX_INFLIGHT: undefined, DKG_MAX_CONNECTIONS: undefined },
    readyTimeoutMs: 90_000,
  };
  return startLiveDaemon(opts);
};

/** A request on a connection of its own, started but not yet ended. */
function open(node: LiveDaemon, method: string, path: string, send: Send = {}) {
  const req = request({
    host: send.host ?? '127.0.0.1',
    port: node.apiPort,
    method,
    path,
    agent: false,
    headers: {
      ...(send.anonymous ? {} : { Authorization: `Bearer ${node.token}` }),
      ...(send.origin ? { Origin: send.origin } : {}),
      ...send.headers,
    },
  });
  const answer = new Promise<Answer>((resolve, reject) => {
    req.on('error', reject);
    req.on('response', (res) => {
      let text = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { text += chunk; });
      res.on('error', reject);
      res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, text }));
    });
  });
  answer.catch(() => {}); // awaited by the caller; a request the test gives up must not count as unhandled
  req.setTimeout(20_000, () => req.destroy(new Error(`${method} ${path}: no answer within 20 s`)));
  return { req, answer };
}

function call(node: LiveDaemon, method: string, path: string, send: Send = {}): Promise<Answer> {
  const body = send.body === undefined ? undefined : JSON.stringify(send.body);
  const { req, answer } = open(node, method, path, {
    ...send,
    headers: { ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...send.headers },
  });
  req.end(body);
  return answer;
}

const preflight = (node: LiveDaemon, origin: string): Promise<Answer> => call(node, 'OPTIONS', TTL, {
  origin,
  anonymous: true, // a browser sends no token with a preflight
  headers: { 'Access-Control-Request-Method': 'PUT', 'Access-Control-Request-Headers': 'authorization,content-type' },
});

const ttlDays = async (node: LiveDaemon): Promise<number> => {
  const answer = await call(node, 'GET', TTL);
  expect(answer.status, answer.text).toBe(200);
  return JSON.parse(answer.text).ttlDays as number;
};

const admission = async (node: LiveDaemon): Promise<{ inFlight: number; max: number; rejectedTotal: number }> => {
  const answer = await call(node, 'GET', '/api/status');
  expect(answer.status, answer.text).toBe(200);
  return JSON.parse(answer.text).admission;
};

/** A browser page on `origin` may read the answers and, through the preflight, send the node token. */
async function expectAllowed(node: LiveDaemon, origin: string): Promise<void> {
  const read = await call(node, 'GET', TTL, { origin });
  expect(read.status, read.text).toBe(200);
  expect(read.headers['access-control-allow-origin'], origin).toBe(origin);
  expect(read.headers.vary, origin).toBe('Origin');

  const asked = await preflight(node, origin);
  expect(asked.status, origin).toBe(204);
  expect(asked.headers['access-control-allow-origin'], origin).toBe(origin);
  expect(asked.headers['access-control-allow-methods']).toContain('PUT');
  expect(asked.headers['access-control-allow-headers']).toContain('Authorization');
  expect(asked.headers['access-control-allow-headers']).toContain('Content-Type');
}

/** `origin` gets no permission to read, and no preflight. A plain read is still answered; the browser withholds it. */
async function expectNoPermission(node: LiveDaemon, origin: string): Promise<void> {
  const read = await call(node, 'GET', TTL, { origin });
  expect(read.status, read.text).toBe(200);
  expect(read.headers['access-control-allow-origin'], origin).toBeUndefined();

  const asked = await preflight(node, origin);
  expect(asked.status, origin).toBe(403);
  expect(asked.headers['access-control-allow-origin'], origin).toBeUndefined();
}

/** A write from a foreign page is refused and changes nothing; the same write from `origin` is made. */
async function expectWritesOnlyFrom(node: LiveDaemon, origin: string, days: number): Promise<void> {
  const before = await ttlDays(node);
  expect(before).not.toBe(days);
  const refused = await call(node, 'PUT', TTL, { origin: FOREIGN, body: { ttlDays: days } });
  expect(refused.status, refused.text).toBe(403);
  expect(JSON.parse(refused.text).code).toBe('ORIGIN_NOT_ALLOWED');
  expect(refused.headers['access-control-allow-origin']).toBeUndefined();
  expect(await ttlDays(node)).toBe(before);

  const made = await call(node, 'PUT', TTL, { origin, body: { ttlDays: days } });
  expect(made.status, made.text).toBe(200);
  expect(made.headers['access-control-allow-origin']).toBe(origin);
  expect(await ttlDays(node)).toBe(days);
}

describe('a node without the API limit settings', () => {
  let node: LiveDaemon;
  beforeAll(async () => { node = await startNode({}); }, 120_000);
  afterAll(async () => { await stopLiveDaemon(node); }, 30_000);

  it('lets only pages on its own loopback addresses and port use the API across origins', async () => {
    const port = node.apiPort;
    for (const origin of [`http://127.0.0.1:${port}`, `http://localhost:${port}`, `http://[::1]:${port}`]) {
      await expectAllowed(node, origin);
    }
    for (const origin of [FOREIGN, `http://127.0.0.1:${port === 65_535 ? port - 1 : port + 1}`]) {
      await expectNoPermission(node, origin);
    }
    await expectWritesOnlyFrom(node, `http://localhost:${port}`, 3);
  });

  it('reports a limit of 64 requests at once and answers 120 a minute outside the loopback-exempt paths', async () => {
    expect((await admission(node)).max).toBe(64);
    const answers: number[] = [];
    for (let i = 0; i < 121; i++) answers.push((await call(node, 'GET', '/apps/x')).status);
    expect(answers).toEqual([...Array<number>(120).fill(410), 429]);
    expect((await call(node, 'GET', TTL)).status).toBe(200);
  }, 60_000);
});

describe(`a node with corsOrigins, rateLimit ${LIMIT} a minute and maxInFlightRequests ${HELD}`, () => {
  let node: LiveDaemon;
  beforeAll(async () => {
    node = await startNode({
      // Every interface, so that a client which isn't on loopback exists: loopback calls to /api/ are not limited.
      apiHost: '0.0.0.0',
      corsOrigins: [ALLOWED, ALSO_ALLOWED],
      rateLimit: { requestsPerMinute: LIMIT, exempt: ['/api/status', '/apps/open'] },
      maxInFlightRequests: HELD,
    });
  }, 120_000);
  afterAll(async () => { await stopLiveDaemon(node); }, 30_000);

  it('lets the listed origins, and no others, use the API across origins', async () => {
    await expectAllowed(node, ALLOWED);
    await expectAllowed(node, ALSO_ALLOWED);
    await expectNoPermission(node, FOREIGN);
    // A list takes the place of the default, also for the node's own loopback address.
    const own = await call(node, 'GET', TTL, { origin: `http://localhost:${node.apiPort}` });
    expect(own.status, own.text).toBe(200);
    expect(own.headers['access-control-allow-origin']).toBeUndefined();
    await expectWritesOnlyFrom(node, ALLOWED, 5);
  });

  it(`sheds request ${HELD + 1} while ${HELD} are open, and admits again when they end`, async () => {
    // Scoped to a system graph: its one answer on an idle or busy node is 200.
    const select = { sparql: 'SELECT * WHERE { ?s ?p ?o } LIMIT 1', contextGraphId: SYSTEM_CONTEXT_GRAPHS.ONTOLOGY };
    const body = JSON.stringify(select);
    const query = () => call(node, 'POST', '/api/query', { origin: ALLOWED, body: select });
    const alone = await query();
    expect(alone.status, alone.text).toBe(200);
    const before = await admission(node);
    expect(before).toMatchObject({ inFlight: 0, max: HELD });

    // A query whose body has not all arrived stays open for as long as we like.
    const held = Array.from({ length: HELD }, () => open(node, 'POST', '/api/query', {
      headers: { 'Content-Type': 'application/json', 'Content-Length': String(Buffer.byteLength(body)) },
    }));
    try {
      for (const one of held) one.req.write(body.slice(0, 10));
      await expect.poll(async () => (await admission(node)).inFlight, { timeout: 15_000 }).toBe(HELD);

      const shed = await query();
      expect(shed.status, shed.text).toBe(503);
      expect(JSON.parse(shed.text)).toEqual({ error: 'Server busy, retry shortly' });
      expect(shed.headers['retry-after']).toBe('1');
      expect(shed.headers['access-control-allow-origin']).toBe(ALLOWED);
      expect(shed.headers['access-control-expose-headers']).toContain('Retry-After');
      expect((await preflight(node, ALLOWED)).status, 'a preflight takes no place').toBe(204);
      expect((await admission(node)).rejectedTotal).toBe(before.rejectedTotal + 1);

      // One open request is answered in full, the other client gives up: both places come free.
      held[0].req.end(body.slice(10));
      const finished = await held[0].answer;
      expect(finished.status, finished.text).toBe(200);
      held[1].req.destroy();
      await expect.poll(async () => (await admission(node)).inFlight, { timeout: 15_000 }).toBe(0);
      const after = await query();
      expect(after.status, after.text).toBe(200);
    } finally {
      for (const one of held) one.req.destroy();
    }
  }, 60_000);

  it(`refuses request ${LIMIT + 1} of a minute with 429, and answers again after the minute`, async (ctx) => {
    const host = Object.values(networkInterfaces()).flat()
      .find((address) => address?.family === 'IPv4' && !address.internal)?.address;
    // A computer that is offline has no such address. CI has one, so there its absence is a failure.
    if (!host && !process.env.CI) ctx.skip('NOT RUN: this case needs an IPv4 address besides loopback');
    expect(host, 'this case needs an IPv4 address besides loopback, and this computer has none').toBeDefined();
    const remote = (path: string, send: Send = {}) => call(node, 'GET', path, { host, origin: ALLOWED, ...send });
    const usual = (await call(node, 'GET', TTL)).text;

    const started = Date.now();
    for (let i = 1; i <= LIMIT; i++) {
      const answer = await remote(TTL);
      expect([answer.status, answer.text], `request ${i} of ${LIMIT}`).toEqual([200, usual]);
    }
    for (const send of [{}, { anonymous: true }]) { // with the node token too: it does not lift the limit
      const refused = await remote(TTL, send);
      expect(refused.status, refused.text).toBe(429);
      expect(JSON.parse(refused.text)).toEqual({ error: 'Too many requests' });
      expect(refused.headers['retry-after']).toBe('60');
      expect(refused.headers['access-control-allow-origin']).toBe(ALLOWED);
      expect(refused.headers['access-control-expose-headers']).toContain('Retry-After');
    }

    // The configured exempt paths are answered beyond the limit. The list takes the place of the default one.
    expect((await remote('/api/status')).status).toBe(200);
    expect((await remote('/apps/open')).status).toBe(410);
    expect((await remote('/apps/closed')).status).toBe(429);
    expect((await remote('/.well-known/skill.md')).status).toBe(429);

    // Loopback: the API is not limited, other paths are.
    for (let i = 0; i <= LIMIT; i++) expect((await call(node, 'GET', TTL)).status).toBe(200);
    const local: number[] = [];
    for (let i = 0; i <= LIMIT; i++) local.push((await call(node, 'GET', '/apps/closed')).status);
    expect(local).toEqual([...Array<number>(LIMIT).fill(410), 429]);

    await expect.poll(async () => (await remote(TTL)).status, { timeout: 90_000, interval: 1_000 }).toBe(200);
    expect(Date.now() - started, 'answered again before the minute was over').toBeGreaterThanOrEqual(60_000);
  }, 120_000);
});

/** Send `GET /api/status` on a new connection and wait until it closes. The status line, or '' when none came. */
function exchange(node: LiveDaemon, connection: 'close' | 'keep-alive'): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = '';
    const socket = connect(node.apiPort, '127.0.0.1', () => {
      socket.write(`GET /api/status HTTP/1.1\r\nHost: 127.0.0.1:${node.apiPort}\r\nConnection: ${connection}\r\n\r\n`);
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk) => { received += chunk; });
    socket.on('error', () => {}); // a dropped connection may end as a reset; 'close' follows
    socket.setTimeout(30_000, () => {
      reject(new Error(`the connection stayed open for 30 s, received ${JSON.stringify(received.slice(0, 100))}`));
      socket.destroy();
    });
    socket.on('close', () => resolve(received.split('\r\n')[0]));
  });
}

describe(`a node with maxConnections ${CONNECTIONS}`, () => {
  let node: LiveDaemon;
  const streams: Array<() => void> = [];
  beforeAll(async () => { node = await startNode({ maxConnections: CONNECTIONS }); }, 120_000);
  afterAll(async () => {
    for (const close of streams) close();
    await stopLiveDaemon(node);
  }, 30_000);

  /** Occupy one connection with an event stream. False when the node closes it without serving the stream. */
  function holdStream(): Promise<boolean> {
    const { req } = open(node, 'GET', '/api/events');
    return new Promise((resolve) => {
      req.on('error', () => resolve(false));
      req.on('close', () => resolve(false));
      req.on('response', (res) => {
        res.on('error', () => {});
        res.once('data', (chunk) => {
          req.setTimeout(0); // the stream is idle from here on, on purpose
          streams.push(() => req.destroy());
          resolve(res.statusCode === 200 && String(chunk).includes('event: connected'));
        });
      });
      req.end();
    });
  }

  it(`closes connection ${CONNECTIONS + 1} unanswered, and takes a new one when one of them ends`, async () => {
    // The node closes an idle connection after a few seconds. Once ours is closed, so is every one opened before it,
    // such as the one the start-up probe used: from here on only the connections below exist.
    expect(await exchange(node, 'keep-alive')).toBe('HTTP/1.1 200 OK');

    for (let i = 1; i <= CONNECTIONS; i++) expect(await holdStream(), `connection ${i} of ${CONNECTIONS}`).toBe(true);
    expect(await exchange(node, 'close'), 'one connection more than allowed').toBe('');

    streams.shift()!();
    await expect.poll(() => exchange(node, 'close'), { timeout: 15_000 }).toBe('HTTP/1.1 200 OK');
    // The freed place takes one new stream, and only one.
    await expect.poll(holdStream, { timeout: 15_000 }).toBe(true);
    expect(await exchange(node, 'close'), 'one connection more than allowed, again').toBe('');
    // A node that is gone answers nothing either: with a place free again, this one answers.
    streams.shift()!();
    await expect.poll(() => exchange(node, 'close'), { timeout: 15_000 }).toBe('HTTP/1.1 200 OK');
  }, 90_000);
});
