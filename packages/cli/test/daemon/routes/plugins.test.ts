import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import type { ServerResponse } from 'node:http';
import type { RequestContext } from '../../../src/daemon/routes/context.js';
import type { RoutePlugin } from '../../../src/daemon/plugin-api.js';
import { handlePluginRoutes } from '../../../src/daemon/routes/plugins.js';
import { createRequestActor } from '../../../src/daemon/routes/context.js';
import { requestAuthentication } from '../../_helpers/request-authentication.js';
import {
  createInitialPublisherState,
  type PublisherRuntime,
  type PublisherState,
} from '../../../src/publisher-runner.js';

interface FakeRes {
  writableEnded: boolean;
  headersSent: boolean;
  destroyed: boolean;
  statusCode: number;
  headers: Record<string, string | number | string[]>;
  body: string;
  writeHead: (status: number, headers?: Record<string, string | number | string[]>) => FakeRes;
  write: (chunk: string) => boolean;
  end: (chunk?: string) => void;
  destroy: (err?: Error) => void;
  setHeader: (k: string, v: string) => void;
  getHeader: (k: string) => string | undefined;
}

function makeRes(): FakeRes {
  const res: FakeRes = {
    writableEnded: false,
    headersSent: false,
    destroyed: false,
    statusCode: 200,
    headers: {},
    body: '',
    writeHead(status, headers) {
      if (res.headersSent) {
        throw new Error('ERR_HTTP_HEADERS_SENT');
      }
      res.statusCode = status;
      if (headers) Object.assign(res.headers, headers);
      res.headersSent = true;
      return res;
    },
    write(chunk: string) {
      if (!res.headersSent) res.headersSent = true;
      res.body += chunk;
      return true;
    },
    end(chunk?: string) {
      if (typeof chunk === 'string') res.body += chunk;
      if (!res.headersSent) res.headersSent = true;
      res.writableEnded = true;
    },
    destroy() {
      // Mirrors Node's ServerResponse.destroy(): socket aborted, no clean
      // terminator chunk. `writableEnded` stays false (no graceful end).
      res.destroyed = true;
    },
    setHeader(k, v) { res.headers[k] = v; },
    getHeader(k) { return res.headers[k] as string | undefined; },
  };
  return res;
}

/** The plugins here open the path they are asked on; test/route-access.test.ts has the others. */
const DECLARED: RoutePlugin['routes'] = [{ methods: 'GET', path: '/api/test', access: 'token' }];

function makeCtx(
  routePlugins: RoutePlugin[],
  res = makeRes(),
  publisherState: PublisherState = createInitialPublisherState({}),
): {
  ctx: RequestContext;
  res: FakeRes;
} {
  const ctx = {
    req: { method: 'GET' } as never,
    res: res as unknown as ServerResponse,
    routePlugins: routePlugins.map((plugin) => ({ routes: DECLARED, ...plugin })),
    path: '/api/test',
    publisherState,
    actor: createRequestActor(
      requestAuthentication({ kind: 'anonymous' }),
      () => 'did:dkg:agent:default',
    ),
  } as unknown as RequestContext;
  return { ctx, res };
}

const pluginKeys = [
  'req', 'res', 'agent', 'publisherControl',
  'publisherState', 'config', 'rfc64Catalog', 'rfc64CatalogActivationState',
  'rfc64PublicCatalog', 'startedAt', 'dashDb', 'opWallets',
  'network', 'tracker', 'memoryManager', 'bridgeAuthToken',
  'nodeVersion', 'nodeCommit', 'catchupTracker', 'extractionRegistry',
  'fileStore', 'extractionStatus', 'assertionImportLocks', 'vectorStore',
  'embeddingProvider', 'entitySearch', 'validTokens', 'apiHost',
  'apiPortRef', 'routePlugins', 'admission', 'eventLoopDelay',
  'localLlm', 'routeRpcTransport', 'semanticRuntimeHost', 'ensureSemanticRuntime',
  'marketplace', 'marketplaceGateway', 'marketplaceSeller', 'url',
  'path', 'actor', 'authentication', 'requestAgentAddress',
  'emitMemoryGraphChanged', 'emitNotification', 'requestToken', 'requestIdentity',
  'publisherRuntime', 'publisherAvailability',
] as const satisfies readonly (keyof import('../../../src/daemon/plugin-api.js').RequestContext)[];

