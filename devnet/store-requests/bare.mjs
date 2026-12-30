// bare.mjs TARGET KIND URL: how long small requests to one store take over one connection, one after another.
// Prints a line per way of asking, and appends every single time to $OUT/bare.jsonl.
import { appendFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import http from 'node:http';
import net from 'node:net';
const [, , target, kind, base] = process.argv, OUT = process.env.OUT ?? '/tmp/out', N = Number(process.env.N ?? 120);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const G = 'urn:g', small = `SELECT ?o WHERE { GRAPH <${G}> { <urn:s:1> <urn:p> ?o } }`;
const questions = {
  select: [small, 'application/sparql-results+json'],
  ask: [`ASK { GRAPH <${G}> { <urn:s:1> <urn:p> ?o } }`, 'application/sparql-results+json'],
  construct: [`CONSTRUCT { <urn:s:1> <urn:p> ?o } WHERE { GRAPH <${G}> { <urn:s:1> <urn:p> ?o } }`, 'application/n-triples'],
  rows1000: [`SELECT ?s ?o WHERE { GRAPH <${G}> { ?s <urn:p> ?o } } LIMIT 1000`, 'application/sparql-results+json'],
  rows20000: [`SELECT ?s ?o WHERE { GRAPH <${G}> { ?s <urn:p> ?o } } LIMIT 20000`, 'application/sparql-results+json'],
};
const queryUrl = kind === 'oxigraph' ? `${base}/query` : base, updateUrl = kind === 'oxigraph' ? `${base}/update` : base;
let n = 0;
const update = () => ['application/sparql-update; charset=utf-8', `INSERT DATA { GRAPH <urn:w> { <urn:w:${++n}> <urn:p> "${n}" } }`];

async function viaFetch(what, extra = {}) {
  const [type, body] = what === 'update' ? update() : ['application/sparql-query; charset=utf-8', questions[what][0]];
  const from = performance.now();
  const r = await fetch(what === 'update' ? updateUrl : queryUrl, { method: 'POST', body, headers: { 'content-type': type, ...(what === 'update' ? {} : { accept: questions[what][1] }), ...extra } });
  const headers = performance.now() - from; const text = await r.text();
  if (!r.ok) throw new Error(`${r.status} ${text.slice(0, 200)}`);
  return [headers, performance.now() - from, r.headers.get('transfer-encoding') ?? `length ${r.headers.get('content-length')}`];
}
const agents = { kept: new http.Agent({ keepAlive: true, maxSockets: 1 }), fresh: false };
const viaHttp = (which) => new Promise((ok, no) => {
  const from = performance.now(); let headers;
  const r = http.request(queryUrl, { method: 'POST', agent: agents[which], headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json', 'content-length': Buffer.byteLength(small) } }, (s) => { headers = performance.now() - from; s.resume(); s.on('end', () => ok([headers, performance.now() - from, ''])); });
  r.on('error', no); r.end(small);
});
const nth = (every) => { let i = 0; return () => viaFetch('select', ++i % every === 0 ? { connection: 'close' } : {}); };
const ways = {
  'fetch, as the node does: select': () => viaFetch('select'),
  'fetch: ask': () => viaFetch('ask'),
  'fetch: construct': () => viaFetch('construct'),
  'fetch: update': () => viaFetch('update'),
  'fetch: 1,000 rows': () => viaFetch('rows1000'),
  'fetch: 20,000 rows': () => viaFetch('rows20000'),
  'fetch, 20 ms between: select': async () => { await sleep(20); return viaFetch('select'); },
  'fetch, 300 ms between: select': async () => { await sleep(300); return viaFetch('select'); },
  'http, one kept connection: select': () => viaHttp('kept'),
  'http, a connection each: select': () => viaHttp('fresh'),
  'fetch, connection: close each: select': () => viaFetch('select', { connection: 'close' }),
  'fetch, connection: close each: update': () => viaFetch('update', { connection: 'close' }),
  'fetch, connection: close each: 20,000 rows': () => viaFetch('rows20000', { connection: 'close' }),
  'fetch, close every 4th: select': nth(4),
  'fetch, close every 8th: select': nth(8),
  'fetch, close every 12th: select': nth(12),
  'fetch, close every 16th: select': nth(16),
};
const only = process.env.ONLY?.split('|');
const mid = (v) => [...v].sort((a, b) => a - b)[v.length >> 1];
async function series(name, ask) {
  await sleep(4_500); // the connection of the way before has gone by then
  const count = /300 ms/.test(name) ? 40 : /20,000/.test(name) ? 40 : N, rows = []; let how = '';
  for (let i = 0; i < count; i++) { const [h, all, t] = await ask(); rows.push([h, all]); how = t; appendFileSync(`${OUT}/bare.jsonl`, `${JSON.stringify({ target, name, i, headers: +h.toFixed(2), all: +all.toFixed(2) })}\n`); }
  const all = rows.map((r) => r[1]), first = all.findIndex((x) => x > 30);
  console.log(`${target.padEnd(22)} ${name.padEnd(44)} middle ${mid(all).toFixed(2).padStart(7)} ms (headers ${mid(rows.map((r) => r[0])).toFixed(2)}), highest ${Math.max(...all).toFixed(1).padStart(6)}, over 30 ms ${String(all.filter((x) => x > 30).length).padStart(3)} of ${count}, first at ${first < 0 ? '-' : first + 1} ${how}`);
}
/** The bytes of one answer, piece by piece, with their times, over a connection on which `before` answers have been read. */
async function pieces(before, version = '1.1') {
  const path = new URL(queryUrl).pathname, socket = net.connect({ host: '127.0.0.1', port: Number(new URL(queryUrl).port), noDelay: true });
  await new Promise((r) => socket.once('connect', r));
  const text = `POST ${path} HTTP/${version}\r\nHost: 127.0.0.1\r\nContent-Type: application/sparql-query\r\nAccept: application/sparql-results+json\r\nContent-Length: ${Buffer.byteLength(small)}\r\n\r\n${small}`;
  let got = [];
  for (let i = 0; i <= before; i++) {
    got = []; const from = performance.now();
    await new Promise((ok, no) => {
      let all = ''; const done = () => { socket.off('data', read); socket.off('close', done); clearTimeout(t); ok(); };
      const read = (d) => { got.push(`${(performance.now() - from).toFixed(1)} ms ${JSON.stringify(d.toString()).slice(0, 700)}`); all += d; if (all.endsWith('0\r\n\r\n') || (/content-length: *(\d+)/i.test(all) && all.length >= all.indexOf('\r\n\r\n') + 4 + Number(/content-length: *(\d+)/i.exec(all)[1]))) done(); };
      const t = setTimeout(done, 2_000); socket.on('data', read); socket.on('close', done); socket.on('error', no); socket.write(text);
    });
    if (socket.destroyed) break;
  }
  if (!socket.destroyed) { const port = socket.localPort; try { console.log(execFileSync('ss', ['-tinm', `( sport = :${port} or dport = :${port} )`]).toString()); } catch { /* not on this system */ } }
  socket.destroy(); console.log(`${target}: HTTP/${version}, answer number ${before + 1} arrived in ${got.length} pieces\n  ${got.join('\n  ')}`);
}
/** Some seconds of load with and without kept connections: what is left behind. */
async function load(name, extra, perSecond, seconds) {
  const states = () => { const t = execFileSync('ss', ['-tanH']).toString().split('\n').filter((l) => l.includes('TIME-WAIT')); const p = `:${new URL(queryUrl).port}`; return { serverSide: t.filter((l) => l.trim().split(/\s+/)[3]?.endsWith(p)).length, clientSide: t.filter((l) => l.trim().split(/\s+/)[4]?.endsWith(p)).length }; };
  const cpu = process.cpuUsage(), times = [], open = new Set(); let errors = 0, why; const start = performance.now();
  for (let i = 0; performance.now() - start < seconds * 1000; i++) {
    const wait = start + (i * 1000) / perSecond - performance.now(); if (wait > 0) await sleep(wait);
    const p = viaFetch('select', extra).then((r) => times.push(r[1]), (e) => { errors++; why ??= String(e.cause?.code ?? e.message); }).finally(() => open.delete(p)); open.add(p);
    if (open.size >= 16) await Promise.race(open);
  }
  await Promise.all(open); const used = process.cpuUsage(cpu), took = (performance.now() - start) / 1000;
  console.log(`${target} load, ${name}: ${times.length} answers in ${took.toFixed(1)} s (${Math.round(times.length / took)} a second), middle ${mid(times).toFixed(2)} ms, 99% ${[...times].sort((a, b) => a - b)[Math.floor(times.length * 0.99)].toFixed(1)} ms, errors ${errors} ${why ?? ''}, our CPU ${((used.user + used.system) / 1000 / times.length).toFixed(3)} ms each, TIME-WAIT ${JSON.stringify(states())}`);
}

const rows = Array.from({ length: 20_000 }, (_, i) => `<urn:s:${i}> <urn:p> "value ${i}" .`).join('\n');
{ const r = await fetch(updateUrl, { method: 'POST', headers: { 'content-type': 'application/sparql-update; charset=utf-8' }, body: `INSERT DATA { GRAPH <${G}> { ${rows} } }` }); await r.text(); if (!r.ok) throw new Error(`filling: ${r.status}`); }
for (const [name, ask] of Object.entries(ways)) if (!only || only.includes(name)) { try { await series(name, ask); } catch (e) { console.log(`${target} ${name}: ${e.cause?.code ?? e.message}`); } }
if (!only) {
  await pieces(0); await pieces(40); await pieces(0, '1.0');
  await sleep(4_500);
  await load('kept connections', {}, 500, 20); await sleep(1_000);
  await load('connection: close each', { connection: 'close' }, 500, 70);
  await load('connection: close each, as fast as 16 at once go', { connection: 'close' }, 1e6, 70);
}
process.exit(0);
