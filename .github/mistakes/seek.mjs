// seek.mjs NAME QUERY_URL LOAD_URL LOAD_TYPE: how long one page of 8,192 rows takes from a graph of 200,000 rows, when the
// place is found by its number, by subject and predicate, and by the letters of the value as well.
import { createHash } from 'node:crypto';
const [name, queryUrl, loadUrl, type] = process.argv.slice(2);
const ROWS = Number(process.env.ROWS ?? 200_000), PAGE = 8_192, LIMIT_MS = 120_000;
const pad = (n, w = 6) => String(n).padStart(w, '0');
const SHAPES = {
  'entities with 3 properties each': n => [`urn:entity:${pad(Math.floor(n / 3))}`, `urn:property:${n % 3}`, `"value ${pad(n)}"`],
  'entities with 200 values each': n => [`urn:entity:${pad(Math.floor(n / 200))}`, 'urn:item', `"value ${pad(n % 200)}"`],
  'one list': n => ['urn:list', 'urn:item', `"value ${pad(n)}"`],
};
const ORDER = 'ORDER BY ?s ?p STR(?o) DATATYPE(?o) LANG(?o) ?o';
async function ask(sparql) {
  const t = performance.now();
  try {
    const answer = await fetch(queryUrl, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql, signal: AbortSignal.timeout(LIMIT_MS) });
    if (!answer.ok) return { ms: performance.now() - t, error: `HTTP ${answer.status}` };
    const rows = (await answer.json()).results.bindings.map(({ s, p, o }) => `${s.value} ${p.value} ${o.value}`);
    return { ms: performance.now() - t, rows };
  } catch (error) { return { ms: performance.now() - t, error: String(error.name) }; }
}
const send = async (url, options) => { const r = await fetch(url, options); if (!r.ok) throw new Error(`HTTP ${r.status}`); await r.arrayBuffer(); };
const load = nquads => send(loadUrl, { method: 'POST', headers: { 'content-type': type }, body: nquads });
const update = sparql => send(name === 'oxigraph' ? queryUrl.replace('/query', '/update') : queryUrl, { method: 'POST', headers: { 'content-type': 'application/sparql-update' }, body: sparql });
const digest = rows => createHash('sha256').update(rows.join('\n')).digest('hex').slice(0, 8);
let number = 0;
for (const [shape, row] of Object.entries(SHAPES)) {
  const graph = `urn:graph:${++number}`, sorted = Array.from({ length: ROWS }, (_, n) => row(n));
  for (let i = 0; i < ROWS; i += 20_000) await load(sorted.slice(i, i + 20_000).map(([s, p, o]) => `<${s}> <${p}> ${o} <${graph}> .\n`).join(''));
  const text = i => sorted.slice(i, i + PAGE).map(([s, p, o]) => `${s} ${p} ${o.slice(1, -1)}`);
  const page = (where, skip) => `SELECT ?s ?p ?o WHERE { GRAPH <${graph}> { ?s ?p ?o ${where} } } ${ORDER} OFFSET ${skip} LIMIT ${PAGE + 1}`;
  const line = async (what, at, sparql) => {
    const answers = []; for (let i = 0; i < 3; i++) answers.push(await ask(sparql));
    const { rows, error } = answers.at(-1), last = sorted[at - 1], right = rows && at > 0 && rows[0] === `${last[0]} ${last[1]} ${last[2].slice(1, -1)}` && digest(rows.slice(1)) === digest(text(at));
    console.log(`RESULT ${name} | ${shape} | place ${at} | ${what} | ${answers.map(a => Math.round(a.ms)).join(', ')} ms | ${error ?? (at === 0 ? 'first page' : right ? 'right rows' : 'OTHER ROWS')}`);
  };
  await line('first page', 0, page('', 0));
  for (const gone of [false, true]) {
    // One of the first rows goes away. From then on the numbers of all rows after it are one less.
    if (gone) await update(`DELETE DATA { GRAPH <${graph}> { <${sorted[5][0]}> <${sorted[5][1]}> ${sorted[5][2]} } }`);
    for (const at of [8_192, 100_000, 190_000]) {
      const [s, p, o] = sorted[at - 1];
      let seen = 1; while (seen < at && sorted[at - 1 - seen][0] === s && sorted[at - 1 - seen][1] === p) seen++;
      if (gone && shape === 'one list') seen -= 1;
      if (!gone) await line('by number', at, page('', at - 1));
      await line(`${gone ? 'one row gone, ' : ''}by subject and property`, at, page(`FILTER((isIRI(?s) && STR(?s) > STR(<${s}>)) || (?s = <${s}> && STR(?p) >= STR(<${p}>)))`, seen - 1));
      await line(`${gone ? 'one row gone, ' : ''}by letters`, at, page(`FILTER((isIRI(?s) && STR(?s) > STR(<${s}>)) || (?s = <${s}> && (STR(?p) > STR(<${p}>) || (?p = <${p}> && STR(?o) >= ${o}))))`, 0));
    }
  }
}