describe('handlePluginRoutes', () => {
  it('projects the published keys only, including the optional identity alias', async () => {
    let received: Parameters<RoutePlugin['handle']>[0] | undefined;
    const { ctx } = makeCtx([{ name: 'capture', handle(value) { received = value; } }]);
    for (const key of pluginKeys) {
      if (!(key in ctx)) Object.defineProperty(ctx, key, { enumerable: true, value: undefined });
    }
    const secret = Symbol('internal');
    Object.assign(ctx, { [secret]: true });
    Object.defineProperty(ctx, 'futureInternal', {
      enumerable: true,
      get: () => { throw new Error('read an internal field'); },
    });
    await handlePluginRoutes(ctx);
    expect(Reflect.ownKeys(received!).sort()).toEqual([...pluginKeys].sort());
    expect(received?.requestIdentity).toEqual({ principal: { kind: 'anonymous' }, credentialToken: undefined });
  });

  // Throw-path tests would otherwise dump real stack traces from the
  // dispatcher's `console.error` breadcrumb. Hand-rolled capture (no vitest
  // mock API — nothing under test is faked): save/restore the real
  // console.error and record its calls; the "logs the plugin name" test
  // reads `errorCalls` directly.
  let errorCalls: unknown[][] = [];
  const originalConsoleError = console.error;
  beforeEach(() => {
    errorCalls = [];
    console.error = (...args: unknown[]) => {
      errorCalls.push(args);
    };
  });
  afterEach(() => {
    console.error = originalConsoleError;
  });

  it('keeps the deprecated plugin requestToken alias tied to the accepted credential', async () => {
    const seen: Array<string | undefined> = [];
    const plugin: RoutePlugin = {
      name: 'compat-request-token',
      handle(ctx) {
        expect(ctx.requestIdentity?.credentialToken).toBe(ctx.requestToken);
        seen.push(ctx.requestToken);
      },
    };
    const { ctx } = makeCtx([plugin]);
    (ctx as { actor: RequestContext['actor'] }).actor = createRequestActor(
      requestAuthentication({ kind: 'agent', agentAddress: 'did:dkg:agent:alice', token: 'accepted-agent-token' }),
      () => 'did:dkg:agent:default',
    );

    await handlePluginRoutes(ctx);

    expect(seen).toEqual(['accepted-agent-token']);
  });

  it('returns without writing when routePlugins is empty', async () => {
    const { ctx, res } = makeCtx([]);
    await handlePluginRoutes(ctx);
    expect(res.writableEnded).toBe(false);
    expect(res.body).toBe('');
  });

  it('stops at the first plugin that claims the request by writing', async () => {
    const calls: string[] = [];
    const first: RoutePlugin = {
      name: 'first',
      handle(c) {
        calls.push('first');
        c.res.writeHead(200, { 'Content-Type': 'application/json' });
        c.res.end('{"ok":true}');
      },
    };
    const second: RoutePlugin = {
      name: 'second',
      handle() {
        calls.push('second');
      },
    };
    const { ctx, res } = makeCtx([first, second]);
    await handlePluginRoutes(ctx);
    expect(calls).toEqual(['first']);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"ok":true}');
  });

  it('returns a 500 PluginError when a plugin throws and stops the chain', async () => {
    const calls: string[] = [];
    const thrower: RoutePlugin = {
      name: 'boom',
      handle() {
        calls.push('boom');
        throw new Error('intentional');
      },
    };
    const next: RoutePlugin = {
      name: 'next',
      handle() {
        calls.push('next');
      },
    };
    const { ctx, res } = makeCtx([thrower, next]);
    await handlePluginRoutes(ctx);
    expect(calls).toEqual(['boom']);
    expect(res.statusCode).toBe(500);
    const parsed = JSON.parse(res.body);
    expect(parsed).toEqual({
      error: 'PluginError',
      plugin: 'boom',
      message: 'intentional',
    });
  });

  it('does not emit a second response when a plugin throws after starting the response', async () => {
    const calls: string[] = [];
    const partialThenThrow: RoutePlugin = {
      name: 'half-written',
      handle(c) {
        calls.push('half-written');
        // headersSent=true, writableEnded=false, then throws.
        c.res.writeHead(200, { 'Content-Type': 'application/json' });
        c.res.write('{"partial":');
        throw new Error('mid-stream failure');
      },
    };
    const next: RoutePlugin = {
      name: 'next',
      handle() {
        calls.push('next');
      },
    };
    const { ctx, res } = makeCtx([partialThenThrow, next]);
    await expect(handlePluginRoutes(ctx)).resolves.toBeUndefined();
    expect(calls).toEqual(['half-written']);
    // Status stays as the plugin wrote it — no overwrite-attempt 500.
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"partial":');
  });

  it('logs the plugin name and underlying error when a plugin throws', async () => {
    // Operators need a daemon-side breadcrumb (plugin name + error) — the client's 500 only carries the message.
    const thrower: RoutePlugin = {
      name: 'logging-test-plugin',
      handle() {
        throw new Error('boom-message');
      },
    };
    const { ctx } = makeCtx([thrower]);
    await handlePluginRoutes(ctx);

    expect(errorCalls.length).toBeGreaterThan(0);
    const joined = errorCalls
      .map((args) =>
        args
          .map((a) =>
            typeof a === 'string'
              ? a
              : a instanceof Error
              ? a.stack ?? a.message
              : JSON.stringify(a),
          )
          .join(' '),
      )
      .join('\n');
    expect(joined).toContain('logging-test-plugin');
    expect(joined).toContain('boom-message');
  });

  it('aborts the socket (not res.end) when a plugin throws after writeHead', async () => {
    // res.end() would emit a clean HTTP/1.1 terminator and clients/CDNs could cache the truncated body as 200.
    // Destroy the socket instead so the client sees ECONNRESET — visibly a failure.
    const partialThenThrow: RoutePlugin = {
      name: 'half-written-terminator',
      handle(c) {
        c.res.writeHead(200, { 'Content-Type': 'application/json' });
        c.res.write('{"partial":');
        throw new Error('mid-stream failure');
      },
    };
    const { ctx, res } = makeCtx([partialThenThrow]);
    await handlePluginRoutes(ctx);
    expect(res.headersSent).toBe(true);
    expect(res.destroyed).toBe(true);
    expect(res.writableEnded).toBe(false); // no clean terminator
    // Status / body claimed by the plugin — must not be overwritten.
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"partial":');
  });

  it('leaves a streaming response open when a plugin writes headers and returns without calling end', async () => {
    // Dispatcher must NOT call end() after normal return — `headersSent && !writableEnded` is intentional streaming (SSE etc.).
    const calls: string[] = [];
    const streamingPlugin: RoutePlugin = {
      name: 'sse-stream',
      handle(c) {
        calls.push('sse-stream');
        c.res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        c.res.write('event: connected\ndata: {}\n\n');
        // No end() — async writer would keep emitting via setInterval / event subscription.
      },
    };
    const followOn: RoutePlugin = {
      name: 'follow-on',
      handle() {
        calls.push('follow-on');
      },
    };
    const { ctx, res } = makeCtx([streamingPlugin, followOn]);
    await handlePluginRoutes(ctx);
    expect(calls).toEqual(['sse-stream']);
    expect(res.headersSent).toBe(true);
    // Stream stays alive — dispatcher never called end().
    expect(res.writableEnded).toBe(false);
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('event: connected\ndata: {}\n\n');
    // Follow-on must not run — top-of-iteration `headersSent` check stops the chain.
    expect(calls).not.toContain('follow-on');
  });

  it('stringifies a non-Error throw value (string, number, object) into the 500 message field', async () => {
    // The dispatcher does `err instanceof Error ? err.message : String(err)`.
    // A regression that called `.message` on a primitive would crash
    // the dispatcher with `TypeError: cannot read property of` and
    // hang the request without a response. Lock the contract that
    // any throw value is renderable.
    const stringThrower: RoutePlugin = {
      name: 'string-thrower',
      handle() { throw 'plain-string-throw' as unknown as Error; },
    };
    const { ctx, res } = makeCtx([stringThrower]);
    await handlePluginRoutes(ctx);
    expect(res.statusCode).toBe(500);
    const parsed = JSON.parse(res.body);
    expect(parsed).toEqual({
      error: 'PluginError',
      plugin: 'string-thrower',
      message: 'plain-string-throw',
    });
  });

  it('numeric throw renders to a stringified number in the 500 message', async () => {
    const numberThrower: RoutePlugin = {
      name: 'number-thrower',
      handle() { throw 42 as unknown as Error; },
    };
    const { ctx, res } = makeCtx([numberThrower]);
    await handlePluginRoutes(ctx);
    expect(res.statusCode).toBe(500);
    const parsed = JSON.parse(res.body);
    expect(parsed.message).toBe('42');
  });

  it('does NOT destroy or overwrite a fully-completed response when a plugin throws after end()', async () => {
    // writableEnded=true means the plugin already finalised the response
    // (e.g. wrote, ended, then errored on a follow-up async cleanup).
    // Calling res.destroy() at this point would either no-op (response
    // socket already returned) or, in Node ≥18, log a warning. The
    // dispatcher must NOT call destroy when writableEnded is true —
    // the response is already on the wire.
    const completedThenThrow: RoutePlugin = {
      name: 'late-throw',
      handle(c) {
        c.res.writeHead(200, { 'Content-Type': 'application/json' });
        c.res.end('{"ok":true}');
        throw new Error('post-end cleanup error');
      },
    };
    const { ctx, res } = makeCtx([completedThenThrow]);
    await handlePluginRoutes(ctx);
    // The response was completed: status / body / writableEnded all
    // reflect the plugin's first writes. destroyed must remain false.
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe('{"ok":true}');
    expect(res.writableEnded).toBe(true);
    expect(res.destroyed).toBe(false);
  });

  it('skips remaining plugins when an earlier plugin already finalised the response (top-of-iteration check)', async () => {
    // The `responseStarted` check at the TOP of the loop matters
    // when a plugin completes the response in handle() and a later
    // plugin would otherwise also try to write. Locks the
    // never-double-respond contract for the writableEnded=true axis.
    const calls: string[] = [];
    const finished: RoutePlugin = {
      name: 'finished',
      handle(c) {
        calls.push('finished');
        c.res.writeHead(204);
        c.res.end();
      },
    };
    const wouldOverwrite: RoutePlugin = {
      name: 'would-overwrite',
      handle(c) {
        calls.push('would-overwrite');
        c.res.writeHead(500); // would throw ERR_HTTP_HEADERS_SENT in real Node
      },
    };
    const { ctx, res } = makeCtx([finished, wouldOverwrite]);
    await handlePluginRoutes(ctx);
    expect(calls).toEqual(['finished']);
    expect(res.statusCode).toBe(204);
    expect(res.writableEnded).toBe(true);
  });

  it('falls through to the next plugin when one returns without writing', async () => {
    const calls: string[] = [];
    const skip: RoutePlugin = {
      name: 'skip',
      handle() {
        calls.push('skip');
      },
    };
    const handler: RoutePlugin = {
      name: 'handler',
      handle(c) {
        calls.push('handler');
        c.res.writeHead(201);
        c.res.end('done');
      },
    };
    const { ctx, res } = makeCtx([skip, handler]);
    await handlePluginRoutes(ctx);
    expect(calls).toEqual(['skip', 'handler']);
    expect(res.statusCode).toBe(201);
    expect(res.body).toBe('done');
  });

  it.each([
    {
      name: 'disabled',
      state: createInitialPublisherState({}),
      expectedRuntime: null,
      expectedAvailability: {
        available: false,
        reason: 'publisher_disabled',
        retryable: false,
        operatorActionRequired: true,
      },
    },
    {
      name: 'ready',
      state: {
        runtime: { walletIds: ['0xpublisher'] } as unknown as PublisherRuntime,
        availability: { available: true },
      } satisfies PublisherState,
      expectedRuntime: { walletIds: ['0xpublisher'] },
      expectedAvailability: { available: true },
    },
  ])('materializes legacy publisher aliases only at the plugin boundary ($name)', async ({
    state,
    expectedRuntime,
    expectedAvailability,
  }) => {
    let observed: {
      runtime: unknown;
      availability: unknown;
      canonicalState: PublisherState;
    } | undefined;
    const plugin: RoutePlugin = {
      name: 'legacy-publisher-context',
      handle(ctx) {
        observed = {
          runtime: ctx.publisherRuntime,
          availability: ctx.publisherAvailability,
          canonicalState: ctx.publisherState,
        };
        ctx.res.writeHead(204);
        ctx.res.end();
      },
    };
    const { ctx } = makeCtx([plugin], makeRes(), state);

    expect('publisherRuntime' in ctx).toBe(false);
    expect('publisherAvailability' in ctx).toBe(false);
    await handlePluginRoutes(ctx);

    expect(observed).toEqual({
      runtime: expectedRuntime,
      availability: expectedAvailability,
      canonicalState: state,
    });
    expect('publisherRuntime' in ctx).toBe(false);
    expect('publisherAvailability' in ctx).toBe(false);
  });
});
