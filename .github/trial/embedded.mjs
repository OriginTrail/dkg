// Two versions of the embedded store (npm package) with the same values, rows, questions and writes. Every measurement is a process of its own.
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { TMP, say, middle } from './lib.mjs';
import { kinds, literal, iris } from './kinds.mjs';
import { parts } from './data.mjs';
import { Q, W } from './questions.mjs';
// Takes minutes in the old version: asked of the server only.
delete Q['user: join over 250 graphs, VALUES'];
const OLD = '0.5.5', NEW = '0.5.14', P = 'urn:p', G = 'urn:g:load', NQ = { format: 'application/n-quads' }, sha = (t) => createHash('sha256').update(t).digest('hex').slice(0, 16);
const [mode, version, input] = process.argv.slice(2), open = (v) => createRequire(`${TMP}/ox-${v}/package.json`)('oxigraph').Store, f = (ms) => (ms < 10 ? ms.toFixed(2) : ms < 100 ? ms.toFixed(1) : String(Math.round(ms)));
const values = kinds().filter((v) => v.lex.length < 100_000);
const child = (...args) => JSON.parse(execFileSync(process.execPath, ['--expose-gc', '--max-old-space-size=4096', fileURLToPath(import.meta.url), ...args], { maxBuffer: 1 << 29, timeout: 900_000 }).toString());
const list = (dump) => dump.split('\n').filter(Boolean).sort();
if (mode === 'text') {
  const store = new (open(version))(), refused = [], line = (v) => `<${v.s}> <${P}> ${literal(v)} <${G}> .`;
  if (input) store.load(readFileSync(input, 'utf8'), NQ); else { for (const v of values) try { store.load(line(v), NQ); } catch { refused.push(v.s); } for (const [i, iri] of iris.entries()) try { store.load(`<${iri}> <${P}> <${iri}> <urn:iri:${i}> .`, NQ); } catch { refused.push(iri); } }
  const read = {}; for (const row of store.query(`SELECT ?s ?o WHERE { GRAPH <${G}> { ?s ?p ?o } }`)) read[row.get('s').value] = row.get('o').toString();
  const dump = list(store.dump(NQ)), before = store.size; for (const v of values) try { store.load(line(v), NQ); } catch { /* the same as before */ }
  const after = store.size; for (const v of values) try { store.update(`DELETE DATA { GRAPH <${G}> { <${v.s}> <${P}> ${literal(v)} } }`); } catch { /* refused */ }
  const left = store.query(`SELECT ?s WHERE { GRAPH <${G}> { ?s ?p ?o } }`).map((r) => r.get('s').value);
  console.log(JSON.stringify({ refused, read, dump, before, after, left }));
} else if (mode === 'speed') {
  const text = [...parts(20_000)].map((p) => p.join('')), store = new (open(version))(), out = { questions: {}, writes: {} };
  let t = performance.now(); for (const x of text) store.load(x, NQ); out.load = performance.now() - t; out.size = store.size; globalThis.gc?.(); out.memory = Math.round(process.memoryUsage().rss / 1048576);
  t = performance.now(); const dump = store.dump(NQ); out.dump = performance.now() - t; out.hash = sha(list(dump).join('\n')); t = performance.now(); new (open(version))().load(dump, NQ); out.reload = performance.now() - t;
  for (const [name, make] of Object.entries(Q)) { const ms = [], rows = []; try { const n = (() => { const b = performance.now(); store.query([make(0)].flat()[0]); const d = performance.now() - b; return d > 500 ? 3 : d > 50 ? 8 : 30; })(); for (let i = 0; i < n; i++) { const q = [make(i % 20)].flat()[0], b = performance.now(), r = store.query(q); ms.push(performance.now() - b); if (i < 3) { const l = Array.isArray(r) ? r.map((x) => (x instanceof Map ? JSON.stringify([...x].map(([k, y]) => [k, y?.toString()]).sort()) : x.toString())).sort() : [String(r)]; rows.push(`${l.length}:${/LIMIT/.test(q) && !/ORDER/.test(q) ? 'limit' : sha(l.join('\n'))}`); } } out.questions[name] = { ms: middle(ms), rows }; writeFileSync(`${TMP}/last.txt`, `${version} ${name} ${Math.round(middle(ms))} ms`); } catch (error) { out.questions[name] = { no: String(error.message ?? error).slice(0, 200) }; } }
  for (const [name, make] of Object.entries(W)) { const ms = []; for (let i = 0; i < 20; i++) { const w = make(i); if (!w) break; const b = performance.now(); if (Buffer.isBuffer(w)) store.load(w.toString(), NQ); else store.update(w[0]); ms.push(performance.now() - b); } if (ms.length) out.writes[name] = { ms: middle(ms) }; }
  const all = store.match(null, null, null, null).slice(0, 2000); t = performance.now(); for (const q of all) store.delete(q); out.writes['delete 2,000 rows one by one'] = { ms: performance.now() - t };
  out.end = sha(list(store.dump(NQ)).join('\n')); out.memoryEnd = Math.round(process.memoryUsage().rss / 1048576); console.log(JSON.stringify(out));
} else {
  for (const v of [OLD, NEW]) say(`package ${v}: ${execFileSync('bash', ['-c', `cd ${TMP}/ox-${v}/node_modules/oxigraph && du -sb . | cut -f1 && ls -l | awk 'NR>1{print $9":"$5}' | tr '\\n' ' '`]).toString().replace(/\s+/g, ' ')}`);
  const a = child('text', OLD), b = child('text', NEW), by = new Map(values.map((v) => [v.s, v]));
  say(`text: ${values.length} values; refused ${a.refused.length} and ${b.refused.length}, the same ones: ${a.refused.join() === b.refused.join()}`);
  const tell = (title, one, two) => { const d = Object.keys({ ...one, ...two }).filter((s) => one[s] !== two[s]); say(`${title}: ${Object.keys(one).length} values, ${d.length} with another text`); const per = {}; for (const s of d) (per[by.get(s)?.kind] ??= []).push(s); for (const [k, l] of Object.entries(per)) { say(`   ${k}: ${l.length}`); for (const s of l.slice(0, 5)) say(`      written ${JSON.stringify(by.get(s).lex)}: ${one[s]} and ${two[s]}`); } };
  tell(`each package its own (${OLD}, ${NEW})`, a.read, b.read);
  for (const [from, x, to] of [[OLD, a, NEW], [NEW, b, OLD]]) { const file = `${TMP}/dump-${from}.nq`; writeFileSync(file, x.dump.join('\n') + '\n'); const y = child('text', to, file); tell(`dump of ${from} loaded by ${to}`, x.read, y.read); say(`   the dump of that: ${y.dump.join('\n') === x.dump.join('\n') ? 'the same byte for byte' : 'different'}; the values written once more: ${y.before} rows before, ${y.after} after; left after deleting by the written value: ${y.left.length} (on its own store ${from}: ${x.before}, ${x.after}, ${x.left.length})`); }
  const got = { [OLD]: [], [NEW]: [] }; for (let i = 0; i < 5; i++) for (const v of i % 2 ? [OLD, NEW] : [NEW, OLD]) { const b = performance.now(); try { got[v].push(child('speed', v)); } catch (error) { say(`a process of ${v} did not end after ${Math.round((performance.now() - b) / 1000)} s; last answer: ${readFileSync(`${TMP}/last.txt`, 'utf8')}`); process.exit(1); } if (i === 0) say(`one process of ${v}: ${Math.round((performance.now() - b) / 1000)} s`); }
  const m = (v, pick) => middle(got[v].map(pick)), r = (v, pick) => { const l = got[v].map(pick); return `${f(Math.min(...l))}-${f(Math.max(...l))}`; }, row = (name, pick, note = '') => { const x = m(OLD, pick), y = m(NEW, pick); say(`${y > x * 1.1 ? 'SLOWER ' : y < x / 1.1 ? 'faster ' : '       '}${name} | ${f(x)} (${r(OLD, pick)}) | ${f(y)} (${r(NEW, pick)}) | ${(y / x).toFixed(2)}${note}`); };
  say(`small store: ${got[OLD][0].size} and ${got[NEW][0].size} rows, five processes each; the same dump: ${got[OLD][0].hash === got[NEW][0].hash}; the same after all writes: ${got[OLD][0].end === got[NEW][0].end}`);
  row('load everything', (o) => o.load); row('dump everything', (o) => o.dump); row('load the dump', (o) => o.reload); say(`memory of the process after loading ${m(OLD, (o) => o.memory)} and ${m(NEW, (o) => o.memory)} MB, at the end ${m(OLD, (o) => o.memoryEnd)} and ${m(NEW, (o) => o.memoryEnd)} MB`);
  for (const name of Object.keys(Q)) { const x = got[OLD][0].questions[name], y = got[NEW][0].questions[name]; if (x.no || y.no) { say(`FAILED ${name}: ${x.no ?? 'answers'} / ${y.no ?? 'answers'}`); continue; } row(name, (o) => o.questions[name].ms, x.rows.join() === y.rows.join() ? '' : ` | OTHER ROWS ${x.rows} ${y.rows}`); }
  for (const name of Object.keys(got[OLD][0].writes)) row(`write: ${name}`, (o) => o.writes[name].ms);
  say('embedded: done');
}
