// Different values that count as equal: does every row come once when a page ends between two of them?
const [KIND, QUERY, UPLOAD, TYPE] = process.argv.slice(2);
const fetch = async (...args) => { for (let i = 0; ; i++) { try { return await globalThis.fetch(...args); } catch (error) { if (i === 5) throw error; await new Promise(done => setTimeout(done, 200)); } } };
const say = text => console.log(`RESULT ${KIND} ${text}`);
const ask = async (sparql) => {
  const r = await fetch(QUERY, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  if (!r.ok) { const text = await r.text(); throw new Error(`${r.status} ${(/Caused by: (?!java\.util\.concurrent)[^\n]{0,200}(?![\s\S]*Caused by)/.exec(text)?.[0] ?? text.slice(0, 200)).replace(/\s+/g, ' ')}`); }
  return (await r.json()).results.bindings;
};
const X = 'http://www.w3.org/2001/XMLSchema#';
const term = b => b.type === 'uri' ? b.value : JSON.stringify(b.value) + (b['xml:lang'] ? `@${b['xml:lang']}` : b.datatype && b.datatype !== `${X}string` ? `^^<${b.datatype}>` : '');
const fmt = t => t.startsWith('"') ? t : `<${t}>`;
const typed = (values, type) => values.map(v => `"${v}"^^<${X}${type}>`);
const SETS = {
  'numbers that count as equal': [1, 2].flatMap(n => [
    ...['integer', 'int', 'long', 'short', 'byte', 'nonNegativeInteger', 'positiveInteger', 'unsignedInt', 'unsignedLong'].flatMap(t => typed([n], t)),
    ...typed([`${n}.0`, `${n}.5`], 'decimal'), ...typed([`${n}.0E0`, `${n}.5E0`], 'double'), ...typed([`${n}.0E0`, `${n}.5E0`], 'float')]),
  'one moment in several zones': ['2020-01-01T00:00:00Z', '2020-01-01T01:00:00+01:00', '2019-12-31T23:00:00-01:00', '2020-01-01T00:00:00', '2020-01-01T05:30:00+05:30', '2020-01-01T00:00:01Z'].flatMap(v => typed([v], 'dateTime')),
  'texts that look alike': ['"a"', '"a"@en', '"a"@de', '"a"@en-GB', '"A"', '"A"@en', '"a "', '"a"^^<urn:own-kind>', '"a"^^<urn:other-kind>', '"\u00e4"', '"a\u0308"', '"ss"', '"\u00df"', '"\uFF5E"', '"\u{1F642}"'],
};
const VALUE = '?o', KEYS = 'STR(?o) DATATYPE(?o) LANG(?o) ?o';
const read = (g, order, filter, offset, limit) => ask(`SELECT ?s ?p ?o WHERE { GRAPH <${g}> { ?s ?p ?o ${filter ? `FILTER(${filter})` : ''} } } ORDER BY ?s ?p ${order} OFFSET ${offset} LIMIT ${limit}`).then(rows => rows.map(r => [term(r.s), term(r.p), term(r.o)]));
const fromSubject = order => (g, sent, limit) => {
  if (!sent.length) return read(g, order, '', 0, limit);
  const [s, p] = sent.at(-1);
  let seen = 0; while (seen < sent.length && sent.at(-1 - seen)[0] === s && sent.at(-1 - seen)[1] === p) seen++;
  return read(g, order, `(isIRI(?s) && STR(?s) > STR(${fmt(s)})) || (?s = ${fmt(s)} && STR(?p) >= STR(${fmt(p)}))`, seen, limit);
};
const skipping = order => (g, sent, limit) => read(g, order, '', sent.length, limit);
const ways = { 'by value, OFFSET': skipping(VALUE), 'by value, from the last subject on': fromSubject(VALUE), 'by letters, OFFSET': skipping(KEYS), 'by letters, from the last subject on': fromSubject(KEYS) };
const SIZES = [1, 2, 3, 5, 7, 11, 13, 17, 23, 50, 99, 100, 101, 199, 200, 201, 333];
let n = 0;
SETS['numbers of one kind in several spellings'] = typed(['1', '01', '+1', '2', '02', '3'], 'integer').concat(typed(['1.0', '1.00', '1', '2.0', '2.5'], 'decimal'));
if (process.env.WITHOUT) delete SETS[process.env.WITHOUT];
for (const [what, values] of Object.entries(SETS)) {
  const g = `urn:g:${n++}`;
  const rows = Array.from({ length: Math.ceil(1_000 / values.length) }, (_, i) => values.map(o => `<urn:e:${String(i).padStart(4, '0')}> <urn:p> ${o} <${g}> .`)).flat();
  const r = await fetch(UPLOAD, { method: 'POST', headers: { 'content-type': `${TYPE}; charset=utf-8` }, body: rows.sort(() => Math.random() - 0.5).join('\n') });
  if (!r.ok) throw new Error(`put ${r.status} ${(await r.text()).slice(0, 200)}`);
  const all = await ask(`SELECT ?s ?p ?o WHERE { GRAPH <${g}> { ?s ?p ?o } }`);
  const held = new Set(all.map(b => String([term(b.s), term(b.p), term(b.o)])));
  for (const [name, way] of Object.entries(ways)) {
    let bad = 0, tries = 0, worst = '';
    // Several readers at a time, so that the store doesn't always do its work in the same order.
    await Promise.all(SIZES.flatMap(size => [size, size]).map(async (size, i) => {
      await new Promise(done => setTimeout(done, i * 7));
      const sent = [];
      tries++;
      try {
        for (;;) { const page = await way(g, sent, size); sent.push(...page); if (page.length < size || sent.length > held.size * 2) break; }
      } catch (error) { bad++; worst ||= `for example pages of ${size}: ${error.message}`; return; }
      const once = new Set(sent.map(String));
      if (sent.length !== held.size || once.size !== held.size) { bad++; worst ||= `for example pages of ${size}: ${sent.length} rows, ${once.size} different`; }
    }));
    say(`${what} (${held.size} rows of ${rows.length}), ${name}: ${bad} of ${tries} readers don't get every row once${worst ? ` (${worst})` : ''}`);
  }
}
