// SPDX-License-Identifier: Apache-2.0
//
// The daemon's rules for a request's Origin and Host headers, applied before it
// authenticates the request:
//
// - A CORS preflight (OPTIONS) is answered here as before: 204 for an allowed
//   origin, and 403 for any other unless corsOrigins is "*".
// - A request that can change state (any method but GET, HEAD and OPTIONS)
//   and carries an Origin header is refused unless that origin is allowed
//   (`isOriginAllowed`). Clients that send no Origin header, such as the CLI,
//   the SDKs and the MCP server, are not affected.
// - With API authentication off, a request whose Host header doesn't name a
//   loopback address is refused, whatever its method.
import type { IncomingHttpHeaders, IncomingMessage, ServerResponse } from 'node:http';
import { AGENT_HTTP_HEADERS } from '../agent-http-auth.js';
import { isLoopbackApiHost } from './api-host.js';
import { hostIsLocal, jsonResponse } from './http-utils.js';
import type { CorsAllowlist } from './state.js';

/** Methods that only read. Every other method can change the node's state. */
const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/** The default port of each scheme an origin may use. */
const DEFAULT_PORTS: Readonly<Record<string, string>> = { 'http:': '80', 'https:': '443' };

export interface RequestOriginPolicy {
  /** The CORS allowlist the daemon built from `corsOrigins` and `apiHost`. */
  readonly allowlist: CorsAllowlist;
  /** Whether API authentication is on (`auth.enabled` isn't false). */
  readonly authEnabled: boolean;
}

export interface RequestOriginRefusal {
  readonly code: 'ORIGIN_NOT_ALLOWED' | 'HOST_NOT_LOOPBACK';
  readonly error: string;
}

type RequestHeadersView = Pick<IncomingMessage, 'method' | 'headers'>;

/**
 * A Host header as a URL, or `undefined` when it isn't a bare `host[:port]`.
 * The URL parser does the work; the pattern only keeps out the parts a Host
 * header never has (a path, query, fragment, credentials, percent-encoding or
 * whitespace).
 */
function hostUrl(host: string | undefined): URL | undefined {
  if (typeof host !== 'string' || host === '' || /[\s/?#@\\%]/.test(host)) return undefined;
  try {
    return new URL(`http://${host}`);
  } catch {
    return undefined;
  }
}

/**
 * Whether a Host header names a loopback address: `localhost`, an address in
 * 127.0.0.0/8 or `[::1]`, with any port. A missing or malformed header, and
 * every other name, don't.
 */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (hostIsLocal(host)) return true;
  const url = hostUrl(host);
  return url !== undefined && isLoopbackApiHost(url.hostname);
}

/** An Origin header as a URL, when it is a serialized http or https origin. */
function originUrl(origin: string): URL | undefined {
  try {
    const url = new URL(origin);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined;
    // A serialized origin is scheme://host[:port] only, as browsers send it.
    return url.origin === origin ? url : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Whether the origin names the host the request was sent to: the same host
 * name and port. The scheme isn't compared: the daemon serves plain HTTP, and
 * behind a proxy that terminates TLS the node UI's origin is https while the
 * request reaches the daemon over http. A Host header without a port means the
 * default port of the origin's scheme.
 */
function isSameHost(origin: URL, host: string | undefined): boolean {
  const target = hostUrl(host);
  if (target === undefined || target.hostname !== origin.hostname) return false;
  const explicitPort = /:(\d+)$/.exec(host ?? '')?.[1];
  const defaultPort = DEFAULT_PORTS[origin.protocol];
  const originPort = origin.port || defaultPort;
  const targetPort = explicitPort === undefined ? defaultPort : String(Number(explicitPort));
  return originPort === targetPort;
}

/**
 * Whether a request that can change state may come from this origin:
 * - an origin on the corsOrigins allowlist, whatever its scheme, but never
 *   `null`;
 * - any origin when the allowlist is "*" and API authentication is on, as
 *   before; with authentication off, "*" allows only what the rules below do;
 * - the host the request was sent to, such as the node UI served by this node;
 * - a page the browser says is on the origin it called (`Sec-Fetch-Site:
 *   same-origin`, which page scripts can't set), such as the node UI behind a
 *   reverse proxy that rewrites Host to the daemon's own address;
 * - with API authentication on, or with corsOrigins "*", a loopback origin
 *   calling a loopback address, such as a development server or tool on
 *   another local port.
 * Otherwise `Origin: null`, a repeated Origin and anything that isn't a
 * serialized http or https origin are refused.
 */
export function isOriginAllowed(
  origin: string,
  headers: Pick<IncomingHttpHeaders, 'host' | 'sec-fetch-site'>,
  policy: RequestOriginPolicy,
): boolean {
  if (policy.allowlist === '*' ? policy.authEnabled : origin !== 'null' && policy.allowlist.includes(origin)) {
    return true;
  }
  const url = originUrl(origin);
  if (url === undefined) return false;
  if (isSameHost(url, headers.host)) return true;
  if (headers['sec-fetch-site'] === 'same-origin') return true;
  return (policy.authEnabled || policy.allowlist === '*')
    && isLoopbackApiHost(url.hostname) && isLoopbackHostHeader(headers.host);
}

/** Why the Origin and Host rules refuse the request, or `undefined` when they don't. */
export function requestOriginRefusal(
  req: RequestHeadersView,
  policy: RequestOriginPolicy,
): RequestOriginRefusal | undefined {
  if (!policy.authEnabled && !isLoopbackHostHeader(req.headers.host)) {
    return {
      code: 'HOST_NOT_LOOPBACK',
      error: 'API authentication is off, so this node answers only requests sent to a loopback address, '
        + 'such as 127.0.0.1 or localhost. Turn authentication on to reach it under another name.',
    };
  }
  const origin = req.headers.origin;
  if (READ_METHODS.has((req.method ?? 'GET').toUpperCase()) || origin === undefined) return undefined;
  if (isOriginAllowed(origin, req.headers, policy)) return undefined;
  return {
    code: 'ORIGIN_NOT_ALLOWED',
    error: 'Requests that change state are accepted from this node\'s own pages, from the origins in '
      + 'corsOrigins, and from loopback pages when API authentication is on or corsOrigins is "*". '
      + 'Origin null is not accepted, even when corsOrigins lists it. Add the page\'s origin to corsOrigins '
      + 'to allow it.',
  };
}

/**
 * Answers the requests these rules decide: a refused request (403 with a JSON
 * error) and a CORS preflight. Returns whether it answered; when it didn't,
 * the request goes on to authentication and its route.
 */
export function answerRequestOriginRules(
  req: RequestHeadersView,
  res: ServerResponse,
  policy: RequestOriginPolicy & {
    /** The request's origin as the allowlist resolved it (`resolveCorsOrigin`), or null. */
    readonly corsOrigin: string | null;
  },
): boolean {
  const refusal = requestOriginRefusal(req, policy);
  if (refusal !== undefined) {
    jsonResponse(res, 403, { error: refusal.error, code: refusal.code }, policy.corsOrigin);
    return true;
  }
  if (req.method !== 'OPTIONS') return false;
  if (!policy.corsOrigin && policy.allowlist !== '*') {
    res.writeHead(403).end();
    return true;
  }
  res.writeHead(204, {
    ...(policy.corsOrigin ? { 'Access-Control-Allow-Origin': policy.corsOrigin } : {}),
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': AGENT_HTTP_HEADERS,
  });
  res.end();
  return true;
}
