// Which form of a sorted page keeps the order by letters after DISTINCT or GROUP BY?
const [KIND, QUERY, UPLOAD, TYPE] = process.argv.slice(2);
const say = text => console.log(`RESULT ${KIND} ${text}`);
const ask = async sparql => {
  const r = await fetch(QUERY, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  if (!r.ok) { await r.text(); throw new Error(`status ${r.status}`); }
  return (await r.json()).results.bindings;
};
const XSD = 'http://www.w3.org/2001/XMLSchema#';
// By letters, and those with the same letters by their datatype.
const KINDS = ['"1"@en', `"1"^^<${XSD}integer>`, '"1"', `"2026-12-29"^^<${XSD}date>`, '"Greetings"', '<https://example.org/?a=1&b=2>', '"two lines"', '<urn:value>', '"x"^^<urn:own-kind>'];
const letter = b => { const v = b.type === 'uri' ? `<${b.value}>` : b['xml:lang'] ? `"${b.value}"@${b['xml:lang']}` : b.datatype && b.datatype !== `${XSD}string` ? `"${b.value}"^^<${b.datatype}>` : `"${b.value}"`; return KINDS.indexOf(v); };
const P = 'http://dkg.io/ontology/';
const ORDER = '?s ?p STR(?o) DATATYPE(?o) LANG(?o) ?o';
const run = async (name, count, data) => {
  const graphs = [1, 2].map(i => `urn:graph:${name}:${i}`), meta = `urn:meta:${name}`, quads = [];
  for (const g of graphs) for (let e = 0; e < count; e++) for (const o of KINDS) quads.push(`<urn:e:${String(e).padStart(5, '0')}> <urn:kinds> ${o} <${g}> .`);
  for (let e = 0; e < Math.min(count, 20); e++) quads.push(`<urn:a:${e}> <${P}rootEntity> <urn:e:${String(e).padStart(5, '0')}> <${meta}> .`, `<urn:a:${e}> <${P}batchId> "7"^^<${XSD}integer> <${meta}> .`);
  for (let i = 0; i < quads.length; i += 20000) { const r = await fetch(UPLOAD, { method: 'POST', headers: { 'content-type': TYPE }, body: quads.slice(i, i + 20000).join('\n') }); if (!r.ok) throw new Error(`upload ${r.status}`); await r.text(); }
  const V = graphs.map(g => `<${g}>`).join(' '), both = `VALUES ?g { ${V} } GRAPH ?g { ?s ?p ?o . }`, one = `GRAPH <${graphs[0]}> { ?s ?p ?o }`;
  const since = `${both} OPTIONAL { { SELECT ?root ?bid WHERE { VALUES ?mg { <${meta}> } GRAPH ?mg { ?ka <${P}rootEntity> ?root ; <${P}batchId> ?bid . } } } FILTER(sameTerm(?s, ?root) || STRSTARTS(STR(?s), CONCAT(STR(?root), "/.well-known/genid/"))) BIND(<${XSD}integer>(STR(?bid)) AS ?batch) }`;
  const group = 'GROUP BY ?g ?s ?p ?o HAVING(COUNT(?batch) = 0 || MAX(?batch) > 5)';
  const forms = {
    'several graphs, DISTINCT, by letters': [`SELECT DISTINCT ?g ?s ?p ?o WHERE { ${both} } ORDER BY ?g ${ORDER}`, 2],
    'several graphs, no DISTINCT, by letters': [`SELECT ?g ?s ?p ?o WHERE { ${both} } ORDER BY ?g ${ORDER}`, 2],
    'several graphs, DISTINCT inside, by letters': [`SELECT ?g ?s ?p ?o WHERE { { SELECT DISTINCT ?g ?s ?p ?o WHERE { ${both} } } } ORDER BY ?g ${ORDER}`, 2],
    'several graphs, DISTINCT, by value': [`SELECT DISTINCT ?g ?s ?p ?o WHERE { ${both} } ORDER BY ?g ?s ?p ?o`, 2],
    'one graph, DISTINCT, by letters': [`SELECT DISTINCT ?s ?p ?o WHERE { ${one} } ORDER BY ${ORDER}`, 1],
    'one graph, no DISTINCT, by letters': [`SELECT ?s ?p ?o WHERE { ${one} } ORDER BY ${ORDER}`, 1],
    'one graph, DISTINCT inside, by letters': [`SELECT ?s ?p ?o WHERE { { SELECT DISTINCT ?s ?p ?o WHERE { ${one} } } } ORDER BY ${ORDER}`, 1],
    'since a batch, GROUP BY, by letters': [`SELECT ?g ?s ?p ?o WHERE { ${since} } ${group} ORDER BY ?g ${ORDER}`, 2],
    'since a batch, GROUP BY inside, by letters': [`SELECT ?g ?s ?p ?o WHERE { { SELECT ?g ?s ?p ?o WHERE { ${since} } ${group} } } ORDER BY ?g ${ORDER}`, 2],
    'since a batch, GROUP BY, by value': [`SELECT ?g ?s ?p ?o WHERE { ${since} } ${group} ORDER BY ?g ?s ?p ?o`, 2],
  };
  for (const [form, [sparql, times]] of Object.entries(forms)) {
    try {
      const key = b => `${b.g?.value ?? ''} ${b.s.value} ${letter(b.o)}`;
      const at = performance.now(), all = (await ask(sparql)).map(b => ({ key: key(b), kind: letter(b.o), group: `${b.g?.value ?? ''} ${b.s.value}` })), ms = performance.now() - at;
      const groups = new Map(); for (const { group, kind } of all) groups.set(group, [...(groups.get(group) ?? []), kind]);
      const orders = new Map(); for (const kinds of groups.values()) orders.set(kinds.join(''), (orders.get(kinds.join('')) ?? 0) + 1);
      const runs = all.filter(({ group }, i) => i === 0 || all[i - 1].group !== group).length;
      const inOrder = all.every(({ group }, i) => i === 0 || all[i - 1].group <= group);
      let bad = 0, tried = 0;
      for (const limit of count > 10 ? [997] : [1, 2, 3, 5, 7]) { tried++; const got = []; for (;;) { const page = await ask(`${sparql} OFFSET ${got.length} LIMIT ${limit}`); got.push(...page.map(key)); if (page.length < limit) break; } if (got.join('|') !== all.map(({ key }) => key).join('|')) bad++; if (new Set(got).size !== all.length) bad += 100; }
      say(`${name} | ${form} | rows ${all.length} of ${count * KINDS.length * times} | groups in one piece ${runs === groups.size} and sorted ${inOrder} | values ${[...orders].sort((a, b) => b[1] - a[1]).slice(0, 3).map(([o, n]) => `${o} x${n}`).join(', ')} | page sizes that differ ${bad} of ${tried} | ${ms.toFixed(0)} ms`);
    } catch (error) { say(`${name} | ${form} | ${String(error.message).slice(0, 60)}`); }
  }
};
await run('small', 3);
await run('large', 1500);
