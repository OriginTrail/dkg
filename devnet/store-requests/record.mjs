// record.mjs (loaded with --import into every Node process of the network): notes the times of each request to a store on this machine,
// and with STORE_CLOSE=1 asks for a new connection for each of them. Trial only.
import { channel } from 'node:diagnostics_channel';
import { appendFileSync } from 'node:fs';
const dir = process.env.STORE_TIMES;
const store = (u) => /^http:\/\/127\.0\.0\.1:(79\d\d|19999)(\/|$)/.test(String(u));
if (dir) {
  const seen = new WeakMap(); let lines = [];
  const now = () => performance.timeOrigin + performance.now();
  const on = (name, f) => channel(`undici:${name}`).subscribe((m) => { try { f(m); } catch { /* never disturb the node */ } });
  on('request:create', ({ request: r }) => { if (store(r.origin)) seen.set(r, { at: now() }); });
  on('client:sendHeaders', ({ request: r, socket }) => { const s = seen.get(r); if (s) { s.sent = now(); s.port = socket?.localPort; } });
  on('request:headers', ({ request: r, response }) => { const s = seen.get(r); if (s) { s.headers = now(); s.status = response.statusCode; } });
  const end = (r, how) => { const s = seen.get(r); if (!s || s.end) return; s.end = now(); const p = new URL(String(r.path), String(r.origin)); const d = (x) => (x === undefined ? null : +(x - s.at).toFixed(1));
    lines.push(JSON.stringify([Math.round(s.at * 10) / 10, `${p.port}${p.pathname}`, d(s.sent), d(s.headers), d(s.end), s.port ?? 0, how, s.status ?? 0])); };
  on('request:trailers', ({ request: r }) => end(r, 'ok')); on('request:error', ({ request: r }) => end(r, 'error'));
  const flush = () => { if (lines.length) { const t = lines; lines = []; try { appendFileSync(`${dir}/store-${process.pid}.jsonl`, `${t.join('\n')}\n`); } catch { /* */ } } };
  setInterval(flush, 1000).unref(); process.on('exit', flush);
}
if (process.env.STORE_CLOSE === '1') {
  const real = globalThis.fetch;
  globalThis.fetch = (input, init) => (typeof input === 'string' && store(input)) ? real(input, { ...init, headers: { ...init?.headers, connection: 'close' } }) : real(input, init);
}
