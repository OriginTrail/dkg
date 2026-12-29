// Starts and stops one Oxigraph server and talks to it the way a node does.
import { spawn, execFileSync } from 'node:child_process';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import http from 'node:http';
export const TMP = process.env.RUNNER_TEMP ?? '/tmp';
export const say = (text) => console.log(`RESULT ${text}`);
export const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
export const QUERY = 'application/sparql-query; charset=utf-8', UPDATE = 'application/sparql-update; charset=utf-8';
export const JSON_ROWS = 'application/sparql-results+json', NQUADS = 'application/n-quads';
let port = Number(process.env.FIRST_PORT ?? 7900);
const agent = new http.Agent({ keepAlive: true, maxSockets: 32 });
export async function start(version, dir, { args = [], wait = 600_000 } = {}) {
  const own = port++, began = performance.now();
  const child = spawn(`${TMP}/oxigraph-${version}`, ['serve', '--location', dir, '--bind', `127.0.0.1:${own}`, ...args], { stdio: 'ignore' });
  const server = { version, dir, port: own, child, ended: false, stopping: false };
  child.on('exit', (code, signal) => { server.ended = true; if (!server.stopping) { say(`STOP ${version}: the server is gone (${code ?? signal})`); process.exit(3); } });
  server.send = (method, path, body, headers = {}) => new Promise((done, fail) => {
    const data = body === undefined ? undefined : Buffer.isBuffer(body) ? body : Buffer.from(body, 'utf8');
    const req = http.request({ host: '127.0.0.1', port: own, method, path, agent, headers: { ...headers, ...(data ? { 'content-length': data.length } : {}) } }, (res) => {
      const parts = []; let got = 0; res.on('data', (d) => { got += d.length; if (got > (server.most ?? 2e9)) { fail(new Error('answer too large')); req.destroy(); return; } parts.push(d); }); res.on('error', fail); res.on('aborted', () => fail(new Error('answer cut off')));
      res.on('end', () => done({ status: res.statusCode, body: Buffer.concat(parts) }));
    });
    req.on('error', fail); if (data) req.write(data); req.end();
  });
  server.query = async (text, accept = JSON_ROWS, extra = '') => { const r = await server.send('POST', `/query${extra}`, text, { 'content-type': QUERY, accept }); if (r.status !== 200) throw new Error(`HTTP ${r.status} ${r.body.toString().slice(0, 300).replace(/\s+/g, ' ')}`); return r.body; };
  server.rows = async (text) => JSON.parse(await server.query(text)).results.bindings;
  server.update = async (text) => { const r = await server.send('POST', '/update', text, { 'content-type': UPDATE }); if (r.status >= 300) throw new Error(`HTTP ${r.status} ${r.body.toString().slice(0, 300).replace(/\s+/g, ' ')}`); };
  server.load = async (quads) => { const r = await server.send('POST', '/store', quads, { 'content-type': NQUADS }); if (r.status >= 300) throw new Error(`HTTP ${r.status} ${r.body.toString().slice(0, 300).replace(/\s+/g, ' ')}`); };
  server.memory = () => { const s = readFileSync(`/proc/${child.pid}/status`, 'utf8'); const mb = (k) => Math.round(Number(new RegExp(`${k}:\\s+(\\d+)`).exec(s)[1]) / 1024); return { now: mb('VmRSS'), most: mb('VmHWM'), own: mb('RssAnon') }; };
  const gone = () => new Promise((done) => { if (server.ended) done(); else child.on('exit', () => done()); });
  server.stop = async () => { server.stopping = true; const t = performance.now(); child.kill('SIGTERM'); await gone(); return performance.now() - t; };
  server.kill = async () => { server.stopping = true; child.kill('SIGKILL'); await gone(); };
  for (;;) {
    try { const r = await server.send('POST', '/query', 'ASK { <urn:x> <urn:x> <urn:x> }', { 'content-type': QUERY, accept: JSON_ROWS }); if (r.status === 200) break; } catch { /* not yet */ }
    if (performance.now() - began > wait) throw new Error(`${version} did not start`);
    await sleep(5);
  }
  server.startMs = performance.now() - began;
  return server;
}
export const copy = (from, to) => execFileSync('cp', ['-r', from, to]);
export function size(dir) { let bytes = 0, files = 0; for (const f of readdirSync(dir, { recursive: true })) { const s = statSync(join(dir, f)); if (s.isFile()) { bytes += s.size; files++; } } return { mb: Math.round(bytes / 1048576), files }; }
export const middle = (list) => { const s = [...list].sort((a, b) => a - b), n = s.length; return n % 2 ? s[(n - 1) / 2] : (s[n / 2 - 1] + s[n / 2]) / 2; };
export function random(seed) { let a = seed >>> 0; const next = () => { a = (a + 0x6D2B79F5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; next.int = (n) => Math.floor(next() * n); next.of = (list) => list[next.int(list.length)]; return next; }
