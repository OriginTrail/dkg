// After a restart, does a node answer a shared-memory query with "try again" or the right rows, never with an empty 200 first? (#4409) Local devnet only.
//   node swm-restart.mjs setup --devnet <.devnet> --state <file>              public graph and 3 shared assets on node 1; waits until every node counts 3
//   node swm-restart.mjs watch --devnet <.devnet> --state <file> --node N      start it BEFORE the restart: waits for the API to go, then asks every 0.5 s
import { existsSync, readFileSync, writeFileSync } from 'node:fs'; import { join } from 'node:path';
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const dir = arg('devnet'), file = arg('state'), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), WANT = 3, MARK = 'urn:swm-restart:marker';
const home = (n) => join(dir, `node${n}`);
async function call(n, method, route, body, ms = 60_000) {
  const token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  let res; try { res = await fetch(`http://127.0.0.1:${9200 + n}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, ...(body ? { body: JSON.stringify(body) } : {}) }); }
  catch (e) { return { status: e.name === 'TimeoutError' ? -1 : 0, json: {} }; }
  const raw = await res.text(); try { return { status: res.status, json: JSON.parse(raw) }; } catch { return { status: res.status, json: { text: raw } }; }
}
/** Status, and the count or the error's code. */
async function count(n, cg) {
  const r = await call(n, 'POST', '/api/query', { contextGraphId: cg, view: 'shared-working-memory', sparql: `SELECT (COUNT(DISTINCT ?s) AS ?n) WHERE { ?s <${MARK}> ?o }` }, 30_000);
  const v = r.json?.result?.bindings?.[0]?.n; return { status: r.status, says: r.status === 200 ? Number(String(v ?? '0').replace(/^"?(\d+).*$/s, '$1')) : r.json?.code ?? '' };
}
if (process.argv[2] === 'setup') {
  const st = (await call(1, 'GET', '/api/status')).json; if (!String(st.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only, not ${st.chain?.chainId}`);
  const run = Date.now().toString(36), made = await call(1, 'POST', '/api/context-graph/create', { id: `swm-restart-${run}`, name: `swm-restart-${run}`, accessPolicy: 0, publishPolicy: 1, register: true }, 180_000);
  const cg = made.json.created ?? made.json.contextGraphId ?? made.json.id; console.log(`version ${st.version}, graph ${made.status} ${cg}`); if (!cg) process.exit(2);
  const nodes = []; for (let n = 1; existsSync(join(home(n), 'auth.token')); n++) nodes.push(n);
  for (const n of nodes.slice(1)) { let r; for (let i = 0; i < 20; i++) { r = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg }, 120_000); if (r.status < 300 || r.status === 409) break; await sleep(3_000); } console.log(`node${n} subscribe ${r.status} ${r.status < 300 ? '' : JSON.stringify(r.json).slice(0, 160)}`); }
  for (let i = 1; i <= WANT; i++) { const r = await call(1, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: `asset-${i}`, quads: [{ subject: `urn:swm-restart:${run}:${i}`, predicate: MARK, object: `"${i}"` }], alsoShareSwm: true }, 120_000); console.log(`share ${i}: ${r.status}`); }
  let missing = nodes; for (let i = 0; i < 60 && missing.length; i++) { const left = []; for (const n of missing) if ((await count(n, cg)).says !== WANT) left.push(n); missing = left; if (missing.length) await sleep(5_000); }
  console.log(missing.length ? `these nodes never counted ${WANT}: ${missing.join(', ')}` : `all ${nodes.length} nodes count ${WANT}`);
  writeFileSync(file, JSON.stringify({ cg, nodes, missing })); process.exit(missing.length ? 1 : 0);
}
const { cg } = JSON.parse(readFileSync(file, 'utf8')), n = Number(arg('node')), max = Number(arg('max') ?? 420) * 1000, t0 = Date.now();
while ((await count(n, cg)).status !== 0) { if (Date.now() - t0 > 120_000) { console.log(`node${n} never went down`); process.exit(2); } await sleep(200); }
let up = 0, rightAt = 0, wrong = 0, last = ''; const seen = [], saved = new Map();
for (let i = 0; Date.now() - t0 < max && !(rightAt && Date.now() - rightAt > 20_000); i++) {
  const r = await count(n, cg); if (r.status === 0) { await sleep(250); continue; }
  up ||= Date.now(); const at = ((Date.now() - up) / 1000).toFixed(1), what = `${r.status} ${r.says}`;
  if (what !== last) { seen.push(`${at}s: ${what}`); last = what; }
  if (r.status === 200 && r.says === WANT) rightAt ||= Date.now(); else if (r.status === 200) wrong++;
  if (i % 2 === 0) { const q = await call(n, 'POST', '/api/profile/query-catalog/read', { contextGraphId: cg }, 30_000), k = `${q.status} ${q.status === 200 ? '' : q.json?.code ?? ''}`.trim(); saved.set(k, (saved.get(k) ?? 0) + 1); }
  await sleep(500);
}
console.log(`${wrong || !rightAt ? 'FAIL' : 'PASS'}  node${n}: ${rightAt ? `right rows ${((rightAt - up) / 1000).toFixed(1)} s after the API was up` : 'never the right rows'}, ${wrong} answers "200" with a wrong count | ${seen.join(', ')} | saved queries: ${[...saved].map(([k, v]) => `${v}x ${k}`).join(', ')}`);
process.exit(wrong || !rightAt ? 1 : 0);
