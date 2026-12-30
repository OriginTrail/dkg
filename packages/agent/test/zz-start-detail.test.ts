// SPDX-License-Identifier: Apache-2.0
// Where the time of a start goes while six followed graphs are restored: every authority look, every chain request and every store call, with its time. It always fails: the message is the result.
import { createServer, request as httpRequest } from 'node:http';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, it } from 'vitest';
import { DKGAgent } from '../src/index.js';
import { createEVMAdapter, HARDHAT_KEYS } from '../../chain/test/evm-test-context.js';

const calls: Array<{ at: number; ms: number; method: string }> = [];
let server: ReturnType<typeof createServer>;
beforeAll(async () => {
  const context = JSON.parse(readFileSync(process.env.DKG_HARDHAT_CONTEXT_FILE!, 'utf8')), target = new URL(context.rpcUrl);
  server = createServer((incoming, outgoing) => {
    const parts: Buffer[] = [], at = performance.now();
    incoming.on('data', (part) => parts.push(part)).on('end', () => {
      const body = Buffer.concat(parts); let method = '?';
      try { const json = JSON.parse(body.toString()); method = Array.isArray(json) ? json.map((one) => one.method).join('+') : json.method; } catch { /* not a call */ }
      const forward = httpRequest({ hostname: target.hostname, port: target.port, path: target.pathname, method: incoming.method, headers: { ...incoming.headers, host: target.host } }, (answer) => {
        outgoing.writeHead(answer.statusCode ?? 500, answer.headers); answer.pipe(outgoing); answer.on('end', () => calls.push({ at, ms: performance.now() - at, method }));
      });
      forward.on('error', () => { outgoing.writeHead(502); outgoing.end(); }); forward.end(body);
    });
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const file = join(mkdtempSync(join(tmpdir(), 'start-detail-')), 'context.json');
  writeFileSync(file, JSON.stringify({ ...context, rpcUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}` })); process.env.DKG_HARDHAT_CONTEXT_FILE = file;
});
afterAll(() => { server.closeAllConnections(); server.close(); });

it.each([1, 2, 3, 4, 5, 6])('start %i', async () => {
  const rows = new Map<string, any>(Array.from({ length: 6 }, (_, i) => [`detail-cg-${i}`, { id: `detail-cg-${i}`, name: `Detail ${i}`, subscribed: true, synced: false, syncScoped: true, coreHosted: i === 5 }]));
  const agent: any = await DKGAgent.create({
    name: 'StartDetail', listenHost: '127.0.0.1', chainAdapter: createEVMAdapter(HARDHAT_KEYS.CORE_OP), rfc64CatalogActivation: { enabled: false },
    contextGraphSubscriptionStore: { loadAll: async () => [...rows.values()], save: async (r: any) => { rows.set(r.id, { ...r }); }, delete: async (id: string) => { rows.delete(id); } },
  } as any);
  for (const id of rows.keys()) agent.localContextGraphProvenance.recordLocalCreate(id);
  const looks: any[] = [], store: Array<{ at: number; ms: number; name: string }> = [], began = performance.now(), since = (t: number) => Math.round(t - began);
  const look = agent.resolveContextGraphSubscriptionBootstrapAuthority.bind(agent);
  agent.resolveContextGraphSubscriptionBootstrapAuthority = async (id: string, ...rest: unknown[]) => {
    const at = performance.now(), firstCall = calls.length, firstStore = store.length; let end = 'failed';
    try { const answer = await look(id, ...rest); end = `${answer.outcome}/${answer.source}/${answer.reason}`; return answer; } finally {
      looks.push([id.slice(-1), since(at), Math.round(performance.now() - at), end, calls.length - firstCall, store.length - firstStore]);
    }
  };
  for (const name of ['query', 'insert', 'delete', 'update', 'deleteByPattern', 'deleteByPatternWithoutCount', 'hasGraph', 'countQuads', 'listGraphs', 'createGraph', 'dropGraph']) {
    const inner = agent.store[name]; if (typeof inner !== 'function') continue;
    agent.store[name] = async (...args: unknown[]) => { const at = performance.now(); try { return await inner.apply(agent.store, args); } finally { store.push({ at, ms: performance.now() - at, name }); } };
  }
  const firstCall = calls.length; await agent.start(); const ended = performance.now();
  const status = agent.getContextGraphSubscriptionRehydrationStatus(), inStart = calls.slice(firstCall).filter(({ at }) => at <= ended), methods: Record<string, number> = {}, seconds: number[] = [];
  for (const { method, at } of inStart) { methods[method] = (methods[method] ?? 0) + 1; const s = Math.floor((at - began) / 1000); seconds[s] = (seconds[s] ?? 0) + 1; }
  const names: Record<string, [number, number]> = {}; for (const { name, ms } of store) { const n = names[name] ??= [0, 0]; n[0] += 1; n[1] += Math.round(ms); }
  await agent.stop().catch(() => {});
  throw new Error(`DETAIL ${JSON.stringify({ start: since(ended), activated: status.activated, dormant: status.dormant, looks, methods, seconds: Array.from(seconds, (n) => n ?? 0), store: names, slowest: [...store].sort((a, b) => b.ms - a.ms).slice(0, 4).map((c) => [c.name, since(c.at), Math.round(c.ms)]) })} END`);
}, 120_000);
