// The questions that looked slower, asked much more often; two servers of the old version show how far equal servers lie apart.
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { TMP, say, start, copy, sleep, middle, NQUADS, JSON_ROWS } from './lib.mjs';
import { parts, sharedMetaRows, sharedMetaOf, HEX, D, X, TYPE } from './data.mjs';
import { Q } from './questions.mjs';
const OLD = '0.5.8', NEW = '0.5.14', f = (ms) => (ms < 10 ? ms.toFixed(3) : ms < 100 ? ms.toFixed(1) : String(Math.round(ms))), dir = `${TMP}/one`;
{ const s = await start(OLD, dir); for (const p of parts(5000)) await s.load(p.join(''));
  // Shared memory with 1,000, 4,000 and 16,000 shares in one graph.
  for (const n of [1000, 4000, 16000]) for (let i = 0; i < n; i += 400) await s.load(Array.from({ length: Math.min(400, n - i) }, (_, k) => [...sharedMetaRows({ n: 1_000_000 + n * 10 + i + k, c: `m${n}` })]).flat().map((r) => `${r} <${sharedMetaOf(`m${n}`)}> .\n`).join('')); await s.stop(); }
copy(dir, `${TMP}/two`); copy(dir, `${TMP}/three`);
const S = { old: await start(OLD, dir), new: await start(NEW, `${TMP}/two`), 'old again': await start(OLD, `${TMP}/three`) }, names = Object.keys(S); await sleep(3000);
const heads = (g, since) => `SELECT DISTINCT ?s WHERE { GRAPH <${g}> { ?s <${D}contentScopeVersion> 2 ; <${D}kaUal> ?headUal ; <${D}assertionVersion> ?headVersion ; <${D}shareOperationId> ?shareId . ?headOperation <${TYPE}> <${D}WorkspaceOperation> ; <${D}contentScopeVersion> 2 ; <${D}kaUal> ?headUal ; <${D}assertionVersion> ?headVersion ; <${D}shareOperationId> ?shareId ; <${D}publishedAt> ?ts . FILTER(?ts >= "${since}"^^<${X}dateTime>) } } LIMIT 100001`;
const graphsOf = (n) => `SELECT DISTINCT ?op ?head ?ual ?version ?shareId ?assertionGraph WHERE { GRAPH <${sharedMetaOf(`m${n}`)}> { ?op <${TYPE}> <${D}WorkspaceOperation> ; <${D}contentScopeVersion> ?opScope ; <${D}contextGraphId> ?operationContextGraphId ; <${D}kaUal> ?ual ; <${D}assertionVersion> ?version ; <${D}shareOperationId> ?shareId ; <${D}publishedAt> ?ts . ?head <${D}contentScopeVersion> ?headScope ; <${D}kaUal> ?ual ; <${D}assertionVersion> ?version ; <${D}shareOperationId> ?shareId ; <${D}assertionGraph> ?assertionGraph . FILTER(STR(?opScope) = "2") FILTER(STR(?headScope) = "2") FILTER(STR(?operationContextGraphId) = "${HEX}/graph-m${n}") FILTER(?ts >= "2026-06-01T00:00:00.000Z"^^<${X}dateTime>) } }`;
const list = Object.fromEntries(['whole graph, 5 to 50 rows', 'whole graph, 300 rows', 'whole graph as quads, 1,500 to 2,000 rows', 'whole graph, 100,000 rows', 'page of 256, first, 1,500 to 2,000 rows', 'page of 256 in the middle of 20,000 rows', 'page of 256 in the middle of 100,000 rows', 'does a graph have rows', 'declared context graphs', 'metadata of one asset', 'confirmed version with OPTIONAL', 'is a context graph known', 'user: who points to an entity, any graph', 'share head and its operation', 'jobs without a key, NOT EXISTS'].map((n) => [n, Q[n]]));
for (const n of [250, 1000, 4000, 16000]) for (const [t, since] of [['half of them', '2026-06-01T00:00:00.000Z'], ['the newest twelfth', '2026-12-01T00:00:00.000Z']]) list[`heads of fresh shares, ${n} shares, ${t}`] = (i) => heads(n === 250 ? sharedMetaOf(5 * (i % 8)) : sharedMetaOf(`m${n}`), since);
for (const n of [1000, 4000]) list[`graphs of fresh shares, ${n} shares`] = () => graphsOf(n);
const ask = async (s, make, i) => { const [q, accept] = [make(i)].flat().length && Array.isArray(make(i)) ? [make(i)[0], NQUADS] : [make(i), JSON_ROWS], t = performance.now(), b = await s.query(q, accept); return [performance.now() - t, b]; };
const key = (b) => createHash('sha256').update((b[0] === 123 ? JSON.parse(b).results?.bindings.map((r) => JSON.stringify(Object.entries(r).sort())) ?? [String(JSON.parse(b).boolean)] : b.toString().split('\n')).sort().join('\n')).digest('hex');
for (const [name, make] of Object.entries(list)) {
  const ms = Object.fromEntries(names.map((n) => [n, []])); let slow = 0; const seen = new Set();
  for (let i = 0; i < 3; i++) for (const n of names) { const [t, b] = await ask(S[n], make, i); slow = Math.max(slow, t); if (i === 0) seen.add(key(b)); }
  const turns = slow > 1500 ? 9 : slow > 300 ? 25 : slow > 50 ? 60 : slow > 10 ? 200 : 900;
  for (let i = 0; i < turns; i++) for (let k = 0; k < 3; k++) { const n = names[(i + k) % 3]; ms[n].push((await ask(S[n], make, i % 20))[0]); }
  const m = names.map((n) => middle(ms[n])), r = (l) => { const s = [...l].sort((x, y) => x - y); return `${f(s[Math.floor(s.length * 0.1)])}-${f(s[Math.floor(s.length * 0.9)])}`; };
  say(`${m[1] / m[0] > 1.1 ? 'SLOWER ' : m[1] / m[0] < 1 / 1.1 ? 'faster ' : '       '}${name} | ${f(m[0])} (${r(ms.old)}) | ${f(m[1])} (${r(ms.new)}) | ${(m[1] / m[0]).toFixed(2)} | old again ${f(m[2])}, ${(m[2] / m[0]).toFixed(2)} | ${turns}${seen.size > 1 ? ' | OTHER ROWS' : ''}`);
}
for (const n of names) await S[n].stop();
for (const [v, d] of [[OLD, dir], [NEW, `${TMP}/two`]]) { const r = spawnSync(`${TMP}/oxigraph-${v}`, ['query', '--location', d, '--query', heads(sharedMetaOf('m4000'), '2026-06-01T00:00:00.000Z'), '--results-format', 'json', '--results-file', `${TMP}/r.json`, '--explain-file', `${TMP}/plan-${v}.json`, '--stats'], { encoding: 'utf8' }); try { const p = readFileSync(`${TMP}/plan-${v}.json`, 'utf8').replaceAll(D, ':').replace(/\s+/g, ' '); say(`plan ${v}: ${p.slice(0, 2100)}`); say(`plan ${v}, second part: ${p.slice(2100, 4200)}`); say(`plan ${v}, third part: ${p.slice(4200, 6300)}`); } catch { say(`no plan of ${v}: ${r.status} ${(r.stderr ?? '').slice(0, 200).replace(/\s+/g, ' ')}`); } }
say('again: done'); process.exit(0);
