import { createServer, get, type Server, type ServerResponse } from 'node:http';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { raceShutdownWithTimeout } from '../src/daemon/shutdown.js';
import {
  buildProducerQuiescentTeardownSteps,
  runProducerQuiescentTeardown,
} from '../src/daemon/teardown.js';
import {
  closeDaemonHttpServer,
  createDaemonDetachedResponseRegistry,
  createDaemonSseRegistry,
  type DaemonDetachedResponseRegistry,
} from '../src/daemon/http-lifecycle.js';
import type { RoutePlugin } from '../src/daemon/plugin-api.js';
import {
  openEventStream,
  startLiveDaemon,
  stopLiveDaemon,
  type LiveDaemon,
} from './helpers/live-daemon.js';

async function listen(server: Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('server did not bind');
  return address.port;
}

function requestBody(port: number): Promise<string> {
  return new Promise<string>((resolve) => {
    const request = get({
      host: '127.0.0.1',
      port,
      path: '/slow',
      agent: false,
    }, (response) => {
      let body = '';
      response.setEncoding('utf8');
      response.on('data', (chunk) => { body += chunk; });
      response.on('end', () => resolve(body));
    });
    request.on('error', () => resolve('connection-cut-off'));
  });
}

function shutdownCleanup(
  server: Server,
  stopDependencies: () => void,
  detachedResponses: DaemonDetachedResponseRegistry = createDaemonDetachedResponseRegistry(),
): Promise<void> {
  const noop = async () => undefined;
  return runProducerQuiescentTeardown(buildProducerQuiescentTeardownSteps({
    stopSemanticRuntime: async () => {},
    closeHttpServer: () => closeDaemonHttpServer(server, detachedResponses),
    closeEntitySearch: noop,
    closeLocalLlm: noop,
    drainCatchupJobs: async () => undefined,
    flushTelemetry: noop,
    stopPublisherRuntime: noop,
    stopPromoteWorker: noop,
    closeCatchupRunner: noop,
    stopAgent: async () => { stopDependencies(); },
    stopRpcUsageTelemetry: noop,
    stopTelemetry: noop,
    log: () => undefined,
  })).then(() => undefined);
}

