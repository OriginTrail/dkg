// SPDX-License-Identifier: Apache-2.0
// Trial only: writes what the agents of a test file do, second by second: chain requests by method, store calls by agent and source, the event loop's longest wait, and every authority look.
import { appendFileSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { afterAll, afterEach, beforeEach } from 'vitest';
import { DKGAgent } from '../../src/index.js';

const now = performance.now.bind(performance), every = globalThis.setInterval, OUT = existsSync('/tmp/lane-out') ? `/tmp/lane-out/zz-detail-${process.pid}.jsonl` : join(tmpdir(), `zz-detail-${process.pid}.jsonl`);
const zero = now(), note = (entry: object) => appendFileSync(OUT, `${JSON.stringify({ t: Math.round(now() - zero), ...entry })}\n`);
let chain: Record<string, number> = {}, chainMs = 0, chainOpen = 0, store: Record<string, [number, number]> = {}, storeOpen = 0;
const context = JSON.parse(readFileSync(process.env.DKG_HARDHAT_CONTEXT_FILE!, 'utf8')), target = new URL(context.rpcUrl);
const server = createServer((incoming, outgoing) => {
  const parts: Buffer[] = [], at = now(); chainOpen += 1;
  incoming.on('data', (part) => parts.push(part)).on('end', () => {
    const body = Buffer.concat(parts); let method = '?';
    try { const json = JSON.parse(body.toString()); method = Array.isArray(json) ? `batch of ${json.length}` : json.method; } catch { /* not a call */ }
    chain[method] = (chain[method] ?? 0) + 1;
    const end = () => { chainOpen -= 1; chainMs += now() - at; };
    const forward = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname, method: incoming.method, headers: { ...incoming.headers, host: target.host } }, (answer) => { outgoing.writeHead(answer.statusCode ?? 500, answer.headers); answer.pipe(outgoing); answer.on('end', end); });
    forward.on('error', () => { end(); outgoing.writeHead(502); outgoing.end(); }); forward.end(body);
  });
});
await new Promise<void>((done) => server.listen(0, '127.0.0.1', done)); server.unref();
const file = join(mkdtempSync(join(tmpdir(), 'zz-detail-')), 'context.json');
writeFileSync(file, JSON.stringify({ ...context, rpcUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` })); process.env.DKG_HARDHAT_CONTEXT_FILE = file;
const loop = monitorEventLoopDelay({ resolution: 20 }); loop.enable();
const flush = () => { note({ chain, chainMs: Math.round(chainMs), chainOpen, store, storeOpen, loop: Math.round(loop.max / 1e6) }); chain = {}; chainMs = 0; store = {}; loop.reset(); };
every(flush, 1_000).unref();
beforeEach((test) => { note({ begins: test.task.name }); }); afterEach((test) => { note({ ends: test.task.name, state: test.task.result?.state }); }); afterAll(flush);

const proto = DKGAgent.prototype as any, { start, stop, resolveContextGraphSubscriptionBootstrapAuthority: look } = proto;
const watch = (agent: any) => {
  if (agent.zzWatched) return; agent.zzWatched = true; const name = agent.config?.name ?? '?';
  for (const method of ['query', 'insert', 'delete', 'update', 'deleteByPattern', 'deleteByPatternWithoutCount', 'dropGraph', 'hasGraph', 'listGraphs', 'countQuads']) {
    const inner = agent.store?.[method]; if (typeof inner !== 'function') continue;
    agent.store[method] = async (...args: any[]) => {
      const at = now(), source = args.map((arg) => (arg && typeof arg === 'object' && typeof arg.source === 'string' ? arg.source : '')).find(Boolean) ?? '-', key = `${name}|${method}|${source}`; storeOpen += 1;
      try { return await inner.apply(agent.store, args); } finally { storeOpen -= 1; const entry = store[key] ??= [0, 0]; entry[0] += 1; entry[1] += Math.round(now() - at); }
    };
  }
};
proto.start = async function (this: any, ...args: unknown[]) { watch(this); const at = now(), name = this.config?.name; note({ start: name }); try { return await start.apply(this, args); } finally { note({ started: name, ms: Math.round(now() - at) }); } };
proto.stop = async function (this: any, ...args: unknown[]) { const at = now(), name = this.config?.name; note({ stop: name }); try { return await stop.apply(this, args); } finally { note({ stopped: name, ms: Math.round(now() - at) }); } };
proto.resolveContextGraphSubscriptionBootstrapAuthority = async function (this: any, id: string, ...rest: unknown[]) {
  const at = now(); let end = 'failed'; try { const answer = await look.call(this, id, ...rest); end = `${answer.outcome}/${answer.reason}`; return answer; } finally { note({ look: id, of: this.config?.name, ms: Math.round(now() - at), end }); }
};
