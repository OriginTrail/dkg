// The same values written and read by two versions of the server: which text comes back?
import { writeFileSync, existsSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { TMP, say, start, copy, NQUADS } from './lib.mjs';
import { kinds, literal, iris } from './kinds.mjs';
const [OLD, NEW] = ['0.5.8', '0.5.14'], P = 'urn:p', BY_LOAD = 'urn:g:load', BY_INSERT = 'urn:g:insert';
const values = kinds(), byS = new Map(values.map((v) => [v.s, v]));
const canon = existsSync(`${TMP}/canon.mjs`) ? (await import(`${TMP}/canon.mjs`)).canonicalizeObjectTermForHash : null;
const show = (t) => JSON.stringify(t.length > 130 ? `${t.slice(0, 120)}… (${t.length})` : t);
const sha = (b) => createHash('sha256').update(b).digest('hex').slice(0, 16);
say(`text: ${values.length} values of ${new Set(values.map((v) => v.kind)).size} kinds, ${iris.length} IRIs in four places`);
async function write(server) {
  const refused = { load: [], insert: [] };
  const batches = []; for (let i = 0; i < values.length; i += 200) batches.push(values.slice(i, i + 200));
  const put = async (way, batch) => {
    try {
      if (way === 'load') await server.load(batch.map((v) => `<${v.s}> <${P}> ${literal(v)} <${BY_LOAD}> .\n`).join(''));
      else await server.update(`INSERT DATA { GRAPH <${BY_INSERT}> { ${batch.map((v) => `<${v.s}> <${P}> ${literal(v)} .`).join('\n')} } }`);
    } catch (error) { if (!/HTTP 4/.test(error.message)) throw error; if (batch.length === 1) { refused[way].push(batch[0].s); return; } for (const v of batch) await put(way, [v]); }
  };
  for (const way of ['load', 'insert']) for (const b of batches) await put(way, b);
  for (const [i, iri] of iris.entries()) for (const [n, q] of [`<${iri}> <${P}> <urn:o> <urn:iri:s${i}> .`, `<urn:s> <${iri}> <urn:o> <urn:iri:p${i}> .`, `<urn:s> <${P}> <${iri}> <urn:iri:o${i}> .`, `<urn:s> <${P}> "${i}-${iri.length}" <${iri}> .`].entries()) { try { await server.load(q); } catch (error) { if (!/HTTP 4/.test(error.message)) throw error; refused.load.push(`iri ${n} ${iri}`); } }
  return refused;
}
async function read(server) {
  const out = {};
  for (const g of [BY_LOAD, BY_INSERT]) {
    out[`select ${g}`] = await server.query(`SELECT ?s ?p ?o WHERE { GRAPH <${g}> { ?s ?p ?o } }`);
    out[`construct quads ${g}`] = await server.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${g}> { ?s ?p ?o } }`, NQUADS);
    out[`construct triples ${g}`] = await server.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${g}> { ?s ?p ?o } }`, 'application/n-triples');
    out[`select tsv ${g}`] = await server.query(`SELECT ?s ?o WHERE { GRAPH <${g}> { ?s ?p ?o } }`, 'text/tab-separated-values');
    out[`text ${g}`] = await server.query(`SELECT ?s (STR(?o) AS ?t) (DATATYPE(?o) AS ?d) (LANG(?o) AS ?l) (STRLEN(STR(?o)) AS ?n) WHERE { GRAPH <${g}> { ?s ?p ?o } }`);
    out[`store ${g}`] = (await server.send('GET', `/store?graph=${encodeURIComponent(g)}`, undefined, { accept: 'application/n-triples' })).body;
  }
  out['store all'] = (await server.send('GET', '/store', undefined, { accept: NQUADS })).body;
  out['iris'] = await server.query('SELECT ?g ?s ?p ?o WHERE { GRAPH ?g { ?s ?p ?o } FILTER(!STRSTARTS(STR(?g), "urn:g:")) }');
  return out;
}
/** What came back for each entity, as one text. */
const told = (body) => { const m = new Map(); for (const r of JSON.parse(body).results.bindings) { const t = JSON.stringify(r.o); m.set(r.s.value, m.has(r.s.value) ? `${m.get(r.s.value)} AND ${t}` : t); } return m; };
const term = (o) => { const b = JSON.parse(o); return `"${b.value.replace(/[\\"\n\r]/g, (c) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r' })[c])}"${b['xml:lang'] ? `@${b['xml:lang']}${b['its:dir'] ? `--${b['its:dir']}` : ''}` : b.datatype ? `^^<${b.datatype}>` : ''}`; };
function compare(name, a, b) {
  let same = 0; const other = [];
  for (const k of Object.keys(a)) { if (a[k].equals(b[k])) { same++; continue; } const la = a[k].toString().split(k.startsWith('select urn') || k.startsWith('text') || k === 'iris' ? /(?<=\}),(?=\{"s"|\{"g")/ : '\n').sort(), lb = b[k].toString().split(k.startsWith('select urn') || k.startsWith('text') || k === 'iris' ? /(?<=\}),(?=\{"s"|\{"g")/ : '\n').sort(); const inA = new Set(la), inB = new Set(lb); other.push(`${k}: ${la.length} and ${lb.length} rows, ${la.filter((l) => !inB.has(l)).length} only in the first, ${lb.filter((l) => !inA.has(l)).length} only in the second`); }
  say(`${name}: ${same} of ${Object.keys(a).length} answers are the same byte for byte${other.length ? '; not the same: ' + other.join(' | ') : ''}`);
  const ma = told(a[`select ${BY_LOAD}`]), mb = told(b[`select ${BY_LOAD}`]), diff = []; for (const v of values) if (ma.get(v.s) !== mb.get(v.s)) diff.push(v);
  const per = {}; for (const v of diff) (per[v.kind] ??= []).push(v);
  for (const [kind, list] of Object.entries(per)) { say(`${name}: ${kind}: ${list.length} values with another text`); for (const v of list.slice(0, 14)) say(`   written ${show(v.lex)}  first ${show(ma.get(v.s) ? JSON.parse(ma.get(v.s)).value : 'nothing')}  second ${show(mb.get(v.s) ? JSON.parse(mb.get(v.s)).value : 'nothing')}`); }
  return diff;
}
async function find(server, name, texts) {
  // Does a question that names the value find the row?
  const missed = {}; let n = 0;
  for (const g of [BY_LOAD, BY_INSERT]) for (const v of values) {
    if (v.lex.length > 70_000) continue; const t = texts(v); if (!t) continue; n++;
    let r; try { r = JSON.parse(await server.query(`ASK { GRAPH <${g}> { <${v.s}> <${P}> ${t} } }`)).boolean; } catch { r = false; }
    if (!r) (missed[v.kind] ??= []).push(v);
  }
  say(`${name}: ${n} questions that name the value, ${Object.values(missed).flat().length} found no row`);
  for (const [k, list] of Object.entries(missed)) say(`   not found: ${k}: ${list.length}, for example ${list.slice(0, 16).map((v) => show(v.lex)).join(' ')}`);
}
const count = async (server) => Number((await server.rows(`SELECT (COUNT(*) AS ?c) WHERE { GRAPH ?g { ?s ?p ?o } }`))[0].c.value);
async function again(server, name) {
  const before = await count(server); await write(server); const after = await count(server);
  const twice = {}; for (const [s, t] of told(await server.query(`SELECT ?s ?o WHERE { GRAPH <${BY_LOAD}> { ?s ?p ?o } }`))) if (t.includes(' AND ')) (twice[byS.get(s).kind] ??= []).push([byS.get(s), t]);
  say(`${name}: the same rows written once more: ${before} rows before, ${after} after`);
  for (const [k, list] of Object.entries(twice)) { say(`   now twice: ${k}: ${list.length}`); for (const [v, t] of list.slice(0, 6)) say(`      written ${show(v.lex)}: ${t.slice(0, 300)}`); }
}
async function remove(server, name) {
  for (let i = 0; i < values.length; i += 200) { const part = values.slice(i, i + 200); const one = (list) => server.update(`DELETE DATA { GRAPH <${BY_LOAD}> { ${list.map((v) => `<${v.s}> <${P}> ${literal(v)} .`).join('\n')} } }`); try { await one(part); } catch { for (const v of part) { try { await one([v]); } catch { /* refused */ } } } }
  const left = told(await server.query(`SELECT ?s ?o WHERE { GRAPH <${BY_LOAD}> { ?s ?p ?o } }`)), per = {}; for (const s of left.keys()) (per[byS.get(s).kind] ??= []).push(byS.get(s));
  say(`${name}: deleted by naming the written value: ${left.size} rows are left`); for (const [k, list] of Object.entries(per)) say(`   left: ${k}: ${list.length}, for example ${list.slice(0, 16).map((v) => show(v.lex)).join(' ')}`);
}
async function round(first, second) {
  const dir = `${TMP}/text-${first}`; let s = await start(first, dir);
  const refused = await write(s), one = await read(s);
  say(`${first} writes and reads: ${await count(s)} rows, refused ${refused.load.length} loads and ${refused.insert.length} inserts`);
  const m = told(one[`select ${BY_LOAD}`]), mi = told(one[`select ${BY_INSERT}`]);
  say(`${first}: loaded and inserted values read differently: ${values.filter((v) => m.has(v.s) && mi.has(v.s) && m.get(v.s) !== mi.get(v.s)).length}`);
  await find(s, `${first} on its own store, value as written`, literal); await find(s, `${first} on its own store, value as read`, (v) => m.has(v.s) && term(m.get(v.s)));
  await s.stop(); for (const n of [1, 2, 3]) copy(dir, `${dir}-${n}`);
  s = await start(first, `${dir}-1`); await again(s, `${first} on its own store`); await remove(s, `${first} on its own store`); await s.stop();
  s = await start(second, `${dir}-2`); const two = await read(s);
  const diff = compare(`written by ${first}, read by ${first} and by ${second}`, one, two);
  await find(s, `${second} on the store of ${first}, value as written`, literal); await find(s, `${second} on the store of ${first}, value as ${first} read it`, (v) => m.has(v.s) && term(m.get(v.s)));
  await again(s, `${second} on the store of ${first}`); await remove(s, `${second} on the store of ${first}`); await s.stop();
  s = await start(first, `${dir}-2`); say(`${first} opens it again after ${second} wrote to it: ${await count(s)} rows`); await s.stop();
  return { refused, one, two, diff };
}
const old = await round(OLD, NEW), now = await round(NEW, OLD);
const only = (a, b) => a.filter((x) => !b.includes(x));
for (const way of ['load', 'insert']) say(`refused by ${way}: only by ${OLD}: ${JSON.stringify(only(old.refused[way], now.refused[way]).slice(0, 20).map((s) => byS.has(s) ? literal(byS.get(s)).slice(0, 80) : s))}; only by ${NEW}: ${JSON.stringify(only(now.refused[way], old.refused[way]).slice(0, 20).map((s) => byS.has(s) ? literal(byS.get(s)).slice(0, 80) : s))}; both: ${JSON.stringify(old.refused[way].filter((s) => now.refused[way].includes(s)).slice(0, 30).map((s) => byS.has(s) ? literal(byS.get(s)).slice(0, 60) : s.slice(0, 60)))}`);
compare(`each version writes and reads its own (${OLD}, ${NEW})`, old.one, now.one);
if (canon) for (const [version, r] of [[OLD, old], [NEW, now]]) {
  const m = told(r.one[`select ${BY_LOAD}`]), off = {}; let n = 0;
  for (const v of values) if (m.has(v.s)) { n++; const a = canon(literal(v)), b = canon(term(m.get(v.s))); if (a !== b) (off[v.kind] ??= []).push([v, a, b]); }
  say(`the node's own form of a value, from the written text and from what ${version} gives back: ${n} compared, ${Object.values(off).flat().length} differ`);
  for (const [k, list] of Object.entries(off)) { say(`   ${k}: ${list.length}`); for (const [v, a, b] of list.slice(0, 8)) say(`      written ${show(v.lex)}: ${show(a.slice(0, 80))} and ${show(b.slice(0, 80))}`); }
}
say(`hashes of the complete store: ${OLD} ${sha(old.one['store all'])}, read by ${NEW} ${sha(old.two['store all'])}; ${NEW} ${sha(now.one['store all'])}, read by ${OLD} ${sha(now.two['store all'])}`);
say('text: done');
