// How a sorted read can go on after the last row of the page before, and what each way leaves out or repeats.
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
const read = (g, filter, offset, limit) => ask(`SELECT ?s ?p ?o WHERE { GRAPH <${g}> { ?s ?p ?o ${filter ? `FILTER(${filter})` : ''} } } ORDER BY ?s ?p ?o ${offset ? `OFFSET ${offset}` : ''} LIMIT ${limit}`).then(rows => rows.map(r => [term(r.s), term(r.p), term(r.o)]));
/** `sent` are the rows before; the ways differ in how the question says "after them". */
const ways = {
  'today: after the last row': (g, sent, limit) => {
    const last = sent.at(-1);
    if (!last || unsupported(last)) return read(g, '', sent.length, limit);
    const [s, p, o] = last;
    return read(g, `(${after('?s', s)} || (?s = ${fmt(s)} && ${after('?p', p)}) || (?s = ${fmt(s)} && ?p = ${fmt(p)} && ${after('?o', o)}))`, 0, limit);
  },
  'from the last subject and predicate on, without those sent': (g, sent, limit) => {
    if (!sent.length) return read(g, '', 0, limit);
    const [s, p] = sent.at(-1);
    let seen = 0; while (seen < sent.length && sent.at(-1 - seen)[0] === s && sent.at(-1 - seen)[1] === p) seen++;
    return read(g, `(isIRI(?s) && STR(?s) > STR(${fmt(s)})) || (?s = ${fmt(s)} && STR(?p) >= STR(${fmt(p)}))`, seen, limit);
  },
  'OFFSET alone': (g, sent, limit) => read(g, '', sent.length, limit),
};
const VALUES = ['"1"', '"1"@en', '"1"@de', `"1"^^<${X}integer>`, `"2"^^<${X}integer>`, `"10"^^<${X}integer>`, `"9"^^<${X}integer>`, `"9.5"^^<${X}decimal>`, `"1.5E0"^^<${X}double>`,
  '"a"', '"B"', '"b"@en', '"two\\nlines and a \\"quote\\""', '"Gr\u00f6\u00dfe \u{1F642}"', '"zebra"', '"\uFF5E"', `"true"^^<${X}boolean>`, `"2026-12-29T10:00:00Z"^^<${X}dateTime>`, `"2026-12-29T09:00:00.5Z"^^<${X}dateTime>`,
  '"x"^^<urn:own-kind>', '"y"^^<urn:own-kind>', 'urn:value', 'https://example.org/?a=1&b=2', 'urn:zebra', 'urn:caf\u00e9'];
const SEVEN = ['"1"', '"1"@en', `"1"^^<${X}integer>`, '"two\\nlines and a \\"quote\\""', '"Gr\u00f6\u00dfe \u{1F642}"', 'urn:value', 'https://example.org/?a=1&b=2'];
const quads = [];
const put = (g, rows) => { for (const [s, p, o] of rows) quads.push(`<${s}> <${p}> ${fmt(o)} <${g}> .`); return g; };
const pad = (n, w = 5) => String(n).padStart(w, '0');
const mixed = put('urn:g:mixed', Array.from({ length: 4 }, (_, i) => VALUES.flatMap(o => [[`urn:e:${i}`, 'urn:p', o], ...(o.startsWith('"') ? [] : [[`urn:e:${i}`, 'urn:q', o]])])).flat());
const seven = put('urn:g:seven', Array.from({ length: 30 }, (_, i) => SEVEN.map(o => [`urn:e:${pad(i)}`, 'urn:p', o])).flat());
const strings = put('urn:g:strings', Array.from({ length: 12 }, (_, i) => ['a', 'B', 'zebra', 'Zebra', '\u00e9', 'e', 'a b', 'a-b', '\uFF5E', '\u{1F642}', '10', '9'].map(o => [`urn:e:${pad(i)}`, 'urn:p', JSON.stringify(o)])).flat());
const large = put('urn:g:large', Array.from({ length: 100_000 }, (_, i) => [`urn:e:${pad(Math.floor(i / 5), 6)}`, `urn:p:${i % 5}`, `"value ${i}"`]));
while (quads.length) {
  const r = await fetch(UPLOAD, { method: 'POST', headers: { 'content-type': TYPE }, body: quads.splice(0, 50_000).join('\n') });
  if (!r.ok) throw new Error(`upload ${r.status} ${(await r.text()).slice(0, 200)}`);
}
const key = r => r.join(' ');
for (const [name, g] of [['25 kinds of values', mixed], ['the seven of the test', seven], ['plain strings', strings]]) {
  const all = await read(g, '', 0, 100_000);
  say(`${name}: ${all.length} rows; one entity in this order: ${all.filter(r => r[0] === all[0][0] && r[1] === 'urn:p').map(r => r[2]).join(' | ')}`);
  for (const [way, next] of Object.entries(ways)) {
    let wrong = 0; const at = new Map();
    for (let k = 1; k < all.length; k++) {
      const got = (await next(g, all.slice(0, k), 40)).map(key), want = all.slice(k, k + 40).map(key);
      if (JSON.stringify(got) !== JSON.stringify(want)) { wrong++; const o = all[k - 1][2]; at.set(o, (at.get(o) ?? 0) + 1); }
    }
    say(`${name}, ${way}: ${wrong} of ${all.length - 1} places wrong${wrong ? `, after ${[...at].map(([o, n]) => `${o} ${n}x`).join(', ')}` : ''}`);
    let bad = 0; const lost = [];
    for (let page = 1; page <= 30; page++) {
      const sent = [];
      for (;;) { const rows = await next(g, sent, page); if (!rows.length || sent.length > 2 * all.length) break; sent.push(...rows); }
      const set = new Set(sent.map(key));
      if (set.size !== all.length || sent.length !== all.length) { bad++; lost.push(`${page}: ${all.length - set.size} lost, ${sent.length - set.size} twice`); }
    }
    say(`${name}, ${way}: ${bad} of 30 page sizes don't bring every row once${bad ? ` (${lost.slice(0, 5).join('; ')})` : ''}`);
  }
}
const middle = v => v.sort((a, b) => a - b)[Math.floor(v.length / 2)];
const all = await read(large, '', 0, 100_001);
say(`large: ${all.length} rows`);
for (const from of [8_192, 49_152, 90_112]) for (const [way, next] of Object.entries(ways)) {
  const times = []; let right = true;
  for (let i = 0; i < 3; i++) { const t = performance.now(); const rows = await next(large, all.slice(0, from), 8_192); times.push(performance.now() - t); right &&= JSON.stringify(rows) === JSON.stringify(all.slice(from, from + 8_192)); }
  say(`large, 8,192 rows from ${from}, ${way}: ${middle(times).toFixed(0)} ms, ${right ? 'right' : 'WRONG'}`);
}
