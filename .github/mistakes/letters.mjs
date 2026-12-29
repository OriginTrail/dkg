// letters.mjs NAME QUERY_URL LOAD_URL LOAD_TYPE: does a store compare the text of a value that it also hands out, and does
// a comparison put texts in the order of ORDER BY?
const [name, queryUrl, loadUrl, type] = process.argv.slice(2);
const XSD = 'http://www.w3.org/2001/XMLSchema#';
const esc = t => t.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n').replace(/\r/g, '\\r').replace(/\t/g, '\\t');
const x = 'x'.repeat(199);
const TEXTS = ['', 'a', 'é', '～', '🙂', '\\', '\\u0041', '\t', '"', '1', 'two\nlines and a "quote"', 'Größe 🙂', '~', 'Z', 'z', ...['"', '\n', '🙂'].flatMap(end => [1, 2].map(i => x + end + i))];
const OTHERS = ['"1"@en', `"1"^^<${XSD}integer>`, `"2026-12-29"^^<${XSD}date>`, '"x"^^<urn:own-kind>', '<urn:value>', '<https://example.org/?a=1&b=2>'];
const TYPED = Object.entries({ boolean: 'true', long: '-7', byte: '+3', unsignedInt: '007', decimal: '-0.50', double: '1.5E30', float: '-INF', duration: 'P1DT2H',
  yearMonthDuration: 'P14M', dayTimeDuration: 'PT90M', time: '10:00:00.50Z', gYear: '2026', gYearMonth: '2026-12', gMonthDay: '--12-29', gDay: '---29', gMonth: '--12',
  hexBinary: '0fb7', base64Binary: 'AQID', anyURI: 'urn:x', token: ' a  b ', dateTimeStamp: '2026-12-29T10:00:00.120+02:00' }).map(([t, v]) => `"${v}"^^<${XSD}${t}>`);
const EQUAL = [`"1.0"^^<${XSD}decimal>`, `"1.0E0"^^<${XSD}double>`, `"1.0E0"^^<${XSD}float>`, ...['10:00:00Z', '11:00:00+01:00', '09:00:00-01:00'].map(t => `"2026-12-29T${t}"^^<${XSD}dateTime>`)];
async function ask(sparql) {
  const r = await fetch(queryUrl, { method: 'POST', headers: { 'content-type': 'application/sparql-query; charset=utf-8', accept: 'application/sparql-results+json' }, body: sparql, signal: AbortSignal.timeout(30_000) });
  if (!r.ok) return { error: `HTTP ${r.status}` };
  return { rows: (await r.json()).results.bindings };
}
// Blazegraph reads the file byte by byte.
const ascii = t => t.replace(/[\u0080-\uffff]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
const load = async nquads => { const r = await fetch(loadUrl, { method: 'POST', headers: { 'content-type': type }, body: name === 'blazegraph' ? ascii(nquads) : nquads }); if (!r.ok) throw new Error(`load: HTTP ${r.status}`); };
const values = [...TEXTS.map(t => `"${esc(t)}"`), ...OTHERS, ...TYPED, ...EQUAL];
await load(values.map((v, i) => `<urn:s:${i}> <urn:p> ${v} <urn:g:1> .\n`).join(''));
const short = t => JSON.stringify(t.length > 60 ? `${t.slice(0, 4)}…${t.slice(-6)}` : t);
const letters = v => { const t = [...v].slice(0, 200).join(''); return `"${esc(t)}"`; };

const one = await ask('SELECT ?s ?o (STR(?o) AS ?t) WHERE { GRAPH <urn:g:1> { ?s ?p ?o } }');
let same = 0;
for (const { s, o, t } of one.rows ?? []) {
  const i = Number(s.value.slice(6));
  const place = await ask(`SELECT ?s WHERE { GRAPH <urn:g:1> { ?s ?p ?o FILTER(?s = <${s.value}> && STR(?o) >= ${letters(o.value)}) } }`);
  const found = place.rows?.length === 1;
  if (t?.value === o.value && found) { same++; continue; }
  console.log(`RESULT ${name} | written ${values[i].length > 80 ? short(values[i]) : values[i]} | handed out ${short(o.value)} | STR ${t ? short(t.value) : 'nothing'} | ${place.error ?? (found ? 'found' : 'NOT FOUND by its letters')}`);
}
console.log(`RESULT ${name} | ${values.length} values, ${one.rows?.length ?? one.error} handed out, ${same} with the same text and found by it`);

const list = [...TEXTS.map(t => `"${esc(t)}"`), ...OTHERS];
await load([...list, '_:one', '_:two'].map(v => `<urn:list> <urn:item> ${v} <urn:g:2> .\n`).join(''));
const sorted = (await ask('SELECT ?o WHERE { GRAPH <urn:g:2> { ?s ?p ?o } } ORDER BY ?s ?p STR(?o) DATATYPE(?o) LANG(?o) ?o')).rows.map(({ o }) => o);
let right = 0;
for (const [i, o] of sorted.entries()) {
  if (o.type === 'bnode') { if (i < 2) right++; else console.log(`RESULT ${name} | a blank node at ${i}`); continue; }
  const first = sorted.findIndex(other => other.type !== 'bnode' && letters(other.value) === letters(o.value));
  const { rows, error } = await ask(`SELECT ?o WHERE { GRAPH <urn:g:2> { ?s ?p ?o FILTER(?p = <urn:item> && STR(?o) >= ${letters(o.value)}) } }`);
  const got = new Set((rows ?? []).map(r => JSON.stringify(r.o)));
  const missing = sorted.slice(first).filter(r => !got.has(JSON.stringify(r))), added = sorted.slice(0, first).filter(r => got.has(JSON.stringify(r)));
  if (!error && !missing.length && !added.length) { right++; continue; }
  console.log(`RESULT ${name} | from ${short(o.value)} on | ${error ?? `missing ${missing.map(r => short(r.value)).join(' ')} | too many ${added.map(r => short(r.value)).join(' ')}`}`);
}
console.log(`RESULT ${name} | order: ${right} of ${sorted.length} places right; ${sorted.map(o => (o.type === 'bnode' ? '_' : short(o.value))).join(' ')}`);
