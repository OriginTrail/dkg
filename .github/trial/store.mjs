// A large store written by one version and opened by the other, a hard stop in the middle of writes, and the way back.
import { createHash } from 'node:crypto';
import { TMP, say, start, copy, size, sleep, middle, NQUADS } from './lib.mjs';
import { parts, totals, assets, rowsOf, metaOf, sharedOf, CGS, HEX } from './data.mjs';
const OLD = '0.5.8', NEW = '0.5.14', s1 = (ms) => (ms < 10_000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`), sha = (b) => createHash('sha256').update(b).digest('hex').slice(0, 16);
const want = totals(); say(`store: ${want.rows} rows in ${want.graphs} graphs`);
const count = async (s) => Number((await s.rows('SELECT (COUNT(*) AS ?c) WHERE { GRAPH ?g { ?s ?p ?o } }'))[0].c.value);
const graphs = async (s) => (await s.rows('SELECT ?g WHERE { GRAPH ?g {} }')).length;
const sizesOf = async (s) => new Map((await s.rows('SELECT ?g (COUNT(*) AS ?c) WHERE { GRAPH ?g { ?s ?p ?o } } GROUP BY ?g')).map((r) => [r.g.value, Number(r.c.value)]));
const sample = [...assets.slice(-7), ...assets.filter((a) => a.n % 25 === 3)];
/** All graphs' sizes and the complete text of some hundred graphs. */
async function look(s) {
  const out = { rows: await count(s), graphs: await graphs(s), sizes: await sizesOf(s), text: new Map() };
  for (const g of [...sample.map((a) => a.graph), metaOf(0), metaOf(7), 'did:dkg:context-graph:ontology']) out.text.set(g, sha(await s.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${g}> { ?s ?p ?o } }`, NQUADS)));
  return out;
}
function same(name, a, b) {
  const g = [...new Set([...a.sizes.keys(), ...b.sizes.keys()])].filter((k) => a.sizes.get(k) !== b.sizes.get(k)), t = [...a.text.keys()].filter((k) => a.text.get(k) !== b.text.get(k));
  say(`${name}: ${a.rows} and ${b.rows} rows, ${a.graphs} and ${b.graphs} graphs, ${g.length} graphs with another number of rows, ${t.length} of ${a.text.size} complete graphs with another text${g.length + t.length ? `  DIFFERENT: ${[...g, ...t].slice(0, 5).join(' ')}` : ''}`);
}
const dirs = {};
for (const v of [OLD, NEW]) {
  dirs[v] = `${TMP}/large-${v}`; const s = await start(v, dirs[v]), t = performance.now(); let rows = 0;
  const lists = parts(5000), one = async () => { for (;;) { const n = lists.next(); if (n.done) return; await s.load(n.value.join('')); rows += n.value.length; } };
  await Promise.all([one(), one()]); const ms = performance.now() - t, m = s.memory();
  say(`${v} loads ${rows} rows in ${s1(ms)} (${Math.round(rows / ms * 1000)} a second), memory ${m.now} MB, at most ${m.most} MB`);
  const stop = await s.stop(), d = size(dirs[v]); say(`${v}: stops in ${s1(stop)}, ${d.mb} MB in ${d.files} files`);
}
{ const s = await start(OLD, dirs[OLD]), a = await look(s); await s.stop(); const n = await start(NEW, dirs[NEW]), b = await look(n); await n.stop(); say(`expected ${want.rows} rows in ${want.graphs} graphs`); same(`the same data loaded by ${OLD} and by ${NEW}`, a, b); }
// Point 2: opening.
copy(dirs[OLD], `${TMP}/moved`);
let s = await start(OLD, `${TMP}/moved`); say(`${OLD} opens its own store in ${s1(s.startMs)}`); const before = await look(s); await s.stop();
s = await start(NEW, `${TMP}/moved`); say(`${NEW} opens the store of ${OLD} for the first time in ${s1(s.startMs)}`); const after = await look(s); same(`read by ${OLD}, then by ${NEW}`, before, after); await s.stop();
for (let i = 0; i < 5; i++) for (const v of [NEW, OLD]) { const x = await start(v, `${TMP}/moved`); (dirs[`t${v}`] ??= []).push(x.startMs); await x.stop(); }
for (const v of [OLD, NEW]) say(`${v} opens it again, five times in turns: middle ${s1(middle(dirs[`t${v}`]))}, from ${s1(Math.min(...dirs[`t${v}`]))} to ${s1(Math.max(...dirs[`t${v}`]))}`);
// Point 3: the new version writes, the old one reads.
async function work(s, salt) {
  const a = assets.filter((x) => !x.shared && x.rows > 50 && x.rows < 1500), made = [];
  for (let i = 0; i < 60; i++) { const g = `urn:new:${salt}:${i}`, rows = [...rowsOf(assets[i], 200, salt)]; await s.update(`INSERT DATA { GRAPH <${g}> { ${rows.join(' .\n')} . } }`); made.push(g); }
  for (let i = 0; i < 40; i++) await s.load([...rowsOf(a[i], 5000, salt)].map((r) => `${r} <urn:load:${salt}:${i % 8}> .\n`).join(''));
  for (let i = 0; i < 60; i++) await s.update(`DROP SILENT GRAPH <${a[100 + i + salt].graph}>`);
  for (let i = 0; i < 60; i++) { const g = a[300 + i + salt].graph; await s.update(`DELETE { GRAPH <${g}> { ?s ?p ?o } } WHERE { GRAPH <${g}> { ?s ?p ?o . FILTER(STRSTARTS(STR(?s), "urn:dkg:entity:")) } }`); }
  for (let i = 0; i < 60; i++) { const x = a[500 + i + salt]; await s.update(`DELETE DATA { GRAPH <${x.graph}> { ${[...rowsOf(x, 20)].join(' .\n')} . } }`); }
  for (let i = 0; i < 60; i++) { const x = a[700 + i + salt]; await s.update(`DROP SILENT GRAPH <${x.graph}>; INSERT DATA { GRAPH <${x.graph}> { ${[...rowsOf(x, 100, salt)].join(' .\n')} . } }`); }
  await s.update(`DROP SILENT GRAPH <${assets.at(-1 - (salt % 3)).graph}>`);
  for (let i = 0; i < 20; i++) await s.update(`INSERT { GRAPH <urn:copy:${salt}:${i}> { ?s ?p ?o } } WHERE { GRAPH <${a[900 + i].graph}> { ?s ?p ?o } }`);
}
s = await start(NEW, `${TMP}/moved`); await work(s, 1); const written = await look(s); await s.stop();
let d = size(`${TMP}/moved`); say(`${NEW} has written, deleted, dropped and copied: ${written.rows} rows in ${written.graphs} graphs, ${d.mb} MB in ${d.files} files`);
s = await start(OLD, `${TMP}/moved`); say(`going back: ${OLD} opens it in ${s1(s.startMs)}`); const back = await look(s); same(`written by ${NEW}, read by ${NEW} and by ${OLD}`, written, back);
await work(s, 2); const more = await look(s); await s.stop(); s = await start(NEW, `${TMP}/moved`); same(`then ${OLD} writes on, read by ${OLD} and by ${NEW}`, more, await look(s)); await s.stop();
// The same after a complete compaction by the new version, the most that it can ever rewrite.
{ const { spawnSync } = await import('node:child_process'); for (const v of [NEW]) { const t = performance.now(), r = spawnSync(`${TMP}/oxigraph-${v}`, ['optimize', '--location', `${TMP}/moved`], { stdio: 'ignore' }); d = size(`${TMP}/moved`); say(`${v} compacts everything: ends with ${r.status} after ${s1(performance.now() - t)}, ${d.mb} MB in ${d.files} files`); } }
s = await start(NEW, `${TMP}/moved`); const packed = await look(s); await s.stop(); same('before and after the compaction', more, packed);
s = await start(OLD, `${TMP}/moved`); same(`compacted by ${NEW}, read by ${NEW} and by ${OLD}`, packed, await look(s)); await s.stop();
// Hard stops: every confirmed write has to be there, whichever version opens the store next.
async function hard(writer, reader, turn) {
  const dir = `${TMP}/moved`, tag = `${writer}-${reader}-${turn}`, s = await start(writer, dir), told = [], open = []; let on = true, cut = 0;
  const lane = async (l) => { for (let i = 0; on; i++) {
    const n = [1, 100, 5000][i % 3], g = `urn:hard:${tag}:${l}:${i}`, rows = [...rowsOf(assets[(i * 7 + l) % 500], n, 77)], drop = i % 4 === 3 && told.some((t) => t.l === l && !t.gone);
    try {
      if (drop) { const t = told.find((x) => x.l === l && !x.gone); t.asked = true; await s.update(`DROP SILENT GRAPH <${t.g}>`); t.gone = true; }
      open.push(g); if (l % 2) await s.load(rows.map((r) => `${r} <${g}> .\n`).join('')); else await s.update(`INSERT DATA { GRAPH <${g}> { ${rows.join(' .\n')} . } }`); told.push({ g, n, l });
    } catch (error) { cut++; if (on) say(`   a request failed before the stop: ${error.message.slice(0, 160)}`); return; }
  } };
  const lanes = [0, 1, 2, 3].map(lane); await sleep(2500 + 700 * turn); on = false; await s.kill(); await Promise.all(lanes);
  const o = await start(reader, dir), got = await sizesOf(o), total = await count(o); let lost = 0, half = 0, returned = 0;
  for (const t of told) { const c = got.get(t.g) ?? 0; if (t.gone) { if (c) returned++; } else if (t.asked) { if (c && c !== t.n) half++; } else if (c !== t.n) lost++; }
  for (const g of open) if (!told.some((t) => t.g === g)) { const c = got.get(g) ?? 0; if (![0, 1, 100, 5000].includes(c)) half++; }
  say(`hard stop ${turn + 1} of ${writer}, opened by ${reader} in ${s1(o.startMs)}: ${told.length} writes confirmed, ${told.filter((t) => t.gone).length} drops confirmed, ${cut} requests cut off; ${lost} writes lost, ${returned} dropped graphs back, ${half} half done; ${total} rows${lost + returned + half ? '  FAULT' : ''}`);
  const old = await look(o); await o.stop(); return old;
}
for (let turn = 0; turn < 3; turn++) for (const [w, r] of [[OLD, OLD], [NEW, NEW], [OLD, NEW], [NEW, OLD]]) await hard(w, r, turn);
say('store: done');