describe('HTTP callback draining during bounded shutdown', () => {
  it('keeps healthy SSE clients live while pruning and closing broken streams', () => {
    const registry = createDaemonSseRegistry();
    const writes: string[] = [];
    let healthyEnds = 0;
    const healthy = {
      write: (message: string) => { writes.push(message); },
      end: () => { healthyEnds += 1; },
    } as unknown as ServerResponse;
    const brokenWrite = {
      write: () => { throw new Error('stream write failed'); },
      end: () => { throw new Error('pruned stream must not be closed twice'); },
    } as unknown as ServerResponse;
    const brokenEnd = {
      write: () => undefined,
      end: () => { throw new Error('stream close failed'); },
    } as unknown as ServerResponse;

    registry.add(healthy);
    registry.add(brokenWrite);
    expect(registry.size).toBe(1);
    registry.broadcast('event: test\n\n');
    expect(writes).toEqual(['event: connected\ndata: {}\n\n', 'event: test\n\n']);
    expect(registry.size).toBe(1);

    registry.delete(healthy);
    expect(registry.size).toBe(0);
    registry.add(healthy);
    registry.add(brokenEnd);
    expect(() => registry.closeAll()).not.toThrow();
    expect(healthyEnds).toBe(1);
    expect(registry.size).toBe(0);
  });

  it('ends the real daemon SSE stream and exits cleanly before its hard timeout', async () => {
    let daemon: LiveDaemon | undefined;
    let stream: Awaited<ReturnType<typeof openEventStream>> | undefined;
    try {
      daemon = await startLiveDaemon({
        authEnabled: false,
        extraConfig: { chain: { type: 'mock' } },
        env: { DKG_SHUTDOWN_HARD_TIMEOUT_MS: '5000' },
      });
      stream = await openEventStream(daemon);
      const exited = new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('daemon did not exit before deadline')), 6_000);
        daemon!.child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      const shutdownStartedAt = Date.now();

      expect(daemon.child.kill('SIGTERM')).toBe(true);
      await expect(stream.closed).resolves.toBeUndefined();
      await expect(exited).resolves.toBe(0);
      expect(Date.now() - shutdownStartedAt).toBeLessThan(5_000);
    } finally {
      stream?.close();
      await stopLiveDaemon(daemon);
    }
  }, 90_000);

  it('force-exits a real daemon at the configured hard timeout', async () => {
    let daemon: LiveDaemon | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    try {
      daemon = await startLiveDaemon({
        authEnabled: false,
        extraConfig: { chain: { type: 'mock' } },
        env: { DKG_SHUTDOWN_HARD_TIMEOUT_MS: '5000' },
        prepareHome: async (home) => {
          const pluginPath = join(home, 'blocking-shutdown-plugin.mjs');
          await writeFile(pluginPath, `
            export default {
              name: 'blocking-shutdown-test',
              async handle({ req, res }) {
                if (req.url !== '/api/test/block-shutdown') return;
                res.writeHead(200, { 'Content-Type': 'text/plain' });
                res.write('started');
                await new Promise((resolve) => setTimeout(resolve, 30000));
                res.end('finished');
              },
            };
          `);
          const configPath = join(home, 'config.json');
          const config = JSON.parse(await readFile(configPath, 'utf8')) as Record<string, unknown>;
          config.routePlugins = [pluginPath];
          await writeFile(configPath, JSON.stringify(config));
        },
      });
      const response = await fetch(`${daemon.base}/api/test/block-shutdown`);
      expect(response.status).toBe(200);
      reader = response.body!.getReader();
      const firstChunk = await reader.read();
      expect(new TextDecoder().decode(firstChunk.value)).toContain('started');

      const exited = new Promise<number | null>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error('daemon did not honor the configured shutdown timeout')),
          10_000,
        );
        daemon!.child.once('exit', (code) => {
          clearTimeout(timer);
          resolve(code);
        });
      });
      const shutdownStartedAt = Date.now();

      expect(daemon.child.kill('SIGTERM')).toBe(true);
      await expect(exited).resolves.toBe(100);
      const elapsedMs = Date.now() - shutdownStartedAt;
      expect(elapsedMs).toBeGreaterThanOrEqual(4_500);
      expect(elapsedMs).toBeLessThan(10_000);
    } finally {
      await reader?.cancel().catch(() => {});
      await stopLiveDaemon(daemon);
    }
  }, 90_000);

  it('ends a plugin-provided SSE stream and reaches dependency cleanup', async () => {
    const detachedResponses = createDaemonDetachedResponseRegistry();
    let markConnected!: () => void;
    const connected = new Promise<void>((resolve) => { markConnected = resolve; });
    const downstreamSteps: string[] = [];
    const plugin: RoutePlugin = {
      name: 'shutdown-stream',
      handle({ res }) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          Connection: 'keep-alive',
        });
        res.write('event: connected\ndata: {}\n\n');
      },
    };
    const server = createServer(async (request, response) => {
      try {
        await plugin.handle({ req: request, res: response } as any);
      } finally {
        detachedResponses.track(response);
        markConnected();
      }
    });
    const port = await listen(server);
    let markClosed!: () => void;
    const closed = new Promise<void>((resolve) => { markClosed = resolve; });
    const request = get({ host: '127.0.0.1', port, path: '/api/events', agent: false }, (response) => {
      response.resume();
      response.once('end', markClosed);
    });
    request.once('error', markClosed);
    await connected;
    expect(detachedResponses.size).toBe(1);

    const noop = async () => undefined;
    const cleanup = runProducerQuiescentTeardown(buildProducerQuiescentTeardownSteps({
    stopSemanticRuntime: async () => {},
      closeHttpServer: () => closeDaemonHttpServer(server, detachedResponses),
      closeEntitySearch: noop,
    closeLocalLlm: noop,
      drainCatchupJobs: async () => undefined,
      flushTelemetry: noop,
      stopPublisherRuntime: noop,
      stopPromoteWorker: noop,
      closeCatchupRunner: noop,
      stopAgent: async () => { downstreamSteps.push('agent'); },
      stopRpcUsageTelemetry: async () => { downstreamSteps.push('rpc-usage'); },
      stopTelemetry: async () => { downstreamSteps.push('telemetry'); },
      log: () => undefined,
    })).then(() => undefined);

    await expect(raceShutdownWithTimeout(cleanup, 250, () => undefined))
      .resolves.toEqual({ forced: false });
    await closed;
    expect(detachedResponses.size).toBe(0);
    expect(downstreamSteps).toEqual(['agent', 'rpc-usage', 'telemetry']);
  });

  it('lets an in-flight callback complete within a longer budget before dependencies stop', async () => {
    let dependenciesStopped = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const server = createServer((_request, response) => {
      markStarted();
      response.setHeader('Connection', 'close');
      setTimeout(() => response.end(dependenciesStopped ? 'dependencies-stopped' : 'completed'), 30);
    });
    const port = await listen(server);
    const body = requestBody(port);
    await started;

    const cleanup = shutdownCleanup(server, () => { dependenciesStopped = true; });
    await expect(raceShutdownWithTimeout(cleanup, 250, () => undefined))
      .resolves.toEqual({ forced: false });
    await expect(body).resolves.toBe('completed');
    expect(dependenciesStopped).toBe(true);
  });

  it('returns the forced outcome while an over-budget callback is still pending', async () => {
    let callbackCompleted = false;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => { markStarted = resolve; });
    const server = createServer((_request, response) => {
      markStarted();
      response.setHeader('Connection', 'close');
      setTimeout(() => {
        callbackCompleted = true;
        response.end('too-late');
      }, 150);
    });
    const port = await listen(server);
    const body = requestBody(port);
    await started;

    const cleanup = shutdownCleanup(server, () => undefined);
    await expect(raceShutdownWithTimeout(cleanup, 20, () => undefined))
      .resolves.toEqual({ forced: true });
    expect(callbackCompleted).toBe(false);

    server.closeAllConnections();
    await body;
    await cleanup;
  });
});
