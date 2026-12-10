/**
 * The Origin and Host rules the daemon applies before it authenticates a
 * request (src/daemon/request-origin-guard.ts):
 * - a request that can change state and carries an Origin header is refused
 *   unless the origin is allowed;
 * - with API authentication off, a request whose Host header doesn't name a
 *   loopback address is refused, whatever its method;
 * - CORS preflights are answered as before.
 *
 * Pattern: the pure functions over header tables, then the answering function
 * behind a real `node:http` server on loopback, so the status, headers and body
 * are the ones a client sees.
 */
import { createServer, request, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import {
  answerRequestOriginRules,
  isLoopbackHostHeader,
  isOriginAllowed,
  requestOriginRefusal,
  type RequestOriginPolicy,
} from '../src/daemon/request-origin-guard.js';
import { AGENT_HTTP_HEADERS } from '../src/agent-http-auth.js';
import type { CorsAllowlist } from '../src/daemon/state.js';

/** The allowlist the daemon builds for apiHost 127.0.0.1 with corsOrigins unset. */
const LOOPBACK_ALLOWLIST: CorsAllowlist = ['http://127.0.0.1:9200', 'http://localhost:9200', 'http://[::1]:9200'];

const AUTH_ON: RequestOriginPolicy = { allowlist: LOOPBACK_ALLOWLIST, authEnabled: true };
const AUTH_OFF: RequestOriginPolicy = { allowlist: LOOPBACK_ALLOWLIST, authEnabled: false };

function req(method: string, headers: IncomingHttpHeaders) {
  return { method, headers };
}

describe('isLoopbackHostHeader', () => {
  it.each([
    '127.0.0.1:9200', 'localhost:9200', 'LOCALHOST:9200', '[::1]:9200', 'localhost', '127.0.0.1', '[::1]',
    '127.1.2.3:9200', '127.0.0.1:80',
  ])('accepts %j', (host) => {
    expect(isLoopbackHostHeader(host)).toBe(true);
  });

  it.each([
    undefined, '', '0.0.0.0:9200', '[::]:9200', '192.168.1.20:9200', 'node.example:9200', 'node.example',
    'foo.localhost:9200', 'localhost.example.com:9200', '127.0.0.1.example.com:9200', '[::ffff:127.0.0.1]:9200',
    'localhost:9200/x', 'user@localhost:9200', 'loc%61lhost:9200', 'localhost :9200', '[::1',
  ])('refuses %j', (host) => {
    expect(isLoopbackHostHeader(host)).toBe(false);
  });
});

describe('isOriginAllowed', () => {
  it('allows an origin on the allowlist', () => {
    expect(isOriginAllowed('http://localhost:9200', { host: '127.0.0.1:9200' }, AUTH_ON)).toBe(true);
    const dashboard: RequestOriginPolicy = { allowlist: ['https://dashboard.example'], authEnabled: true };
    expect(isOriginAllowed('https://dashboard.example', { host: 'node.example' }, dashboard)).toBe(true);
    expect(isOriginAllowed('https://other.example', { host: 'node.example' }, dashboard)).toBe(false);
  });

  it('allows the host the request was sent to, whatever the scheme, on the same port', () => {
    const lan = { host: '192.168.1.20:9200' };
    expect(isOriginAllowed('http://192.168.1.20:9200', lan, AUTH_ON)).toBe(true);
    expect(isOriginAllowed('https://192.168.1.20:9200', lan, AUTH_ON)).toBe(true);
    expect(isOriginAllowed('http://192.168.1.20:5173', lan, AUTH_ON)).toBe(false);
    expect(isOriginAllowed('http://192.168.1.21:9200', lan, AUTH_ON)).toBe(false);
  });

  it('reads a Host without a port as the default port of the origin\'s scheme', () => {
    expect(isOriginAllowed('https://node.example', { host: 'node.example' }, AUTH_ON)).toBe(true);
    expect(isOriginAllowed('http://node.example', { host: 'node.example' }, AUTH_ON)).toBe(true);
    expect(isOriginAllowed('https://node.example', { host: 'node.example:443' }, AUTH_ON)).toBe(true);
    expect(isOriginAllowed('http://node.example', { host: 'node.example:80' }, AUTH_ON)).toBe(true);
    expect(isOriginAllowed('https://node.example', { host: 'node.example:80' }, AUTH_ON)).toBe(false);
    expect(isOriginAllowed('https://node.example:8443', { host: 'node.example' }, AUTH_ON)).toBe(false);
    expect(isOriginAllowed('https://node.example:8443', { host: 'node.example:8443' }, AUTH_ON)).toBe(true);
  });

  it('compares IPv6 hosts with their brackets and ports', () => {
    expect(isOriginAllowed('http://[2001:db8::1]:9200', { host: '[2001:db8::1]:9200' }, AUTH_ON)).toBe(true);
    expect(isOriginAllowed('http://[2001:db8::1]:9200', { host: '[2001:db8::2]:9200' }, AUTH_ON)).toBe(false);
    expect(isOriginAllowed('http://[2001:db8::1]', { host: '[2001:db8::1]' }, AUTH_ON)).toBe(true);
  });

  it('allows a page the browser marks same-origin, as behind a proxy that rewrites Host', () => {
    const proxied = { host: '127.0.0.1:9200' };
    expect(isOriginAllowed('https://node.example', { ...proxied, 'sec-fetch-site': 'same-origin' }, AUTH_ON)).toBe(true);
    expect(isOriginAllowed('https://node.example', { ...proxied, 'sec-fetch-site': 'same-site' }, AUTH_ON)).toBe(false);
    expect(isOriginAllowed('https://node.example', { ...proxied, 'sec-fetch-site': 'cross-site' }, AUTH_ON)).toBe(false);
    expect(isOriginAllowed('https://node.example', { ...proxied, 'sec-fetch-site': 'none' }, AUTH_ON)).toBe(false);
    expect(isOriginAllowed('https://node.example', proxied, AUTH_ON)).toBe(false);
  });

  it('allows a loopback page calling a loopback address only with authentication on or corsOrigins "*"', () => {
    const starOff: RequestOriginPolicy = { allowlist: '*', authEnabled: false };
    expect(isOriginAllowed('http://localhost:5173', { host: '127.0.0.1:9200' }, AUTH_ON)).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:3000', { host: 'localhost:9200' }, AUTH_OFF)).toBe(false);
    expect(isOriginAllowed('http://[::1]:5173', { host: '[::1]:9200' }, AUTH_OFF)).toBe(false);
    expect(isOriginAllowed('http://127.0.0.1:3000', { host: 'localhost:9200' }, starOff)).toBe(true);
    expect(isOriginAllowed('http://[::1]:5173', { host: '[::1]:9200' }, starOff)).toBe(true);
    expect(isOriginAllowed('http://localhost:5173', { host: '192.168.1.20:9200' }, AUTH_ON)).toBe(false);
    expect(isOriginAllowed('http://localhost:5173', {}, AUTH_ON)).toBe(false);
    expect(isOriginAllowed('https://node.example', { host: '127.0.0.1:9200' }, AUTH_ON)).toBe(false);
  });

  it.each([
    'null', '', 'file://', 'chrome-extension://abcdefghijklmnop', 'http://localhost:9200/',
    'http://localhost:9200/ui', 'HTTP://LOCALHOST:9200', 'http://localhost:80', 'http://user@localhost:9200',
    'http://localhost:9200, http://localhost:9200', 'localhost:9200',
  ])('refuses the Origin %j unless corsOrigins is "*" with authentication on', (origin) => {
    const host = { host: 'localhost:9200' };
    expect(isOriginAllowed(origin, host, AUTH_ON)).toBe(false);
    expect(isOriginAllowed(origin, host, AUTH_OFF)).toBe(false);
    expect(isOriginAllowed(origin, { ...host, 'sec-fetch-site': 'same-origin' }, AUTH_ON)).toBe(false);
    expect(isOriginAllowed(origin, host, { allowlist: '*', authEnabled: false })).toBe(false);
    expect(isOriginAllowed(origin, host, { allowlist: '*', authEnabled: true })).toBe(true);
  });

  it('allows an origin on the allowlist whatever its scheme, but never null', () => {
    const listed: RequestOriginPolicy = { allowlist: ['chrome-extension://abcdefghijklmnop', 'null'], authEnabled: true };
    expect(isOriginAllowed('chrome-extension://abcdefghijklmnop', { host: '127.0.0.1:9200' }, listed)).toBe(true);
    expect(isOriginAllowed('chrome-extension://other', { host: '127.0.0.1:9200' }, listed)).toBe(false);
    expect(isOriginAllowed('null', { host: '127.0.0.1:9200' }, listed)).toBe(false);
    expect(isOriginAllowed('null', { host: '127.0.0.1:9200' }, { ...listed, authEnabled: false })).toBe(false);
  });

  it('treats corsOrigins "*" as every origin with authentication on, and as loopback pages only with it off', () => {
    const other = { host: '127.0.0.1:9200' };
    expect(isOriginAllowed('https://other.example', other, { allowlist: '*', authEnabled: true })).toBe(true);
    expect(isOriginAllowed('https://other.example', other, { allowlist: '*', authEnabled: false })).toBe(false);
    expect(isOriginAllowed('http://localhost:5173', other, { allowlist: '*', authEnabled: false })).toBe(true);
    expect(isOriginAllowed('http://127.0.0.1:9200', other, { allowlist: '*', authEnabled: false })).toBe(true);
  });
});

describe('requestOriginRefusal', () => {
  const foreign = { host: '127.0.0.1:9200', origin: 'https://other.example' };

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('refuses %s from an origin that is not allowed', (method) => {
    expect(requestOriginRefusal(req(method, foreign), AUTH_ON)?.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(requestOriginRefusal(req(method, foreign), AUTH_OFF)?.code).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('refuses it with a bearer token as well: the token is checked after these rules', () => {
    const withToken = { ...foreign, authorization: 'Bearer some-token' };
    expect(requestOriginRefusal(req('POST', withToken), AUTH_ON)?.code).toBe('ORIGIN_NOT_ALLOWED');
    const crossSite = { ...withToken, 'sec-fetch-site': 'cross-site' };
    expect(requestOriginRefusal(req('POST', crossSite), AUTH_ON)?.code).toBe('ORIGIN_NOT_ALLOWED');
  });

  it('refuses Origin null, except where corsOrigins "*" with authentication on allowed it before', () => {
    const fromNull = req('POST', { host: '127.0.0.1:9200', origin: 'null' });
    expect(requestOriginRefusal(fromNull, AUTH_ON)?.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(requestOriginRefusal(fromNull, AUTH_OFF)?.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(requestOriginRefusal(fromNull, { allowlist: '*', authEnabled: false })?.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(requestOriginRefusal(fromNull, { allowlist: '*', authEnabled: true })).toBeUndefined();
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('leaves %s from any origin to the rest of the handler', (method) => {
    expect(requestOriginRefusal(req(method, foreign), AUTH_ON)).toBeUndefined();
    expect(requestOriginRefusal(req(method, foreign), AUTH_OFF)).toBeUndefined();
    expect(requestOriginRefusal(req(method, { ...foreign, origin: 'null' }), AUTH_OFF)).toBeUndefined();
  });

  it('accepts a request without an Origin header, as the CLI and other programs send it', () => {
    expect(requestOriginRefusal(req('POST', { host: '127.0.0.1:9200' }), AUTH_ON)).toBeUndefined();
    expect(requestOriginRefusal(req('POST', { host: 'localhost:9200' }), AUTH_OFF)).toBeUndefined();
    expect(requestOriginRefusal(req('DELETE', {}), AUTH_ON)).toBeUndefined();
  });

  it('accepts the node\'s own pages, on loopback and on another address', () => {
    expect(requestOriginRefusal(req('POST', { host: '127.0.0.1:9200', origin: 'http://127.0.0.1:9200' }), AUTH_OFF))
      .toBeUndefined();
    expect(requestOriginRefusal(req('POST', { host: '[::1]:9200', origin: 'http://[::1]:9200' }), AUTH_OFF))
      .toBeUndefined();
    expect(requestOriginRefusal(req('POST', { host: '10.0.0.5:9200', origin: 'http://10.0.0.5:9200' }), AUTH_ON))
      .toBeUndefined();
  });

  it('refuses a POST from another loopback port with authentication off, unless corsOrigins is "*"', () => {
    const otherPort = { host: '127.0.0.1:9200', origin: 'http://127.0.0.1:8080' };
    expect(requestOriginRefusal(req('POST', otherPort), AUTH_OFF)?.code).toBe('ORIGIN_NOT_ALLOWED');
    expect(requestOriginRefusal(req('POST', otherPort), { allowlist: '*', authEnabled: false })).toBeUndefined();
    expect(requestOriginRefusal(req('POST', otherPort), AUTH_ON)).toBeUndefined();
  });

  it('refuses every method with authentication off when Host names no loopback address', () => {
    const names = [
      'node.example:9200', '0.0.0.0:9200', '192.168.1.20:9200', 'localhost.example.com:9200',
      // Names that only look like a loopback address.
      '127.0.0.1.example.com:9200', '127.1.example.com:9200', 'localhost.:9200',
    ];
    for (const host of names) {
      for (const method of ['GET', 'HEAD', 'OPTIONS', 'POST']) {
        expect(requestOriginRefusal(req(method, { host }), AUTH_OFF)?.code).toBe('HOST_NOT_LOOPBACK');
      }
    }
    expect(requestOriginRefusal(req('GET', {}), AUTH_OFF)?.code).toBe('HOST_NOT_LOOPBACK');
    const sameName = { host: 'node.example:9200', origin: 'http://node.example:9200' };
    expect(requestOriginRefusal(req('POST', sameName), AUTH_OFF)?.code).toBe('HOST_NOT_LOOPBACK');
    expect(requestOriginRefusal(req('POST', { ...sameName, 'sec-fetch-site': 'same-origin' }), AUTH_OFF)?.code)
      .toBe('HOST_NOT_LOOPBACK');
  });

  it('leaves Host alone with authentication on', () => {
    expect(requestOriginRefusal(req('GET', { host: 'node.example:9200' }), AUTH_ON)).toBeUndefined();
    expect(requestOriginRefusal(req('POST', { host: 'node.example' }), AUTH_ON)).toBeUndefined();
    expect(requestOriginRefusal(req('POST', { host: 'node.example', origin: 'https://node.example' }), AUTH_ON))
      .toBeUndefined();
  });

  it('says how to allow a page or reach the node', () => {
    expect(requestOriginRefusal(req('POST', foreign), AUTH_ON)?.error).toMatch(/Add the page's origin to corsOrigins/);
    expect(requestOriginRefusal(req('GET', { host: 'node.example' }), AUTH_OFF)?.error)
      .toMatch(/Turn authentication on to reach it under another name/);
  });
});

describe('answerRequestOriginRules behind a node:http server', () => {
  let server: Server;
  let port: number;
  let policy: RequestOriginPolicy & { corsOrigin: string | null };

  beforeAll(async () => {
    server = createServer((incoming, res) => {
      const origin = incoming.headers.origin;
      const corsOrigin = policy.allowlist === '*'
        ? '*'
        : (origin && policy.allowlist.includes(origin) ? origin : null);
      if (answerRequestOriginRules(incoming, res, { ...policy, corsOrigin })) return;
      res.writeHead(200, { 'Content-Type': 'text/plain' }).end('passed');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
  });

  /** Sends one request with exactly these headers (Host included) and returns what came back. */
  function send(method: string, headers: Record<string, string>) {
    return new Promise<{ status: number; headers: IncomingHttpHeaders; body: string }>((resolve, reject) => {
      const outgoing = request({ host: '127.0.0.1', port, method, path: '/api/query', headers }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      });
      outgoing.on('error', reject);
      outgoing.end(method === 'POST' ? '{}' : undefined);
    });
  }

  it('answers a refused request with 403 and a JSON error', async () => {
    policy = { allowlist: LOOPBACK_ALLOWLIST, authEnabled: true, corsOrigin: null };
    const res = await send('POST', { Host: `127.0.0.1:${port}`, Origin: 'https://other.example' });
    expect(res.status).toBe(403);
    expect(res.headers['content-type']).toBe('application/json');
    expect(res.headers['access-control-allow-origin']).toBeUndefined();
    expect(JSON.parse(res.body)).toMatchObject({ code: 'ORIGIN_NOT_ALLOWED' });
  });

  it('sends the CORS headers with the refusal when the allowlist resolves the origin', async () => {
    policy = { allowlist: '*', authEnabled: false, corsOrigin: null };
    const res = await send('POST', { Host: `127.0.0.1:${port}`, Origin: 'https://other.example' });
    expect(res.status).toBe(403);
    expect(res.headers['access-control-allow-origin']).toBe('*');
    expect(JSON.parse(res.body)).toMatchObject({ code: 'ORIGIN_NOT_ALLOWED' });
  });

  it('refuses a Host that is not loopback with authentication off', async () => {
    policy = { allowlist: LOOPBACK_ALLOWLIST, authEnabled: false, corsOrigin: null };
    const res = await send('GET', { Host: `node.example:${port}` });
    expect(res.status).toBe(403);
    expect(JSON.parse(res.body)).toMatchObject({ code: 'HOST_NOT_LOOPBACK' });
    expect((await send('GET', { Host: `localhost:${port}` })).body).toBe('passed');
  });

  it('passes on what it does not decide', async () => {
    policy = { allowlist: LOOPBACK_ALLOWLIST, authEnabled: false, corsOrigin: null };
    expect((await send('POST', { Host: `127.0.0.1:${port}` })).body).toBe('passed');
    expect((await send('POST', { Host: `127.0.0.1:${port}`, Origin: `http://127.0.0.1:${port}` })).body).toBe('passed');
    expect((await send('GET', { Host: `127.0.0.1:${port}`, Origin: 'https://other.example' })).body).toBe('passed');
  });

  it('answers preflights as before', async () => {
    policy = { allowlist: LOOPBACK_ALLOWLIST, authEnabled: true, corsOrigin: null };
    const preflight = { 'Access-Control-Request-Method': 'POST' };
    const refused = await send('OPTIONS', { Host: `127.0.0.1:${port}`, Origin: 'https://other.example', ...preflight });
    expect(refused.status).toBe(403);
    expect(refused.body).toBe('');
    expect(refused.headers['access-control-allow-origin']).toBeUndefined();

    const allowed = await send('OPTIONS', { Host: `127.0.0.1:${port}`, Origin: 'http://localhost:9200', ...preflight });
    expect(allowed.status).toBe(204);
    expect(allowed.headers['access-control-allow-origin']).toBe('http://localhost:9200');
    expect(allowed.headers['access-control-allow-methods']).toBe('GET, POST, PUT, DELETE, OPTIONS');
    expect(allowed.headers['access-control-allow-headers']).toBe(AGENT_HTTP_HEADERS);

    policy = { allowlist: '*', authEnabled: true, corsOrigin: null };
    const open = await send('OPTIONS', { Host: `127.0.0.1:${port}`, Origin: 'https://other.example', ...preflight });
    expect(open.status).toBe(204);
    expect(open.headers['access-control-allow-origin']).toBe('*');
  });
});
