// The event questions of the unit tests that one version of the server could not answer, asked of the embedded store and the server.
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
import { writeFileSync } from 'node:fs';
import { Embedded } from './embeds.mjs';
import { capture, open, cg } from './events.mjs';
const PICK = new Set(["0af335ee12bf9253", "11e1f03c6c50e0a5", "1b657c58dd44a99f", "2152623b15c63c89", "21d0faebd8f9d598", "26814f4dfb6c0078", "3c0e2425ac6ab3cf", "3d5f4774fa7530e7", "473a349ca52df608", "4ccfd3226b826c7e", "4fd694051749a67a", "542cc513db73c2a7", "58c04e2304f2898f", "629888d4cde3ff73", "664ce6f2632a1ffe", "6c9c450870c70734", "83e1d07afe229119", "94112b486b308c46", "9595666c15e3280d", "b1b1e2184eb5de35", "b81ce03c785ff829", "bbdf8223af8be2d5", "c58c31135e6b3041", "c6082e642eddd9f0", "c8ead7a9cd311914", "c97c2c927ce2808e", "cb2623281e675361", "cb7f09752592842d", "d778e39f67e9b092", "d7a9220ec5cbee73", "f8b26ae038c29309", "feafe53cd2d6e361"]), chosen = [...new Map(all.filter((x) => x.kind === 'query' && PICK.has(createHash('sha256').update(x.text).digest('hex').slice(0, 16))).map((x) => [x.text, x])).values()], f = (ms) => (ms < 10 ? ms.toFixed(2) : ms < 100 ? ms.toFixed(1) : String(Math.round(ms)));
const label = (x) => { const w = x.text, k = /VALUES \?event \{([^}]*)\}/.exec(w), type = /FILTER\(\?eventType = <([^>]*)>/.exec(w)?.[1]; return `${(x.at?.[0] ?? '').replace(/^.*\//, '') || 'no place noted'}, ${k ? `step 2 for ${k[1].match(/</g).length} events` : 'one step for all'}, type ${type ?? 'any'}${/dateTime\(STR\(\?eventTime\)\) [<>]/.test(w) ? ', dates' : ''}`; };
say(`${ROUND}: ${chosen.length} event questions chosen, ${rows.length} rows`);
const tell = (a) => (a.no ? `${a.no}, ${a.most ?? '-'} MB` : `${a.n} rows, ${f(a.ms)} ms, ${a.most} MB`);
const NAMES = ['0.5.14', '0.5.5'];
// 1. Over the rows of the earlier trial: many values in every property, no event that fits.
{ const file = `${TMP}/replay.nq`; writeFileSync(file, `${rows.join('\n')}\n`); const E = {}; for (const v of NAMES) { E[v] = await new Embedded(v, file).start(); say(`${ROUND}: embedded ${v} holds ${E[v].size} rows, ${E[v].loaded} MB`); }
  const S = {}; for (const v of [NEW, OLD]) { S[v] = await start(v, `${TMP}/s-${v}`, { args: ['--timeout-s', '15'] }); for (let i = 0; i < rows.length; i += 20_000) await S[v].load(rows.slice(i, i + 20_000).join('\n')); }
  const ask = async (v, q) => { const s = S[v]; let most = 0, why; const b = performance.now(), watch = setInterval(() => { try { most = Math.max(most, s.memory().now); } catch { return; } if (most > 4500 || performance.now() - b > 20_000) { why = most > 4500 ? 'over 4.5 GB' : 'no end within 20 s'; s.kill().catch(() => {}); } }, 20); let a; try { const body = await s.query(q); const ms = performance.now() - b; try { a = { ms, n: JSON.parse(body).results.bindings.length }; } catch { a = { no: 'time limit of 15 s' }; } } catch (error) { while (!s.ended && why) await sleep(20); a = { no: why ?? error.message.slice(0, 60) }; } clearInterval(watch); a.most = most; if (s.ended || why) { while (!s.ended) await sleep(20); S[v] = await start(v, `${TMP}/s-${v}`, { args: ['--timeout-s', '15'] }); } return a; };
  for (const [i, x] of chosen.entries()) { const got = {}; for (const v of i % 2 ? NAMES : [...NAMES].reverse()) got[v] = await E[v].send({ q: x.text, key: true }, 20_000); const s = {}; for (const v of [NEW, OLD]) s[v] = await ask(v, x.text); say(`replay ${ROUND} | ${label(x)} | embedded 0.5.14: ${tell(got['0.5.14'])} | embedded 0.5.5: ${tell(got['0.5.5'])} | server 0.5.14: ${tell(s[NEW])} | server 0.5.8: ${tell(s[OLD])}`); }
  for (const v of NAMES) await E[v].stop(); for (const v of [NEW, OLD]) await S[v].stop(); }
// 2. Over 2,000 captured events in the context graph that the question names: none of the type asked for, then one in five.
if (ROUND === 'texts') for (const x of chosen) { const type = /FILTER\(\?eventType = <([^>]*)>/.exec(x.text)?.[1], g = /\?dataGraph = <([^>]+)>/.exec(x.text)?.[1], wanted = [...(/VALUES \?event \{([^}]*)\}/.exec(x.text)?.[1] ?? '').matchAll(/<([^>]*)>/g)].map((m) => m[1]);
  for (const fits of [false, true]) { const n = 2000, c = open(n, true), mine = cg(n, true), EP = 'https://gs1.github.io/EPCIS/', lines = []; for (let i = 0; i < n; i++) for (let l of capture(c, i, true)) { l = l.replaceAll(`did:dkg:context-graph:${mine}`, g); if (type) { if (fits && i % 5 === 0) l = l.replace(`<${EP}ObjectEvent>`, `<${type}>`); if (!fits && type.startsWith(EP)) l = l.replace(`<${type}>`, `<${EP}AssociationEvent>`); } if (wanted[i / 5]) l = l.replaceAll(`<urn:uuid:${c.length}-${i}>`, `<${wanted[i / 5]}>`); lines.push(l); }
    const file = `${TMP}/real.nq`; writeFileSync(file, `${lines.join('\n')}\n`); const got = {}; for (const v of NAMES) { const e = await new Embedded(v, file).start(), a = await e.send({ q: x.text, key: true }, 20_000); const ms = [a.ms]; if (!a.no && a.ms < 5000) for (let i = 0; i < 9; i++) ms.push((await e.send({ q: x.text }, 20_000)).ms); got[v] = { ...a, ms: a.no ? a.ms : middle(ms) }; await e.stop(); }
    say(`realistic, ${fits ? 'one in five fits' : 'no event of the type'} | ${label(x)} | embedded 0.5.14: ${tell(got['0.5.14'])} | embedded 0.5.5: ${tell(got['0.5.5'])}${!got['0.5.14'].no && !got['0.5.5'].no && got['0.5.14'].key !== got['0.5.5'].key ? ' | OTHER ROWS' : ''}`); } }
say(`${ROUND}: done`); process.exit(0);
