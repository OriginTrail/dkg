// Counting 100 large shares: one sub-select for each, or an inner select with outer groups.
const [KIND, QUERY, UPLOAD, TYPE] = process.argv.slice(2);
// A server closes a connection that was idle, and the next request on it fails.
const fetch = async (...args) => { for (let i = 0; ; i++) { try { return await globalThis.fetch(...args); } catch (error) { if (i === 5) throw error; await new Promise(done => setTimeout(done, 50 * (i + 1))); } } };
const say = text => console.log(`RESULT ${KIND} ${text}`);
const ask = async (sparql) => {
  const r = await fetch(QUERY, { method: 'POST', headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: sparql });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 200).replace(/\s+/g, ' ')}`);
  return (await r.json()).results.bindings;
};
const G = i => `urn:share:0xabc/${i}`, EACH = 20_000;
const began = performance.now();
for (let i = 0; i < 100; i++) {
  const r = await fetch(UPLOAD, { method: 'POST', headers: { 'content-type': TYPE }, body: Array.from({ length: EACH }, (_, k) => `<urn:s:${i}:${k}> <urn:value> "value ${k} of ${i}" <${G(i)}> .`).join('\n') });
  if (!r.ok) throw new Error(`upload ${r.status}`);
}
say(`100 graphs of ${EACH} rows put in after ${((performance.now() - began) / 1000).toFixed(0)} s`);
const names = n => Array.from({ length: n }, (_, i) => G(i));
const forms = {
  'one sub-select per graph': g => `SELECT ?g ?count WHERE { ${g.map(x => `{ SELECT (<${x}> AS ?g) (COUNT(*) AS ?count) WHERE { GRAPH <${x}> { ?s ?p ?o } } }`).join(' UNION ')} } ORDER BY ?g`,
  'inner select, outer groups': g => `SELECT ?g (COUNT(*) AS ?count) WHERE { { SELECT ?g ?s ?p ?o WHERE { VALUES ?g { ${g.map(x => `<${x}>`).join(' ')} } GRAPH ?g { ?s ?p ?o } } } } GROUP BY ?g`,
};
for (const n of [1, 10, 100]) for (const [name, form] of Object.entries(forms)) {
  const times = []; let right = true;
  for (let i = 0; i < 3; i++) {
    const at = performance.now();
    try { const rows = await ask(form(names(n))); right &&= rows.length === n && rows.every(r => Number(r.count.value) === EACH); } catch (error) { right = false; say(String(error.message).slice(0, 200)); }
    times.push(Math.round(performance.now() - at));
  }
  say(`count ${n} graphs of ${EACH}, ${name}: ${times.join(', ')} ms, ${right ? 'right' : 'WRONG'}`);
}
