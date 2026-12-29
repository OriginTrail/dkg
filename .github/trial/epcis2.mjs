// The event questions of GET /api/epcis/events, built by the repository's own code, over captured events with a graph for each asset.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { TMP, say, start, copy, sleep, middle, random, JSON_ROWS } from './lib.mjs';
import { buildEpcisQuery, buildEpcisPageQuery, contextGraphMetaUri, contextGraphDataUri, contextGraphPrivateUri, contextGraphVerifiableMemoryUri } from './epcis-build.mjs';
const OLD = '0.5.8', NEW = '0.5.14', LIMIT_S = 30, E = 'https://gs1.github.io/EPCIS/', D = 'http://dkg.io/ontology/', X = 'http://www.w3.org/2001/XMLSchema#', T = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>', A = '0x2222222222222222222222222222222222222222';
const SIZES = [200, 2000], FAT = 60, cg = (n, old) => `0x1111111111111111111111111111111111111111/events-${n}${old ? '-old' : ''}`, r = random(3), TYPES = ['ObjectEvent', 'ObjectEvent', 'ObjectEvent', 'AggregationEvent', 'TransformationEvent'], STEPS = ['shipping', 'receiving', 'commissioning', 'inspecting', 'packing'], graphs = new Map();
/** One captured event with its document and two other things, 15 to 25 rows. */
function capture(c, i, old) {
  const g = old ? contextGraphDataUri(c) : contextGraphVerifiableMemoryUri(c, `${A}/${i + 1}`), s = `<urn:uuid:${c.length}-${i}>`, type = TYPES[i % 5], rows = [], put = (a, p, o) => rows.push(`${a} ${p} ${o} <${g}> .`), e = (p, o) => put(s, `<${E}${p}>`, o);
  graphs.get(c).add(g); put(s, T, `<${E}${type}>`); if (!old) put(s, `<${D}epcisEventType>`, `<${E}${type}>`);
  e('eventTime', `"${new Date(1.7e12 + i * 600_000).toISOString()}"^^<${X}dateTimeStamp>`); e('eventTimeZoneOffset', '"+00:00"'); e('bizStep', `<https://ref.gs1.org/cbv/BizStep-${STEPS[r.int(5)]}>`); e('disposition', '<https://ref.gs1.org/cbv/Disp-in_progress>'); e('readPoint', `<urn:epc:id:sgln:0614141.${i % 20}.0>`); e('bizLocation', `<urn:epc:id:sgln:0614141.${i % 20}.1>`); e('action', '"OBSERVE"');
  const epc = (k) => `<urn:epc:id:sgtin:0614141.107346.${k}>`;
  if (type === 'AggregationEvent') { e('parentID', `<urn:epc:id:sscc:0614141.${i}>`); for (let k = 0; k < 4; k++) e('childEPCs', epc(i * 5 + k)); } else if (type === 'TransformationEvent') { for (let k = 0; k < (c.endsWith('-long') ? FAT : 2); k++) { e('inputEPCList', epc(i * 5 + k)); e('outputEPCList', epc(i * 5 + 100 + k)); } } else for (let k = 0; k < 4; k++) e('epcList', epc(i * 5 + k));
  if (i % 3 === 0) put(s, `<${D}epcis/shipmentId>`, `"shipment ${Math.floor(i / 30)}"`);
  const doc = `<urn:document:${c.length}-${i}>`; put(doc, T, `<${E}EPCISDocument>`); put(doc, `<${E}eventList>`, s); put(doc, `<${E}schemaVersion>`, '"2.0"'); put(`<urn:product:${i % 50}>`, T, '<https://schema.org/Product>'); put(`<urn:product:${i % 50}>`, '<https://schema.org/name>', `"product ${i % 50}"`);
  const ual = `<did:dkg:base:8453/${A}/${i + 1}>`, m = contextGraphMetaUri(c), meta = (p, o) => rows.push(`${ual} <${D}${p}> ${o} <${m}> .`);
  if (old) { meta('rootEntity', s); meta('batchId', `"${i}"^^<${X}integer>`); } else { meta('kaUal', ual); meta('assertionGraph', `<${g}>`); meta('assertionVersion', `"1"^^<${X}integer>`); meta('status', '"confirmed"'); }
  return rows;
}
const dir = `${TMP}/one`, scopes = [];
{ const s = await start(OLD, dir); for (const old of [false, true]) for (const n of SIZES) { const c = cg(n, old); graphs.set(c, new Set([contextGraphDataUri(c), contextGraphMetaUri(c), contextGraphPrivateUri(c)])); scopes.push({ c, n, old }); let part = []; for (let i = 0; i < n; i++) { part.push(...capture(c, i, old)); if (part.length > 20_000 || i === n - 1) { await s.load(part.join('\n')); part = []; } } } { const n = 500, c = `${cg(n, true)}-long`; graphs.set(c, new Set([contextGraphDataUri(c), contextGraphMetaUri(c), contextGraphPrivateUri(c)])); const rows = []; for (let i = 0; i < n; i++) rows.push(...capture(c, i, true)); await s.load(rows.join('\n')); } say(`rows ${(await s.rows('SELECT (COUNT(*) AS ?c) WHERE { GRAPH ?g { ?s ?p ?o } }'))[0].c.value}`); await s.stop(); }
copy(dir, `${TMP}/two`); const dirs = { [OLD]: dir, [NEW]: `${TMP}/two` }, S = {}, open = async (v) => { S[v] = await start(v, dirs[v], { args: ['--timeout-s', String(LIMIT_S)] }); };
for (const v of [OLD, NEW]) await open(v);
let most = {}; const stopped = new Set(); setInterval(() => { for (const v of [OLD, NEW]) { const s = S[v]; if (!s || s.ended || s.stopping) continue; let m; try { m = s.memory().own; } catch { continue; } most[v] = Math.max(most[v] ?? 0, m); if (m > 5000) { stopped.add(v); s.kill().catch(() => {}); } } }, 20);
const send = async (v, q) => { const t = performance.now(); most[v] = 0; let b; try { b = await S[v].query(q, JSON_ROWS); } catch (error) { await sleep(200); const why = stopped.has(v) ? 'over 5 GB of memory' : /HTTP/.test(error.message) ? error.message.slice(0, 80) : null; if (!why) throw error; if (stopped.has(v)) { while (!S[v].ended) await sleep(20); await open(v); stopped.delete(v); } return { ms: performance.now() - t, no: why }; } const ms = performance.now() - t; try { return { ms, most: most[v], rows: JSON.parse(b).results.bindings }; } catch { return { ms, most: most[v], no: `none within ${LIMIT_S} s` }; } };
const key = (rows) => createHash('sha256').update(rows.map((x) => JSON.stringify(Object.entries(x).sort().map(([k, y]) => [k, /List|EPCs/.test(k) ? y.value.split(', ').sort().join() : y.value]))).join('\n')).digest('hex');
const f = (ms) => (ms < 10 ? ms.toFixed(2) : ms < 100 ? ms.toFixed(1) : String(Math.round(ms)));
/** Both versions in turns; stops early when one gives no answer. */
async function compare(name, q) {
  const got = { [OLD]: [], [NEW]: [] }, first = {};
  for (let i = 0, turns = 2; i < turns; i++) { for (const v of i % 2 ? [OLD, NEW] : [NEW, OLD]) { const a = await send(v, q); if (i === 0) first[v] = a; got[v].push(a.ms); } if (first[OLD].no || first[NEW].no) break; if (i === 1) { const slow = Math.max(...got[OLD], ...got[NEW]); turns = slow > 3000 ? 3 : slow > 300 ? 9 : 25; } }
  const [a, b] = [first[OLD], first[NEW]];
  if (a.no || b.no) say(`NO ANSWER ${name} | ${OLD}: ${a.no ?? `${a.rows.length} rows, ${f(a.ms)} ms`} | ${NEW}: ${b.no ?? `${b.rows.length} rows, ${f(b.ms)} ms`} | memory ${a.most ?? '-'} and ${b.most ?? '-'} MB`);
  else { const [x, y] = [middle(got[OLD]), middle(got[NEW])], range = (l) => `${f(Math.min(...l))}-${f(Math.max(...l))}`; say(`${y > x * 1.1 ? 'SLOWER ' : y < x / 1.1 ? 'faster ' : '       '}${name} | ${a.rows.length} rows | ${f(x)} (${range(got[OLD])}) | ${f(y)} (${range(got[NEW])}) | ${(y / x).toFixed(2)} | ${got[OLD].length} | memory at most ${a.most} and ${b.most} MB${key(a.rows) === key(b.rows) ? '' : ' | OTHER ROWS'}`); }
  return first;
}

