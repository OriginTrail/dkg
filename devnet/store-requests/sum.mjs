// sum.mjs FOLDER: how many store requests every step of the measurement made, and how long the end of their answers was held back.
import { readFileSync, readdirSync } from 'node:fs';
const out = process.argv[2], lines = (f) => readFileSync(f, 'utf8').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } });
const all = readdirSync(`${out}/times`).flatMap((f) => lines(`${out}/times/${f}`)).map(([at, url, sent, headers, end, port, how, status]) => ({ at, url, sent, headers, end, port, how, status }));
const node = (r) => { const m = /^79(\d\d)/.exec(r.url); return m ? `node${Number(m[1])}` : /namespace\/(node\d)/.exec(r.url)?.[1] ?? 'other'; };
const kind = (r) => (/\/update$/.test(r.url) ? 'update' : r.url.startsWith('79') ? 'query' : 'any');
const mid = (v) => (v.length ? [...v].sort((a, b) => a - b)[v.length >> 1] : NaN), held = (r) => r.headers !== null && r.end - r.headers > 30 && r.end - r.headers < 60;
const groups = new Map(); for (const r of all) { const k = `${node(r)} ${kind(r)}`; if (!groups.has(k)) groups.set(k, []); groups.get(k).push(r); }
for (const [k, v] of [...groups].sort()) console.log(`${k.padEnd(14)} ${String(v.length).padStart(6)} requests on ${new Set(v.map((r) => r.port)).size} connections, to the headers: middle ${mid(v.filter((r) => r.headers !== null).map((r) => r.headers)).toFixed(1)} ms, headers to end: middle ${mid(v.filter((r) => r.headers !== null).map((r) => r.end - r.headers)).toFixed(1)} ms, end held back 30 to 60 ms: ${v.filter(held).length} (${(100 * v.filter(held).length / v.length).toFixed(0)}%), errors ${v.filter((r) => r.how !== 'ok').length}`);
/** Time in [from, to] in which at least one answer of this node was held back, and the same for waits at all. */
const covered = (rows, from, to, a, b) => { let sum = 0, till = from; for (const r of rows.map((r) => [Math.max(from, a(r)), Math.min(to, b(r))]).filter(([x, y]) => y > x).sort((x, y) => x[0] - y[0])) { const x = Math.max(r[0], till); if (r[1] > x) { sum += r[1] - x; till = r[1]; } } return sum; };
const kpi = lines(`${out}/kpi/run.jsonl`), step = (name, rows, n, span) => {
  const v = rows.map((k) => { const to = Date.parse(k.at), from = to - span(k), mine = all.filter((r) => node(r) === n && r.at + r.end >= from && r.at <= to); return { ms: to - from, count: mine.length, held: mine.filter(held).length, heldMs: covered(mine.filter(held), from, to, (r) => r.at + r.headers, (r) => r.at + r.end) }; });
  if (v.length) console.log(`${name} (${v.length}): middle ${mid(v.map((x) => x.ms)).toFixed(0)} ms, store requests of ${n} ${mid(v.map((x) => x.count))}, held back ${mid(v.map((x) => x.held))}, time with an answer held back ${mid(v.map((x) => x.heldMs)).toFixed(0)} ms`);
};
const ok = (k, f = () => true) => kpi.filter((r) => r.kind === k && r.ok && f(r));
step('publish, new: publish call', ok('publish', (r) => r.what === 'new'), 'node5', (r) => r.seconds * 1000);
step('publish, new: write, share and publish', ok('publish', (r) => r.what === 'new'), 'node5', (r) => (r.seconds + r.prepareSeconds) * 1000);
step('publish, version: publish call', ok('publish', (r) => r.what === 'version'), 'node5', (r) => r.seconds * 1000);
step('publish, version: all', ok('publish', (r) => r.what === 'version'), 'node5', (r) => (r.seconds + r.prepareSeconds) * 1000);
step('share call (write and share)', ok('share-call'), 'node5', (r) => r.seconds * 1000);
step('share on node 6', ok('share', (r) => r.node === 'b'), 'node6', (r) => r.seconds * 1000);
step('share on node 3', ok('share', (r) => r.node === 'c'), 'node3', (r) => r.seconds * 1000);
for (const q of new Set(ok('query').map((r) => r.q))) step(`query ${q}`, ok('query', (r) => r.q === q), 'node6', (r) => r.ms);
