// daemon-loop.mjs PORT HOME: 60 requests that need no store and 60 small queries over one connection to a node of the local test network.
import { readFileSync } from 'node:fs';
const [, , port, home] = process.argv, token = readFileSync(`${home}/auth.token`, 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, mid = (v) => [...v].sort((a, b) => a - b)[v.length >> 1];
const list = (await (await fetch(`http://127.0.0.1:${port}/api/context-graph/list`, { headers })).json()).contextGraphs ?? [];
for (const [name, ask] of [['no store: /api/agent/identity', () => fetch(`http://127.0.0.1:${port}/api/agent/identity`, { headers })],
  ['a small query', () => fetch(`http://127.0.0.1:${port}/api/query`, { method: 'POST', headers, body: JSON.stringify({ contextGraphId: list[0]?.id, sparql: 'SELECT ?s WHERE { ?s <urn:none> ?o } LIMIT 1' }) })]]) {
  const t = []; let status; for (let i = 0; i < 60; i++) { const a = performance.now(); const r = await ask(); await r.text(); status = r.status; t.push(performance.now() - a); }
  console.log(`${name}: HTTP ${status}, middle ${mid(t).toFixed(1)} ms, over 30 ms ${t.filter((x) => x > 30).length} of 60: ${t.map((x) => x.toFixed(0)).join(' ')}`);
}
