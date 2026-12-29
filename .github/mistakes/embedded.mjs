// embedded.mjs write|read FILE OUT: our embedded store class with whatever oxigraph package it finds.
import { writeFileSync } from 'node:fs';
import { OxigraphStore } from '../../packages/storage/dist/index.js';
import { canonicalizeObjectTermForHash as leaf } from '../../packages/core/dist/index.js';
const [mode, file, out] = process.argv.slice(2);
const T = (t, ...v) => v.map((x) => `"${x}"^^<http://www.w3.org/2001/XMLSchema#${t}>`);
const values = [
  ...T('gMonthDay', '--02-29', '--02-29Z', '--02-29+00:00', '--02-29-00:00', '--02-29+14:00', '--02-29-05:00', '--02-28', '--02-28+00:00', '--12-31Z'),
  ...T('dateTime', '2026-06-29T12:00:00', '2026-06-29T12:00:00.500+02:00', '2026-06-29T24:00:00', '2026-06-29T24:00:01', '2026-06-29T24:01:00Z', '-0001-12-31T23:59:59.5', '0000-01-01T00:00:59.25Z', '1969-12-31T23:59:59.5Z', '12026-01-01T00:00:00Z'),
  ...T('time', '12:00:00', '24:00:00', '24:00:01', '23:59:59.999Z'), ...T('date', '2024-02-29', '2026-06-29+02:00', '2023-02-29'),
  ...T('gYear', '2026', '-0001', '2026Z'), ...T('gYearMonth', '2026-02'), ...T('gMonth', '--02'), ...T('gDay', '---29', '---31Z'),
  ...T('duration', 'P1Y2M3DT4H5M6.7S', 'PT60S', '-P1D'), ...T('dayTimeDuration', 'PT36H'), ...T('yearMonthDuration', 'P14M'),
  ...T('integer', '007', '-0', '999999999999999999999999'), ...T('int', '5'), ...T('decimal', '1.50', '0.1', '99999999999999999999.5'),
  ...T('double', '1e0', '1.0E400', 'NaN', '-INF', '0.1', '738507753103385.25'), ...T('float', '0.1', '3.4e38'), ...T('boolean', '1', 'false'),
  '"plain"', '"line\\nend \\"q\\" \\\\ tab\\t"', '"\u{1F600} \u010D\u0107"', '"x"@en-GB', '"long ' + 'y'.repeat(200000) + '"', '"z"^^<urn:own-type>', 'http://example.org/a?b=1#c', '_:b1',
];
const graph = (i) => `urn:g:${i % 5}`;
const store = new OxigraphStore(file);
if (mode === 'write') await store.insert(values.map((object, i) => ({ subject: `urn:s:${i}`, predicate: 'urn:p', object, graph: graph(i) })));
const got = [];
for (let i = 0; i < values.length; i += 1) {
  const r = await store.query(`SELECT ?o WHERE { GRAPH <${graph(i)}> { <urn:s:${i}> <urn:p> ?o } }`);
  const back = r.bindings.map((b) => b.o);
  const named = values[i].startsWith('_:') ? null : (await store.query(`ASK { GRAPH <${graph(i)}> { <urn:s:${i}> <urn:p> ${values[i].startsWith('"') ? values[i] : `<${values[i]}>`} } }`)).value;
  got.push({ written: values[i].length > 200 ? 'long' : values[i], back, named, leafAgrees: back.length === 1 && !values[i].startsWith('_:') ? leaf(back[0]) === leaf(values[i]) : null });
}
const total = await store.query('SELECT (COUNT(*) AS ?n) WHERE { GRAPH ?g { ?s ?p ?o } }');
if (mode === 'read') { await store.insert([{ subject: 'urn:later', predicate: 'urn:p', object: '"later"', graph: 'urn:later' }]); }
await store.close();
writeFileSync(out, JSON.stringify({ rows: total.bindings[0].n, got }));
