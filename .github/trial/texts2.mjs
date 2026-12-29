// Every SPARQL text that the unit tests send, sent to both versions of the server over the same rows.
// The rows: what the tests insert themselves, and for each question some made-up rows that fit its patterns.
import { createRequire } from 'node:module';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { TMP, say, start, sleep, middle, NQUADS, JSON_ROWS, random } from './lib.mjs';
const { Parser } = createRequire(`${TMP}/np/package.json`)('sparqljs');
const OLD = '0.5.8', NEW = '0.5.14', ROUND = process.env.ROUND ?? 'all', X = 'http://www.w3.org/2001/XMLSchema#', MANY = Number(process.env.MANY ?? 60), FEW = Number(process.env.FEW ?? 6), BUDGET = Number(process.env.MINUTES ?? 80) * 60_000, began = performance.now();
const texts = new Map();
for (const f of readdirSync(`${TMP}/notes`)) for (const line of readFileSync(join(TMP, 'notes', f, 'texts.jsonl'), 'utf8').split('\n')) { if (!line) continue; const r = JSON.parse(line), k = `${r.kind} ${r.text}`; if (!texts.has(k)) texts.set(k, r); }
const all = [...texts.values()], ordered = (t) => /ORDER\s+BY/i.test(t), one = (t) => t.replace(/\s+/g, ' ').trim();
const asked = all.filter((r) => r.kind === 'query' && ordered(r.text) === (ROUND !== 'all' && ROUND !== 'updates')), updates = all.filter((r) => r.kind === 'update');
// --- rows
const esc = (t) => t.replace(/[\\"\n\r]/g, (c) => ({ '\\': '\\\\', '"': '\\"', '\n': '\\n', '\r': '\\r' })[c]);
const nt = (t) => t.termType === 'NamedNode' ? `<${t.value}>` : t.termType === 'BlankNode' ? `_:${t.value.replace(/[^A-Za-z0-9]/g, '')}` : `"${esc(t.value)}"${t.language ? `@${t.language}` : t.datatype && t.datatype.value !== `${X}string` ? `^^<${t.datatype.value}>` : ''}`;
const quads = new Set(), KIND = { texts: (o) => /"$/.test(o), numbers: (o) => /^"[+-]?\d+(\.\d+)?"\^\^<[^>]*#(integer|decimal)>$/.test(o), times: (o) => /^"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z"\^\^<[^>]*#dateTime>$/.test(o) };
const put = (s, p, o, g) => { if (s[0] === '"' || p[0] !== '<' || (g && g[0] !== '<')) return; if (o[0] === '"' && KIND[ROUND] && !KIND[ROUND](o)) return; if (/[\s{}|\\^`]/.test(s + p + g) || (o[0] === '<' && /[\s{}|\\^`"]/.test(o))) return; quads.add(`${s} ${p} ${o} ${g ? `${g} ` : ''}.`); };
let unread = 0, made = 0;
const parse = (t) => new Parser({ skipValidation: true, prefixes: { xsd: X } }).parse(t);
for (const r of updates) if (/INSERT\s+DATA/i.test(r.text) && !r.refused) { try { for (const u of parse(r.text).updates) if (u.updateType === 'insert') for (const g of u.insert) for (const t of g.triples) put(nt(t.subject), nt(t.predicate), nt(t.object), g.type === 'graph' ? nt(g.name) : ''); } catch { unread++; } }
const own = quads.size;
/** Rows that fit the patterns of one question, `k` different ones for each variable. */
function fit(r, k, id) {
  const q = parse(r.text), t = r.text, asIri = new Set(), from = (q.from?.default ?? []).map((g) => `<${g.value}>`), triples = [];
  const starts = (v) => new RegExp(`STRSTARTS\\(\\s*STR\\(\\?${v}\\),\\s*"([^"]*)"`, 'i').exec(t)?.[1], ends = (v) => new RegExp(`STRENDS\\(\\s*STR\\(\\?${v}\\),\\s*"([^"]*)"`, 'i').exec(t)?.[1];
  const equal = (v) => { const m = new RegExp(`\\?${v}\\s*(?:=|IN\\s*\\()\\s*(<[^>\\s]*>|"(?:[^"\\\\]|\\\\.)*"(?:\\^\\^<[^>]*>)?)`, 'i').exec(t); return m?.[1]; };
  const lists = new Map(), name = (v) => v.value;
  const walk = (patterns, g, take) => { for (const p of patterns ?? []) {
    if (p.type === 'bgp') for (const x of p.triples) triples.push({ x, g, take });
    else if (p.type === 'graph') { if (p.name.termType === 'Variable') asIri.add(name(p.name)); walk(p.patterns, p.name, take); }
    else if (p.type === 'group') walk(p.patterns, g, take);
    else if (p.type === 'optional') walk(p.patterns, g, (i) => take(i) && i % 2 === 0);
    else if (p.type === 'minus') walk(p.patterns, g, (i) => take(i) && i % 3 === 0);
    else if (p.type === 'union') p.patterns.forEach((b, n) => walk([b], g, (i) => take(i) && i % p.patterns.length === n % p.patterns.length));
    else if (p.type === 'query') walk(p.where, g, take);
    else if (p.type === 'values') for (const v of Object.keys(p.values[0] ?? {})) lists.set(v.slice(1), p.values.map((row) => row[v] && nt(row[v])).filter(Boolean));
    else if (p.type === 'filter' || p.type === 'bind') inner(p.expression, g, take);
  } };
  const inner = (e, g, take) => { if (!e || typeof e !== 'object') return; if (e.type === 'operation' && /exists/.test(e.operator)) walk(e.args.filter((a) => a.type), g, e.operator === 'exists' ? take : (i) => take(i) && i % 3 === 0); else for (const a of e.args ?? []) inner(a, g, take); };
  walk(q.where, null, () => true);
  for (const { x } of triples) for (const y of [x.subject, x.predicate]) if (y.termType === 'Variable') asIri.add(name(y));
  const value = (y, i, place) => {
    if (y.termType !== 'Variable') return y.termType === 'BlankNode' ? `<urn:b:${id}:${y.value.replace(/[^A-Za-z0-9]/g, '')}:${i}>` : nt(y);
    const v = name(y), l = lists.get(v); if (l?.length) return l[i % l.length];
    if (i % 2 === 0) { const c = equal(v); if (c && (c[0] === '<' || !asIri.has(v))) return c; }
    if (place === 'g') return `<${starts(v) ?? `urn:g:${id}:`}${i % 5}${ends(v) ?? ''}>`;
    if (asIri.has(v) || new RegExp(`isIRI\\(\\?${v}\\)`, 'i').test(t)) return `<${starts(v) ?? `urn:v:${id}:${v}:`}${i}${ends(v) ?? ''}>`;
    const kind = ROUND === 'texts' ? 't' : ROUND === 'numbers' ? 'n' : ROUND === 'times' ? 'd' : /time|at$|ts$|date/i.test(v) ? 'd' : /count|version|^n$|num|id$|epoch|seq|amount|bytes|batch/i.test(v) ? 'n' : 't';
    const d = `20${10 + (i % 17)}-0${1 + (i % 9)}-1${i % 10}T0${i % 10}:00:0${i % 7}Z`;
    return kind === 'n' ? `"${i}"^^<${X}integer>` : kind === 'd' ? `"${d}"^^<${X}dateTime>` : /time|at$|ts$|date/i.test(v) ? `"${d}"` : `"${esc(starts(v) ?? '')}${v} ${i}"`;
  };
  const link = (s, p, o, g, i, n = 0) => {
    if (p.type !== 'path') { put(s, value(p, i), o, g); return; }
    const it = p.items; if (p.pathType === '/') { let at = s; it.forEach((x, j) => { const next = j === it.length - 1 ? o : `<urn:m:${id}:${n}${j}:${i}>`; link(at, x, next, g, i, `${n}${j}`); at = next; }); } else if (p.pathType === '^') { if (o[0] === '<') link(o, it[0], s, g, i, n); } else if (p.pathType === '|') link(s, it[i % it.length], o, g, i, n); else if (p.pathType !== '!') link(s, it[0], o, g, i, n);
  };
  for (let i = 0; i < k; i++) for (const { x, g, take } of triples) { if (!take(i)) continue; const gs = g ? [value(g, i, 'g')] : from.length ? [from[i % from.length]] : ['']; for (const w of gs) link(value(x.subject, i), x.predicate, value(x.object, i), w, i); }
}
const shapes = new Set(), sorted = [...all.filter((r) => r.kind === 'query' && !r.refused)].sort((a, b) => a.text.length - b.text.length);
for (const [n, r] of sorted.entries()) { try { fit(r, ROUND === 'updates' ? 2 : shapes.has(r.shape) ? FEW : MANY, n); made++; } catch { unread++; } shapes.add(r.shape); }
const rows = [...quads]; quads.clear(); say(`${ROUND}: ${all.length} texts (${asked.length} questions in this round), ${own} rows from the tests, ${rows.length} rows in all; ${unread} texts without own rows`);
const servers = {}, open = (v) => start(v, `${TMP}/texts-${v}`, { args: ['--timeout-s', '15'] });
// A question that takes more than 4 GB of memory is stopped together with its server, which then starts again.
const LIMIT = 4500, HARD = 20_000, since = {}, stopped = new Set(), overdue = new Set(); setInterval(() => { for (const v of [OLD, NEW]) { const s = servers[v]; if (!s || s.ended || s.stopping) continue; let m; try { m = s.memory().own; } catch { continue; } const late = since[v] && performance.now() - since[v] > HARD; if (m > LIMIT || late) { if (late) overdue.add(v); stopped.add(v); s.kill().catch(() => {}); } } }, 50);
const alive = async (v) => { if (!stopped.has(v)) return false; while (!servers[v].ended) await sleep(20); servers[v] = await open(v); servers[v].most = 1.5e8; stopped.delete(v); return true; };
for (const v of [OLD, NEW]) { const s = servers[v] = await open(v); for (let i = 0; i < rows.length; i += 20_000) await s.load(rows.slice(i, i + 20_000).join('\n')); }
rows.length = 0; if (ROUND !== 'updates') for (const v of [OLD, NEW]) servers[v].most = 1.5e8;
const COUNT = 'SELECT (COUNT(*) AS ?c) WHERE { { ?s ?p ?o } UNION { GRAPH ?g { ?s ?p ?o } } }', count = async (v) => Number((await servers[v].rows(COUNT))[0].c.value);
say(`${ROUND}: ${await count(OLD)} and ${await count(NEW)} rows stored`);
const hash = (t) => createHash('sha256').update(t).digest('hex');
/** One answer as a sorted list of rows, blank nodes without their names. */
function answer(status, body, quadsAsked) {
  if (status !== 200) return { no: `HTTP ${status} ${one(body.toString()).slice(0, 160)}` };
  const t = body.toString(); if (quadsAsked) { const l = t.split('\n').filter(Boolean).map((x) => x.replace(/_:\w+/g, '_:b')); return { list: l }; }
  let j; try { j = JSON.parse(t); } catch { return { no: 'the answer breaks off (time limit)' }; }
  if ('boolean' in j) return { list: [String(j.boolean)] };
  return { list: j.results.bindings.map((r) => JSON.stringify(Object.keys(r).sort().map((k) => [k, r[k].type === 'bnode' ? 'b' : r[k]]))) };
}
const send = async (v, text) => { const bare = text.replace(/<[^<>\s]*>|"(?:[^"\\\n]|\\.)*"|#[^\n]*/g, ' '), g = /^\s*(?:(?:PREFIX\s+\S*\s*|BASE\s+))*\s*(CONSTRUCT|DESCRIBE)\b/i.test(bare); const t = since[v] = performance.now(); let r; try { r = await servers[v].send('POST', '/query', text, { 'content-type': 'application/sparql-query; charset=utf-8', accept: g ? NQUADS : JSON_ROWS }); } catch (error) { if (/too large/.test(error.message)) { since[v] = 0; await sleep(200); return { ms: performance.now() - t, no: 'an answer over 150 MB' }; } await sleep(100); since[v] = 0; const late = overdue.delete(v); if (await alive(v)) return { ms: performance.now() - t, no: late ? 'no end after 20 s, past its time limit' : 'more than 4 GB of memory' }; throw error; } since[v] = 0; return { ms: performance.now() - t, ...answer(r.status, r.body, g) }; };
const where = (r) => (r.at ?? []).slice(0, 2).join(', ');
if (ROUND !== 'updates') {
  const r = random(5), PARTS = Number(process.env.PARTS ?? 1), PART = Number(process.env.PART ?? 0), order = asked.map((x) => [r(), x]).sort((a, b) => a[0] - b[0]).map((x) => x[1]).slice(Number(process.env.FROM ?? 0)).filter((_, i) => i % PARTS === PART), free = /\b(NOW|RAND|UUID|STRUUID|BNODE)\s*\(/i;
  const n = { same: 0, empty: 0, both: 0, only: 0, rows: 0, choice: 0, order: 0, limit: 0, late: 0, left: 0 }, slow = [], sums = { [OLD]: 0, [NEW]: 0 }, told = new Set(), note = (kind, x, text) => { const key = `${kind} ${x.shape}`; if (told.has(key)) return; told.add(key); if ([...told].filter((k) => k.startsWith(kind)).length <= 25) say(`${kind}: ${text}; asked at ${where(x)} | ${one(x.text).slice(0, 1400)}`); };
  for (const [i, x] of order.entries()) {
    if (performance.now() - began > BUDGET) { n.left = order.length - i; break; }
    const got = {}; for (const v of i % 2 ? [OLD, NEW] : [NEW, OLD]) got[v] = await send(v, x.text);
    const a = got[OLD], b = got[NEW]; sums[OLD] += a.ms; sums[NEW] += b.ms;
    if (a.no && b.no) { if (/time|memory|150 MB/i.test(a.no + b.no) || a.ms > 12_000) n.late++; else n.both++; continue; }
    if (a.no || b.no) { n.only++; note('ONLY ONE ANSWERS', x, `${OLD}: ${a.no ?? `${a.list.length} rows, ${Math.round(a.ms)} ms`}, ${NEW}: ${b.no ?? `${b.list.length} rows, ${Math.round(b.ms)} ms`}`); continue; }
    if (Math.max(a.ms, b.ms) > 20 && (b.ms > a.ms * 1.3 || a.ms > b.ms * 1.3)) slow.push(x);
    if (!a.list.length && !b.list.length) { n.empty++; continue; }
    const sa = [...a.list].sort(), sb = [...b.list].sort();
    if (sa.join('\n') === sb.join('\n')) { n.same++; if (ordered(x.text) && a.list.join('\n') !== b.list.join('\n')) { n.order++; note('SAME ROWS, OTHER ORDER', x, `${a.list.length} rows, first other place ${a.list.findIndex((l, k) => l !== b.list[k])}`); } continue; }
    if (free.test(x.text)) { n.same++; continue; }
    if (/\bLIMIT\b|\bOFFSET\b/i.test(x.text) && sa.length === sb.length) { n.limit++; if (ordered(x.text)) note('LIMIT WITH AN ORDER, OTHER ROWS', x, `${sa.length} rows`); continue; }
    if (/GROUP_CONCAT|SAMPLE\s*\(/i.test(x.text) && sa.length === sb.length) { n.choice++; note('OTHER CHOICE', x, `${sa.length} rows, for example ${sa.find((l, k) => l !== sb[k]).slice(0, 200)} and ${sb.find((l, k) => l !== sa[k]).slice(0, 200)}`); continue; }
    n.rows++; const ina = new Set(sa), inb = new Set(sb); note('OTHER ROWS', x, `${sa.length} and ${sb.length} rows, only ${OLD}: ${sa.find((l) => !inb.has(l))?.slice(0, 200)}, only ${NEW}: ${sb.find((l) => !ina.has(l))?.slice(0, 200)}`);
  }
  say(`${ROUND}: same rows ${n.same} (of them another order among equals or not: ${n.order}), nothing in both ${n.empty}, refused by both ${n.both}, too long or too large in both ${n.late}, only one answers ${n.only}, OTHER ROWS ${n.rows}, a limit with other rows ${n.limit}, another choice in GROUP_CONCAT or SAMPLE ${n.choice}, left out for time ${n.left}; time of all: ${(sums[OLD] / 1000).toFixed(0)} s and ${(sums[NEW] / 1000).toFixed(0)} s`);
  // The ones that looked slower or faster, five times in turns.
  const again = []; for (const x of slow) { if (performance.now() - began > BUDGET + 25 * 60_000) { say(`${slow.length - again.length} not measured again for time`); break; } const ms = { [OLD]: [], [NEW]: [] }; for (let i = 0; i < 5; i++) for (const v of i % 2 ? [OLD, NEW] : [NEW, OLD]) ms[v].push((await send(v, x.text)).ms); again.push({ x, a: middle(ms[OLD]), b: middle(ms[NEW]), ra: `${Math.round(Math.min(...ms[OLD]))}-${Math.round(Math.max(...ms[OLD]))}`, rb: `${Math.round(Math.min(...ms[NEW]))}-${Math.round(Math.max(...ms[NEW]))}` }); }
  const real = again.filter((t) => Math.max(t.a, t.b) > 20), up = real.filter((t) => t.b > t.a * 1.5).sort((p, q) => q.b / q.a - p.b / p.a), down = real.filter((t) => t.a > t.b * 1.5).sort((p, q) => q.a / q.b - p.a / p.b);
  say(`${ROUND}: over 20 ms and measured again ${real.length}: more than 1.5 times as long ${up.length}, 1.1 to 1.5 times ${real.filter((t) => t.b > t.a * 1.1 && t.b <= t.a * 1.5).length}, more than 1.5 times as fast ${down.length}`);
  const list = (title, l, max) => { const seen = new Set(); for (const t of l) { if (seen.has(t.x.shape) || seen.size >= max) continue; seen.add(t.x.shape); say(`${title} ${(t.b / t.a).toFixed(2)}: ${t.a.toFixed(0)} ms (${t.ra}) and ${t.b.toFixed(0)} ms (${t.rb}); asked at ${where(t.x)} | ${one(t.x.text).slice(0, 1600)}`); } };
  list('SLOWER', up, 40); list('A LITTLE SLOWER', real.filter((t) => t.b > t.a * 1.1 && t.b <= t.a * 1.5).sort((p, q) => q.b / q.a - p.b / p.a), 12); list('FASTER', down, 12);
} else {
  const n = { same: 0, both: 0, only: 0, other: 0 }; let off = 0, since = [], sums = { [OLD]: 0, [NEW]: 0 }; const long = [];
  const dump = async (v) => (await servers[v].send('GET', '/store', undefined, { accept: NQUADS })).body.toString().split('\n').map((l) => l.replace(/_:\w+/g, '_:b')).sort();
  const list = updates.filter((r) => !ordered(r.text)).sort((a, b) => Number(/INSERT\s+DATA/i.test(b.text)) - Number(/INSERT\s+DATA/i.test(a.text)) || a.text.length - b.text.length);
  // Inserting first, then everything else in between more inserting: two lists taken in turns.
  const ins = list.filter((r) => /^\s*INSERT\s+DATA/i.test(r.text)), rest = list.filter((r) => !/^\s*INSERT\s+DATA/i.test(r.text)), mixed = []; while (ins.length || rest.length) { if (ins.length) mixed.push(ins.shift()); if (rest.length) mixed.push(rest.shift()); }
  for (const [i, x] of mixed.entries()) {
    if (performance.now() - began > BUDGET) { say(`updates: ${mixed.length - i} left out for time`); break; }
    const got = {}; for (const v of i % 2 ? [OLD, NEW] : [NEW, OLD]) { const t = performance.now(); let r; try { r = await servers[v].send('POST', '/update', x.text, { 'content-type': 'application/sparql-update; charset=utf-8' }); } catch (error) { await sleep(100); if (!await alive(v)) throw error; r = { status: 599, body: Buffer.from('more than 4 GB of memory') }; } got[v] = { ok: r.status < 300, ms: performance.now() - t, text: `HTTP ${r.status} ${one(r.body.toString()).slice(0, 160)}` }; sums[v] += got[v].ms; }
    since.push(x); const a = got[OLD], b = got[NEW]; if (a.ok !== b.ok) { n.only++; say(`ONLY ONE ACCEPTS: ${OLD} ${a.text}, ${NEW} ${b.text}; asked at ${where(x)} | ${one(x.text).slice(0, 900)}`); } else if (!a.ok) n.both++;
    if (Math.max(a.ms, b.ms) > 20 && Math.max(a.ms / b.ms, b.ms / a.ms) > 1.5) long.push({ x, a: a.ms, b: b.ms });
    const d = await count(OLD) - await count(NEW); if (d !== off) { n.other++; say(`OTHER NUMBER OF ROWS after an update (${off} before, ${d} now); asked at ${where(x)} | ${one(x.text).slice(0, 900)}`); off = d; }
    if (i % 100 === 99 || i === mixed.length - 1) { const [p, q] = [await dump(OLD), await dump(NEW)]; if (hash(p.join('\n')) !== hash(q.join('\n'))) { const P = new Set(p), R = new Set(q), oa = p.filter((l) => !R.has(l)), ob = q.filter((l) => !P.has(l)); say(`OTHER ROWS after update ${i + 1}: only ${OLD} ${oa.length}: ${oa.slice(0, 3).join(' ').slice(0, 500)}; only ${NEW} ${ob.length}: ${ob.slice(0, 3).join(' ').slice(0, 500)}`); } since = []; }
  }
  say(`updates: ${mixed.length} sent, refused by both ${n.both}, accepted by only one ${n.only}, another number of rows after ${n.other}; time of all: ${(sums[OLD] / 1000).toFixed(1)} s and ${(sums[NEW] / 1000).toFixed(1)} s; over 20 ms and 1.5 times apart, one measurement each: ${long.filter((l) => l.b > l.a).length} slower, ${long.filter((l) => l.b < l.a).length} faster`);
  for (const l of long.filter((t) => t.b > t.a).sort((p, q) => q.b / q.a - p.b / p.a).slice(0, 15)) say(`slower once: ${l.a.toFixed(0)} and ${l.b.toFixed(0)} ms; asked at ${where(l.x)} | ${one(l.x.text).slice(0, 700)}`);
}
for (const v of [OLD, NEW]) { const m = servers[v].memory(); say(`${ROUND}: memory at the end ${v}: ${m.now} MB, at most ${m.most} MB`); await servers[v].stop(); }
say(`${ROUND}: done`); process.exit(0);
