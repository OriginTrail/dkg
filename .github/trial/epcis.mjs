// The event questions of GET /api/epcis/events, built by the repository's own code, over captured events with a graph for each asset.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { TMP, say, start, copy, sleep, middle, random, JSON_ROWS } from './lib.mjs';
import { buildEpcisQuery, buildEpcisPageQuery, contextGraphMetaUri, contextGraphDataUri, contextGraphPrivateUri, contextGraphVerifiableMemoryUri } from './epcis-build.mjs';
const OLD = '0.5.8', NEW = '0.5.14', LIMIT_S = 30, E = 'https://gs1.github.io/EPCIS/', D = 'http://dkg.io/ontology/', X = 'http://www.w3.org/2001/XMLSchema#', T = '<http://www.w3.org/1999/02/22-rdf-syntax-ns#type>', A = '0x2222222222222222222222222222222222222222';
const SIZES = [200, 2000, 10000], cg = (n, old) => `0x1111111111111111111111111111111111111111/events-${n}${old ? '-old' : ''}`, r = random(3), TYPES = ['ObjectEvent', 'ObjectEvent', 'ObjectEvent', 'AggregationEvent', 'TransformationEvent'], STEPS = ['shipping', 'receiving', 'commissioning', 'inspecting', 'packing'], graphs = new Map();
/** One captured event with its document and two other things, 15 to 25 rows. */
function capture(c, i, old) {
  const g = old ? contextGraphDataUri(c) : contextGraphVerifiableMemoryUri(c, `${A}/${i + 1}`), s = `<urn:uuid:${c.length}-${i}>`, type = TYPES[i % 5], rows = [], put = (a, p, o) => rows.push(`${a} ${p} ${o} <${g}> .`), e = (p, o) => put(s, `<${E}${p}>`, o);
  graphs.get(c).add(g); put(s, T, `<${E}${type}>`); if (!old) put(s, `<${D}epcisEventType>`, `<${E}${type}>`);
  e('eventTime', `"${new Date(1.7e12 + i * 600_000).toISOString()}"^^<${X}dateTimeStamp>`); e('eventTimeZoneOffset', '"+00:00"'); e('bizStep', `<https://ref.gs1.org/cbv/BizStep-${STEPS[r.int(5)]}>`); e('disposition', '<https://ref.gs1.org/cbv/Disp-in_progress>'); e('readPoint', `<urn:epc:id:sgln:0614141.${i % 20}.0>`); e('bizLocation', `<urn:epc:id:sgln:0614141.${i % 20}.1>`); e('action', '"OBSERVE"');
  const epc = (k) => `<urn:epc:id:sgtin:0614141.107346.${k}>`;
  if (type === 'AggregationEvent') { e('parentID', `<urn:epc:id:sscc:0614141.${i}>`); for (let k = 0; k < 4; k++) e('childEPCs', epc(i * 5 + k)); } else if (type === 'TransformationEvent') { for (let k = 0; k < 2; k++) { e('inputEPCList', epc(i * 5 + k)); e('outputEPCList', epc(i * 5 + 100 + k)); } } else for (let k = 0; k < 4; k++) e('epcList', epc(i * 5 + k));
  if (i % 3 === 0) put(s, `<${D}epcis/shipmentId>`, `"shipment ${Math.floor(i / 30)}"`);
  const doc = `<urn:document:${c.length}-${i}>`; put(doc, T, `<${E}EPCISDocument>`); put(doc, `<${E}eventList>`, s); put(doc, `<${E}schemaVersion>`, '"2.0"'); put(`<urn:product:${i % 50}>`, T, '<https://schema.org/Product>'); put(`<urn:product:${i % 50}>`, '<https://schema.org/name>', `"product ${i % 50}"`);
  const ual = `<did:dkg:base:8453/${A}/${i + 1}>`, m = contextGraphMetaUri(c), meta = (p, o) => rows.push(`${ual} <${D}${p}> ${o} <${m}> .`);
  if (old) { meta('rootEntity', s); meta('batchId', `"${i}"^^<${X}integer>`); } else { meta('kaUal', ual); meta('assertionGraph', `<${g}>`); meta('assertionVersion', `"1"^^<${X}integer>`); meta('status', '"confirmed"'); }
  return rows;
}
const dir = `${TMP}/one`, scopes = [];
{ const s = await start(OLD, dir); for (const old of [false, true]) for (const n of SIZES) { const c = cg(n, old); graphs.set(c, new Set([contextGraphDataUri(c), contextGraphMetaUri(c), contextGraphPrivateUri(c)])); scopes.push({ c, n, old }); let part = []; for (let i = 0; i < n; i++) { part.push(...capture(c, i, old)); if (part.length > 20_000 || i === n - 1) { await s.load(part.join('\n')); part = []; } } } say(`rows ${(await s.rows('SELECT (COUNT(*) AS ?c) WHERE { GRAPH ?g { ?s ?p ?o } }'))[0].c.value}`); await s.stop(); }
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
const t = (i) => new Date(1.7e12 + i * 600_000).toISOString(), ASK = (n) => ({ 'no filter': {}, 'eventType ObjectEvent': { eventType: 'ObjectEvent' }, 'eventType AggregationEvent': { eventType: 'AggregationEvent' }, 'eventType of another vocabulary, none there': { eventType: 'urn:epcis:CustomEvent' }, 'bizStep': { bizStep: 'shipping' }, 'eventType and bizStep': { eventType: 'ObjectEvent', bizStep: 'shipping' }, 'eventType and from, to': { eventType: 'ObjectEvent', from: t(n * 0.4), to: t(n * 0.6) }, 'from, to': { from: t(n * 0.4), to: t(n * 0.6) }, 'epc': { epc: 'urn:epc:id:sgtin:0614141.107346.51' }, 'anyEPC': { anyEPC: 'urn:epc:id:sgtin:0614141.107346.51' }, 'parentID': { parentID: 'urn:epc:id:sscc:0614141.13' }, 'action': { action: 'OBSERVE' }, 'shipmentId': { shipmentId: 'shipment 3' }, 'eventID': { eventID: null }, 'eventID and eventType': { eventID: null, eventType: 'ObjectEvent' } });
const PART = process.env.PART ?? 'all', chosen = scopes.filter((s) => PART === 'all' || PART === `${s.old ? 'old' : 'new'}-${s.n}`);
const named = (q, c) => q.replace(/\s*WHERE \{/, `\n${[...graphs.get(c)].map((g) => `FROM NAMED <${g}>`).join(' ')} WHERE {`);
for (const { c, n, old } of chosen) for (const [name, given] of Object.entries(ASK(n))) for (const limit of [31, 101]) {
  const p = { ...given, limit }, label = `${old ? 'one graph' : 'graph per asset'}, ${n} events, ${name}, page of ${limit - 1}`; if ('eventID' in p) { p.eventID = `urn:uuid:${c.length}-55`; if (limit > 31) continue; await compare(`${label}, only step`, named(buildEpcisQuery(p, c), c)); continue; }
  const found = await compare(`${label}, step 1`, named(buildEpcisPageQuery(p, c), c)), rows = found[OLD].rows ?? found[NEW].rows; if (!rows?.length) continue;
  await compare(`${label}, step 2`, named(buildEpcisQuery(p, c, [...new Set(rows.map((x) => x.event.value))]), c));
  if (name === 'eventType ObjectEvent' && limit === 31) {
    const q = named(buildEpcisQuery(p, c, [...new Set(rows.map((x) => x.event.value))]), c), iri = `<${E}ObjectEvent>`, line = `FILTER(?eventType = ${iri})`; if (!q.includes(line)) throw new Error('the filter is not there');
    for (const [way, text] of [['as text', `FILTER(STR(?eventType) = "${E}ObjectEvent")`], ['with IN', `FILTER(?eventType IN (${iri}))`], ['with sameTerm', `FILTER(sameTerm(?eventType, ${iri}))`], ['with IF', `FILTER(IF(?eventType = ${iri}, true, false))`]]) await compare(`${label}, step 2, type compared ${way}`, q.replace(line, text));
    await compare(`${label}, one step for all`, named(buildEpcisQuery(p, c), c));
  }
}
for (const v of [OLD, NEW]) await S[v].stop();
if (PART === 'new-200') { const c = cg(200, false), ev = [199, 198, 197].filter((i) => TYPES[i % 5] === 'ObjectEvent').map((i) => `urn:uuid:${c.length}-${i}`), q = named(buildEpcisQuery({ eventType: 'ObjectEvent', limit: 3 }, c, ev), c);
  for (const v of [OLD, NEW]) { const file = `${TMP}/plan-${v}.json`; spawnSync(`${TMP}/oxigraph-${v}`, ['query', '--location', dirs[v], '--query', q, '--results-format', 'json', '--results-file', `${TMP}/r.json`, '--explain-file', file, '--stats'], { stdio: 'ignore', timeout: 120_000 });
    try { const show = (p, d) => { say(`plan ${v} ${'. '.repeat(d)}${p.name.replaceAll(D, 'dkg:').replaceAll(E, 'epcis:').replace(/did:dkg:context-graph:\S*?events-200/g, 'CG').slice(0, 230)} | ${p['number of results']} | ${((p['duration in seconds'] ?? 0) * 1000).toFixed(1)} ms`); for (const k of p.children ?? []) show(k, d + 1); }; show(JSON.parse(readFileSync(file, 'utf8')).plan, 0); } catch (error) { say(`no plan of ${v}: ${error.message.slice(0, 100)}`); } } }
say('epcis: done'); process.exit(0);