const named = (q, c) => q.replace(/\s*WHERE \{/, `\n${[...graphs.get(c)].map((g) => `FROM NAMED <${g}>`).join(' ')} WHERE {`), QS = {};
const TURN = process.env.TURN;
// 1. One step for all events of a type, while events of another type hold long lists (60 inputs and 60 outputs).
{ const c = `${cg(500, true)}-long`; for (const [name, p] of Object.entries({ 'no filter': {}, 'eventType ObjectEvent': { eventType: 'ObjectEvent' }, 'eventType TransformationEvent': { eventType: 'TransformationEvent' } })) { const q = named(buildEpcisQuery({ ...p, limit: 31 }, c), c); await compare(`long lists, 500 events, ${name}, one step for all`, q); }
  const p = { eventType: 'ObjectEvent', limit: 31 }, found = await compare('long lists, 500 events, eventType ObjectEvent, step 1', named(buildEpcisPageQuery(p, c), c)); await compare('long lists, 500 events, eventType ObjectEvent, step 2', named(buildEpcisQuery(p, c, [...new Set(found[OLD].rows.map((x) => x.event.value))]), c)); }
// 2. How the number of OPTIONAL blocks counts: one asset's record, as in assertion-history-query.ts.
{ const c = cg(2000, false), m = contextGraphMetaUri(c), names = ['assertionGraph', 'assertionVersion', 'status', 'memoryLayer', 'wmCurrentAssertion', 'swmCurrentAssertion', 'vmCurrentAssertion', 'shareOperationId', 'kaId', 'reservedUal', 'publishedUal', 'contentScopeVersion', 'a1', 'a2', 'a3', 'a4'], ual = `<did:dkg:base:8453/${A}/7>`;
  for (const k of [0, 2, 4, 8, 11, 16]) { const q = `SELECT * WHERE { GRAPH <${m}> { ${ual} <${D}kaUal> ?u . ${names.slice(0, k).map((x) => `OPTIONAL { ${ual} <${D}${x}> ?${x} }`).join(' ')} } }`; for (let again = 0; again < 2; again++) await compare(`one asset's record, ${k} OPTIONAL`, q); QS[`one record, ${k} OPTIONAL`] = q; } }
// 3. Named graphs and events.
for (const [n, old] of [[200, false], [2000, false], [2000, true]]) { const c = cg(n, old), ids = Array.from({ length: n }, (_, i) => n - 1 - i).filter((i) => TYPES[i % 5] === 'ObjectEvent').map((i) => `urn:uuid:${c.length}-${i}`); for (const k of [1, 5, 31]) { const q = named(buildEpcisQuery({ limit: k }, c, ids.slice(0, k)), c); await compare(`${old ? 'one graph' : `${n} graphs`}, step 2, ${k} events`, q); QS[`${old ? 'one graph' : `${n} graphs`}, step 2, ${k} events`] = q; } 
  const q = named(`SELECT ?s ?t ?b WHERE { GRAPH ?g { VALUES ?s { ${ids.slice(0, 31).map((x) => `<${x}>`).join(' ')} } ?s ${T} ?t . OPTIONAL { ?s <${E}bizStep> ?b } } }`, c); await compare(`${old ? 'one graph' : `${n} graphs`}, a short question about 31 events`, q); QS[`${old ? 'one graph' : `${n} graphs`}, a short question about 31 events`] = q; }
for (const v of [OLD, NEW]) await S[v].stop();
// 4. Planning and running apart, middle of seven.
const { writeFileSync } = await import('node:fs'), plans = {};
for (const [name, q] of Object.entries(QS)) { const out = []; for (const v of [OLD, NEW]) { const a = [], b = []; for (let i = 0; i < 7; i++) { const file = `${TMP}/plan.json`; writeFileSync(`${TMP}/q.rq`, q); spawnSync(`${TMP}/oxigraph-${v}`, ['query', '--location', dirs[v], '--query-file', `${TMP}/q.rq`, '--results-format', 'json', '--results-file', `${TMP}/r.json`, '--explain-file', file, '--stats'], { stdio: 'ignore', timeout: 120_000 }); const p = JSON.parse(readFileSync(file, 'utf8')); a.push(p['planning duration in seconds'] * 1000); b.push(p.plan['duration in seconds'] * 1000); plans[`${name} ${v}`] = p.plan; } out.push(`${f(middle(a))} + ${f(middle(b))}`); } say(`planning + running, ms: ${name} | ${out.join(' | ')}`); }
// 5. Where the running time goes: the steps whose own time differs most.
if (TURN === '1') for (const name of ['2000 graphs, step 2, 31 events']) for (const v of [OLD, NEW]) { const l = []; const walk = (p) => { const own = p['duration in seconds'] - (p.children ?? []).reduce((x, k) => x + k['duration in seconds'], 0); l.push([own * 1000, p.name, p['number of results']]); for (const k of p.children ?? []) walk(k); }; walk(plans[`${name} ${v}`]); l.sort((x, y) => y[0] - x[0]); for (const [ms, n, r] of l.slice(0, 8)) say(`own time ${v} ${ms.toFixed(1)} ms | ${r} rows | ${n.slice(0, 160)}`); }
say('epcis2: done'); process.exit(0);
