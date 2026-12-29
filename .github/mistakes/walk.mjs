// How fast a store walks through a large graph page by page, with several orders and ways to go on.
const [KIND, QUERY, UPLOAD, TYPE] = process.argv.slice(2);
// A server closes a connection that was idle, and the next request on it fails.
const fetch = async (...args) => { for (let i = 0; ; i++) { try { return await globalThis.fetch(...args); } catch (error) { if (i === 5) throw error; await new Promise(done => setTimeout(done, 50 * (i + 1))); } } };
const say = text => console.log(`RESULT ${KIND} ${text}`);
const ask = async (sparql) => {
  const r = await fetch(QUERY, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200).replace(/\s+/g, ' ')}`);
  return (await r.json()).results.bindings;
};
const X = 'http://www.w3.org/2001/XMLSchema#';
const term = b => b.type === 'uri' ? b.value : b.type === 'bnode' ? `_:${b.value}` : JSON.stringify(b.value) + (b['xml:lang'] ? `@${b['xml:lang']}` : b.datatype && b.datatype !== `${X}string` ? `^^<${b.datatype}>` : '');
const fmt = t => t.startsWith('"') ? t : `<${t}>`;
const ORDERED = ['boolean', 'date', 'dateTime', 'dateTimeStamp', 'dayTimeDuration', 'decimal', 'double', 'duration', 'float', 'gDay', 'gMonth', 'gMonthDay', 'gYear', 'gYearMonth', 'integer', 'nonNegativeInteger', 'nonPositiveInteger', 'negativeInteger', 'positiveInteger', 'long', 'int', 'short', 'time', 'byte', 'unsignedLong', 'unsignedInt', 'unsignedShort', 'unsignedByte', 'yearMonthDuration'].map(d => X + d);
const LIST = ORDERED.map(d => `<${d}>`).join(', ');
const unsupported = c => c.some(t => t.startsWith('_:') || ORDERED.some(d => t.endsWith(`^^<${d}>`)));
const after = (v, t) => {
  const f = fmt(t);
  if (!t.startsWith('"')) return `(isLiteral(${v}) || (isIRI(${v}) && STR(${v}) > STR(${f})))`;
  return `(isLiteral(${v}) && ((STR(${v}) > STR(${f}) && !(DATATYPE(${v}) = DATATYPE(${f}) && DATATYPE(${v}) IN (${LIST}))) || (STR(${v}) = STR(${f}) && (STR(DATATYPE(${v})) > STR(DATATYPE(${f})) || (DATATYPE(${v}) = DATATYPE(${f}) && LANG(${v}) > LANG(${f})))) || (DATATYPE(${v}) = DATATYPE(${f}) && DATATYPE(${v}) IN (${LIST}) && ${v} > ${f})))`;
};

const VALUE = '?o', KEYS = 'STR(?o) DATATYPE(?o) LANG(?o) ?o';
const read = (g, order, filter, offset, limit) => ask(`SELECT ?s ?p ?o WHERE { GRAPH <${g}> { ?s ?p ?o ${filter ? `FILTER(${filter})` : ''} } } ORDER BY ?s ?p ${order} OFFSET ${offset} LIMIT ${limit}`).then(rows => rows.map(r => [term(r.s), term(r.p), term(r.o)]));
const afterLast = order => (g, sent, limit) => {
  const last = sent.at(-1);
  if (!last || unsupported(last)) return read(g, order, '', sent.length, limit);
  const [s, p, o] = last;
  return read(g, order, `(${after('?s', s)} || (?s = ${fmt(s)} && ${after('?p', p)}) || (?s = ${fmt(s)} && ?p = ${fmt(p)} && ${after('?o', o)}))`, 0, limit);
};
const fromSubject = order => (g, sent, limit) => {
  if (!sent.length) return read(g, order, '', 0, limit);
  const [s, p] = sent.at(-1);
  let seen = 0; while (seen < sent.length && sent.at(-1 - seen)[0] === s && sent.at(-1 - seen)[1] === p) seen++;
  return read(g, order, `(isIRI(?s) && STR(?s) > STR(${fmt(s)})) || (?s = ${fmt(s)} && STR(?p) >= STR(${fmt(p)}))`, seen, limit);
};
const skipping = order => (g, sent, limit) => read(g, order, '', sent.length, limit);
const ways = {
  'by value, after the last row': afterLast(VALUE),
  'by value, from the last subject on': fromSubject(VALUE),
  'by value, OFFSET': skipping(VALUE),
  'by letters, from the last subject on': fromSubject(KEYS),
  'by letters, OFFSET': skipping(KEYS),
};
const put = async (g, rows) => {
  for (let i = 0; i < rows.length; i += 25_000) {
    const r = await fetch(UPLOAD, { method: 'POST', headers: { 'content-type': TYPE }, body: rows.slice(i, i + 25_000).map(([s, p, o]) => `${fmt(s)} ${fmt(p)} ${fmt(o)} <${g}> .\n`).join('') });
    if (!r.ok) throw new Error(`put ${r.status}`);
  }
};
const VALUES = ['"1"', '"1"@en', '"1"@de', `"1"^^<${X}integer>`, `"2"^^<${X}integer>`, `"10"^^<${X}integer>`, `"9"^^<${X}integer>`, `"9.5"^^<${X}decimal>`, `"1.5E0"^^<${X}double>`,
  '"a"', '"B"', '"b"@en', '"two\\nlines and a \\"quote\\""', '"Gr\u00f6\u00dfe \u{1F642}"', '"zebra"', '"\uFF5E"', `"true"^^<${X}boolean>`, `"2026-12-29T10:00:00Z"^^<${X}dateTime>`, `"2026-12-29T09:00:00.5Z"^^<${X}dateTime>`,
  '"x"^^<urn:own-kind>', '"y"^^<urn:own-kind>', 'urn:value', 'https://example.org/?a=1&b=2', 'urn:zebra', 'urn:caf\u00e9'];

if (process.env.MIXED) {
  const g = 'urn:g:mixed';
  await put(g, ['urn:e:0', 'urn:e:1', 'urn:e:2', 'urn:e:3'].flatMap(s => VALUES.map(o => [s, 'urn:p', o])));
  for (const [name, way] of Object.entries(ways)) {
    let bad = 0, total = 0;
    for (let limit = 1; limit <= 30; limit++) {
      const sent = [];
      for (;;) { const page = await way(g, sent, limit); sent.push(...page); if (page.length < limit || sent.length > 400) break; }
      total++; if (sent.length !== VALUES.length * 4 || new Set(sent.map(String)).size !== sent.length) bad++;
    }
    say(`mixed values, ${name}: ${bad} of ${total} page sizes don't bring every row once`);
  }
}
const N = 100_000, PAGE = 8_192;
const letters = i => ((i * 2_654_435_761) % 4_294_967_296).toString(36).padStart(7, '0');
const graphs = {
  'ten properties for each of 10,000 entities': i => [`urn:entity:${String(Math.floor(i / 10)).padStart(6, '0')}`, `https://schema.org/property${i % 10}`, JSON.stringify(`text ${letters(i)} ${letters(i + 7)} ${letters(i + 13)}`)],
  '1,000 values for each of 100 entities': i => [`urn:entity:${String(Math.floor(i / 1_000)).padStart(6, '0')}`, 'https://schema.org/value', JSON.stringify(`text ${letters(i)} ${letters(i + 7)}`)],
  'one entity with 100,000 numbers': i => ['urn:entity:1', 'https://schema.org/number', `"${(i * 7_919) % 1_000_003}"^^<${X}integer>`],
};
let n = 0;
for (const [what, row] of Object.entries(graphs)) {
  const g = `urn:g:large:${n++}`;
  await put(g, Array.from({ length: N }, (_, i) => row(i)));
  for (const [name, way] of Object.entries(ways)) {
    const sent = [], times = [];
    try {
      for (;;) {
        const at = performance.now(); const page = await way(g, sent, PAGE); times.push(Math.round(performance.now() - at));
        sent.push(...page); if (page.length < PAGE || sent.length > 2 * N) break;
      }
      const once = new Set(sent.map(String)).size;
      say(`${what}, ${name}: ${times.reduce((a, b) => a + b, 0)} ms for ${times.length} pages (${times[0]} first, ${times.at(-2)} last full one), ${sent.length === N && once === N ? 'every row once' : `WRONG: ${sent.length} rows, ${once} different ones`}`);
    } catch (error) { say(`${what}, ${name}: ${String(error).slice(0, 160)}`); }
  }
}
