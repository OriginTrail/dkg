// load.mjs URL SECONDS PARALLEL same|unique JAVA_PID|- GC_EVERY_MS: reads stored values again and again and counts rows that come back without them.
import { execFile } from 'node:child_process';
const [url, seconds, parallel, names, pid, every] = [process.argv[2], +process.argv[3], +process.argv[4], process.argv[5], process.argv[6], +process.argv[7]];
const N = 40, value = n => JSON.stringify({ n, text: 'x'.repeat(150) });
const nquads = Array.from({ length: N }, (_, n) => `<urn:s:${n}> <urn:p:value> ${JSON.stringify(value(n))} <urn:g> .\n<urn:s:${n}> <urn:p:kind> <urn:kind:${n % 4}> <urn:g> .`).join('\n') + '\n';
const put = await fetch(url, { method: 'POST', headers: { 'content-type': 'text/x-nquads' }, body: nquads });
if (!put.ok) throw new Error(`insert ${put.status} ${await put.text()}`);
let id = 0, stop = false;
const count = { reads: 0, empty: 0, joins: 0, wrongJoins: 0, errors: 0 }, shown = [];
async function ask(query) {
  const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/sparql-query; charset=utf-8', accept: 'application/sparql-results+json' }, body: query });
  const text = await r.text(); if (!r.ok) throw new Error(`${r.status} ${text.slice(0, 200)}`);
  return JSON.parse(text);
}
const show = (kind, query, json) => { if (shown.length < 12) { shown.push(1); console.log(`${kind} ${query} -> ${JSON.stringify(json).slice(0, 500)}`); } };
async function worker(w) {
  while (!stop) {
    const n = Math.floor(Math.random() * N), end = names === 'unique' ? `_${++id}` : '';
    try {
      if (w % 2) {
        const v = `value${n}${end}`, q = `SELECT ?${v} WHERE { GRAPH <urn:g> { <urn:s:${n}> <urn:p:value> ?${v} } } LIMIT 2`, json = await ask(q), rows = json.results.bindings;
        count.reads++; if (rows.length !== 1 || rows[0][v]?.value !== value(n)) { count.empty++; show('EMPTY', q, json); }
      } else {
        const k = n % 4, s = `s${n}${end}`, v = `t${n}${end}`;
        const q = `SELECT ?${s} ?${v} WHERE { GRAPH <urn:g> { ?${s} <urn:p:kind> <urn:kind:${k}> . ?${s} <urn:p:value> ?${v} } }`, json = await ask(q), rows = json.results.bindings;
        count.joins++;
        if (rows.length !== N / 4 || rows.some(r => !r[s] || !r[v] || JSON.parse(r[v].value).n !== +r[s].value.split(':')[2])) { count.wrongJoins++; show(`WRONG (${rows.length} rows)`, q, json); }
      }
    } catch (e) { count.errors++; if (count.errors < 6) console.log('error', String(e).slice(0, 300)); }
  }
}
const gc = pid !== '-' && every > 0 ? (async () => { while (!stop) { await new Promise(d => execFile('jcmd', [pid, 'GC.run'], () => d())); await new Promise(d => setTimeout(d, every)); } })() : null;
setTimeout(() => { stop = true; }, seconds * 1000);
await Promise.all(Array.from({ length: parallel }, (_, w) => worker(w))); await gc;
console.log(`RESULT ${names} names, ${parallel} at a time, collection every ${every} ms: ${count.empty} of ${count.reads} reads without the value, ${count.wrongJoins} of ${count.joins} joins wrong, ${count.errors} errors`);
