// full-list-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect fixed|old] [--core 3] [--lanes 8] [--fill-minutes 45] [--members-minutes 90] [--ttl-seconds 60]
// Local devnet only (#3134): an author with more shares in one public graph than the author's signed list has rows (1,024).
// Needs a fresh six-node devnet. Nodes 1 to 4 are Cores, 5 and 6 Edges. The author is node 5, the members are node 6 and a Core (--core, default 3, Blazegraph).
//   setup  Node 5 makes and registers the graph, both members subscribe. One share, and then a newer version of it, reach the members: so both ways work here
//          while the list has room. Then 1,024 small shares, --lanes at a time, until both members hold them all. PACE lines say how fast it goes.
//          The author's node signs one list version for each share, and each costs more as the list grows: at 560 rows it took 2.7 s. So the members get
//          --members-minutes for it. While a wait lasts, a COUNT line each minute says what each member holds and the last version node 5 has sent.
//   1      12 more shares, one after the other, so that their order is certain. The members hold the 1,024 for another minute and none of the 12. The author's
//          node counts a full list in its status. fixed: its log line "catalog_full" has the graph, more rows than the limit, and what helps.
//          The line comes at most once an hour, so it has the number of rows of its moment: with one waiting share that is 1,025, not 1,036.
//   2      A newer version of a listed share.   fixed: reaches both members within 15 minutes.   old: not within 10.
//   3      One listed share is published.   fixed: the oldest of the 12 reaches both members within 15 minutes, no other, and nothing listed is lost.   old: none within 10.
//   4      Node 5 gets a time limit of --ttl-seconds for shared memory; when its clean-up has removed all shares, it shares one more.
//          fixed: the expired ones leave the inventory in parts of at most 100 (one log line each), the new share reaches both members, and they drop the
//          expired ones.   old: the new share does not reach them within 10 minutes.
//          The list adds the new share first and then drops one row in each version, so the drop may take as long as filling it: --members-minutes again.
// --expect old is the control on the code before the change: PASS when 2, 3 and 4 do not work there, so that a PASS with fixed means something.
// The time limit: PUT /api/settings/shared-memory-ttl takes parts of a day. Switched from 0 to a value, the clean-up runs at once; one run removes at most 1,000
// shares, so the script switches again until all are gone. The next run by itself comes 15 minutes later and would take the new share too. So node 5 gets its old
// time limit back once the expired shares have left the inventory; with old, 4 ends before that run.
// If the members don't hold the 1,024 in time, or another step before the questions fails, the result says NOT TESTED, with what was seen last.
// It stops itself after 300 minutes and puts the time limit of node 5 back in every way out. A smaller number of shares tests nothing: the limit is a constant.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const refuse = (why) => { console.log(`RESULT FAIL  NOT TESTED: ${why}`); process.exit(1); };
const MIN = 60_000, DAY = 86_400_000, T0 = Date.now(), run = T0.toString(36), LIMIT = 300 * MIN;
const expectMode = arg('expect') ?? 'fixed', fixed = expectMode === 'fixed', CORE = Number(arg('core') ?? 3), LANES = Number(arg('lanes') ?? 8);
const FILL = Number(arg('fill-minutes') ?? 45) * MIN, TTL = Number(arg('ttl-seconds') ?? 60) * 1_000, SLOW = Number(arg('members-minutes') ?? 90) * MIN;
if (!arg('devnet') || !arg('tree') || !['fixed', 'old'].includes(expectMode) || ![1, 2, 3, 4].includes(CORE) || !(Number.isInteger(LANES) && LANES >= 1 && LANES <= 32) || !(FILL >= MIN && FILL <= 80 * MIN) || !(SLOW >= MIN && SLOW <= 120 * MIN) || !(TTL >= 20_000 && TTL <= 300_000)) {
  refuse('usage: node full-list-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect fixed|old] [--core 1..4] [--lanes 1..32] [--fill-minutes 1..80] [--members-minutes 1..120] [--ttl-seconds 20..300]');
}
const ALL = [1, 2, 3, 4, 5, 6], AUTHOR = 5, MEMBERS = [6, CORE], WAITING = 12, PART = 100;
const ARRIVES = 15 * MIN, STAYS_AWAY = 10 * MIN, CLEANUP_EVERY = 15 * MIN; // SWM_CLEANUP_INTERVAL_MS
const dir = resolve(arg('devnet')), tree = resolve(arg('tree')), home = (n) => join(dir, `node${n}`);

// ── Output, waiting and the end ─────────────────────────────────────────────
process.stdout.on('error', () => {});
const secrets = new Set(), wrong = [], numbers = []; let checks = 0, ending = false, tested = false, now = { what: 'the start', last: 'nothing' };
const hide = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<token>'); return t; };
const cut = (t, n = 260) => { const s = String(t ?? '').replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n)}…` : s; };
const say = (text) => console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${hide(text)}`);
const secs = (ms) => (ms < 10_000 ? `${(ms / 1000).toFixed(1)} s` : ms < 600_000 ? `${(ms / 1000).toFixed(0)} s` : `${(ms / MIN).toFixed(1)} min`);
function check(ok, what, expected, got) { checks++; say(`${ok ? 'ok    ' : 'WRONG '} ${what}: expected ${expected}; got ${got}`); if (!ok) wrong.push(what); return ok; }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
/** Asks until the answer is truthy or the time is over. `look` hands what it sees to its argument, so that a wait that gives up can say it. */
async function wait(what, ms, look, every = 3_000) {
  const from = Date.now(); now = { what, last: 'nothing' }; const mine = now;
  for (;;) {
    const ok = await look((seen) => { mine.last = seen; });
    if (ok || Date.now() - from > ms) return { ok: Boolean(ok), ms: Date.now() - from, last: cut(mine.last, 500), value: ok };
    await sleep(every);
  }
}
/** The same for what the questions rest on: no answer in time ends the script. */
async function needs(what, ms, look, every) { const r = await wait(what, ms, look, every); if (!r.ok) throw new Error(`${what}: not within ${secs(ms)}; seen last: ${r.last}`); return r; }

let limitBefore, limitChanged = false;
async function finish(why) {
  if (ending) return; ending = true; const hard = setTimeout(() => { console.log('RESULT FAIL  putting the time limit of node5 back took more than 90 s'); process.exit(1); }, 90_000);
  const bad = why ? [`${tested ? '' : 'NOT TESTED, setup: '}${why}`] : [];
  if (limitChanged) { const r = await wait('the time limit of before', 45_000, async (saw) => { const x = await call(AUTHOR, 'PUT', '/api/settings/shared-memory-ttl', { ttlDays: limitBefore / DAY }, 20_000); saw(`HTTP ${x.status} ${cut(x.raw)}`); return x.status === 200 && x.json.ttlMs === limitBefore; }); if (!r.ok) bad.push(`the time limit of node${AUTHOR} is not put back: ${r.last}`); }
  clearTimeout(hard);
  for (const line of numbers) say(`NUMBERS ${line}`);
  if (wrong.length) bad.push(`${wrong.length} of ${checks} checks wrong: ${wrong.join('; ')}`);
  say(`RESULT ${bad.length ? `FAIL  ${cut(bad.join(' | '), 900)}` : `PASS  ${checks} checks as expected`} (expect ${expectMode}, author node${AUTHOR}, members node${MEMBERS.join(' and node')})`); process.exit(bad.length ? 1 : 0);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => void finish(`stopped by ${s} while waiting for "${now.what}"; seen last: ${cut(now.last)}`));
for (const s of ['uncaughtException', 'unhandledRejection']) process.on(s, (e) => void finish(`stopped: ${cut(e?.message ?? e, 600)}`));
setTimeout(() => void finish(`not done after ${LIMIT / MIN} minutes; it waited for "${now.what}"; seen last: ${cut(now.last)}`), LIMIT).unref();

// ── The network, read from its own files: 127.0.0.1 only ────────────────────
const nodes = {};
function learn() {
  for (const n of ALL) {
    if (!existsSync(join(home(n), 'config.json'))) throw new Error(`no node${n} in ${dir}`);
    const config = JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8')), token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
    secrets.add(token);
    for (const u of JSON.stringify([config.chain, config.store]).match(/\b(?:https?|wss?):\/\/[^"\s]+/g) ?? []) if (new URL(u).hostname !== '127.0.0.1') throw new Error(`local devnet only: node${n} names ${new URL(u).hostname}`);
    if (!config.chain?.rpcUrl || !Number.isInteger(config.apiPort)) throw new Error(`node${n} names no chain or no API port in its config.json`);
    nodes[n] = { token, port: config.apiPort, title: `node${n} (${config.nodeRole}, ${config.store?.backend ?? 'default store'})` };
  }
}
async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* raw says it */ }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.cause?.code ?? e.message) }; }
}
const good = (r) => r.status >= 200 && r.status < 300 && r.status !== 207, said = (r) => `HTTP ${r?.status} ${cut(r?.raw)}`;
/** What a node wrote since a moment. The agent's lines start with local time; the daemon's own, in brackets, may repeat them and are left out. */
function logSince(n, since, has) {
  const lines = [];
  for (const file of ['daemon.log.1', 'daemon.log']) {
    let text; try { text = readFileSync(join(home(n), file), 'utf8'); } catch { continue; }
    for (const l of text.split('\n')) if (l[0] !== '[' && l.includes(has)) { const at = new Date(l.slice(0, 19).replace(' ', 'T')).getTime(); if (at >= since - 1_000) lines.push({ at, text: l }); }
  }
  return lines;
}

// ── Shares ──────────────────────────────────────────────────────────────────
const VALUE = 'urn:full-list:value', enc = encodeURIComponent; let cg;
const statement = (name, version) => ({ subject: `urn:full-list:${run}:${name}`, predicate: VALUE, object: `"${name} v${version}"` });
/** Creates and shares one small asset. Asks again while the node says "later"; returns how long it took. */
async function share(name, ms = 3 * MIN) {
  const from = Date.now(); let r, made = false;
  while (!ending) {
    r = made ? await call(AUTHOR, 'POST', `/api/knowledge-assets/${enc(name)}/swm/share`, { contextGraphId: cg }, 120_000)
      : await call(AUTHOR, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name, quads: [statement(name, 1)], alsoShareSwm: true }, 120_000);
    if (good(r)) return Date.now() - from;
    made ||= [207, 409].includes(r.status); // 409: the asset is there from the try before, only its share is missing
    if (Date.now() - from > ms) throw new Error(`node${AUTHOR} could not share ${name} within ${secs(ms)}; seen last: ${said(r)}`);
    await sleep(1_000);
  }
  return 0;
}
/** The edit loop of the documentation: the shared state back into a draft, one more statement, shared again. Returns when the node had taken it. */
async function newVersion(name) {
  for (const [verb, body] of [['wm/pull-from', { layer: 'swm', onConflict: 'replace' }], ['wm/write', { quads: [statement(name, 2)] }], ['swm/share', {}]]) {
    await needs(`${verb} of ${name}`, 2 * MIN, async (saw) => { const r = await call(AUTHOR, 'POST', `/api/knowledge-assets/${enc(name)}/${verb}`, { contextGraphId: cg, ...body }, 120_000); saw(said(r)); return good(r); });
  }
  return Date.now();
}
/** What a node shows in one view: name → versions. Undefined when it gives no answer; `trouble` then says why. */
const trouble = {};
async function held(n, view = 'shared-working-memory') {
  const r = await call(n, 'POST', '/api/query', { contextGraphId: cg, view, sparql: `SELECT DISTINCT ?o WHERE { ?s <${VALUE}> ?o }` }, 90_000);
  if (r.status !== 200 || !Array.isArray(r.json.result?.bindings)) { trouble[n] = said(r); return undefined; }
  const has = new Map();
  for (const b of r.json.result.bindings) { const m = /^"?(\S+) v(\d+)/.exec(String(b.o?.value ?? b.o)); if (m) has.set(m[1], [...(has.get(m[1]) ?? []), Number(m[2])]); }
  return has;
}
const few = (list) => (list.length ? `${list.slice(0, 5).join(', ')}${list.length > 5 ? ` and ${list.length - 5} more` : ''}` : 'none');
const without = (has, names) => names.filter((x) => !has.has(x)), among = (has, names) => names.filter((x) => has.has(x));
/** The last list version the author's node has handed to the members. */
function sentVersion() {
  let last = '-';
  for (const file of ['daemon.log.1', 'daemon.log']) {
    let text; try { text = readFileSync(join(home(AUTHOR), file), 'utf8'); } catch { continue; }
    for (const l of text.split('\n')) if (l.includes('rfc64_catalog_head_delivery') && l.includes(` cg=${cg} `)) last = /version=(\d+)/.exec(l)?.[1] ?? last;
  }
  return last;
}
/** Waits until `test` holds at every member. It gets what the member holds and returns '' when all is right, else what is not. */
async function atMembers(what, ms, test, from = Date.now(), every = 3_000) {
  const took = {}, seen = {}, count = {}; let told = Date.now();
  const r = await wait(what, ms, async (saw) => {
    await Promise.all(MEMBERS.map(async (n) => { if (took[n] !== undefined) return; const has = await held(n); count[n] = has?.size ?? '?'; seen[n] = has ? test(has) : `no answer: ${trouble[n]}`; if (seen[n] === '') took[n] = Date.now() - from; }));
    if (Date.now() - told >= MIN) { told = Date.now(); say(`COUNT  ${what}: ${MEMBERS.map((n) => `node${n} holds ${count[n]}${took[n] === undefined ? '' : ', done'}`).join(', ')}; node${AUTHOR} has sent version ${sentVersion()}`); }
    saw(MEMBERS.map((n) => `node${n}: ${seen[n] || 'as expected'}`).join('; ')); return MEMBERS.every((n) => took[n] !== undefined);
  }, every);
  return { ...r, took, any: Object.keys(took).length > 0, times: MEMBERS.map((n) => `node${n} ${took[n] === undefined ? 'not' : `after ${secs(took[n])}`}`).join(', ') };
}
const heads = (since) => MEMBERS.map((n) => `node${n} ${logSince(n, since, 'RFC-64 catalog head applied').filter((l) => l.text.includes(cg)).length}`).join(', ');
/** One question: with fixed it has to arrive at every member, with old at none. */
async function question(what, test, from, oldMs = STAYS_AWAY, fixedMs = ARRIVES) {
  const since = Date.now(), r = await atMembers(what, fixed ? fixedMs : oldMs, test, from), lists = `new lists since then: ${heads(since)}`;
  if (fixed) { check(r.ok, what, `at both members within ${secs(fixedMs)}`, `${r.times}${r.ok ? '' : `; seen last: ${r.last}`} (${lists})`); numbers.push(`${what}: ${r.times}`); }
  else check(!r.any, what, `(old) at no member within ${secs(oldMs)}`, `${r.times}; seen last: ${r.last} (${lists})`);
  return r;
}

// ── Setup ───────────────────────────────────────────────────────────────────
let CAP; const name = (i) => `a${String(i).padStart(4, '0')}`, listed = [], waiting = Array.from({ length: WAITING }, (_, i) => `w${String(i + 1).padStart(2, '0')}`);
async function setUp() {
  learn();
  const constant = /MAX_AUTHOR_CATALOG_BUCKET_ROWS_V1\s*=\s*([\d_]+)/.exec(readFileSync(join(tree, 'packages/core/dist/author-catalog-objects.js'), 'utf8')); CAP = Number(constant?.[1]?.replaceAll('_', ''));
  if (!(CAP >= 100 && CAP <= 5_000)) throw new Error(`the limit is not in packages/core/dist/author-catalog-objects.js (${constant?.[0] ?? 'no such constant'})`);
  for (const n of ALL) {
    const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (r.status !== 200) throw new Error(`node${n} does not answer: ${said(r)}`);
    if (!String(r.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
    if (n === AUTHOR) say(`version ${r.json.version}, commit ${r.json.commit ?? '-'}; expect ${expectMode}; the list has ${CAP} rows; author ${nodes[n].title}, members ${MEMBERS.map((m) => nodes[m].title).join(' and ')}`);
  }
  const ttl = await call(AUTHOR, 'GET', '/api/settings/shared-memory-ttl'); if (!Number.isInteger(ttl.json.ttlMs)) throw new Error(`node${AUTHOR} does not say its time limit: ${said(ttl)}`); limitBefore = ttl.json.ttlMs;
  const id = `full-list-${run}`, made = await needs('create the graph', 4 * MIN, async (saw) => { const r = await call(AUTHOR, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true }, 180_000); saw(said(r)); if (!good(r) && !r.json.retryable) throw new Error(`create the graph: ${said(r)}`); return good(r) && r; });
  cg = made.value.json.created ?? made.value.json.contextGraphId; if (!cg || made.value.json.registered === false) throw new Error(`create the graph: ${said(made.value)}`);
  await Promise.all(MEMBERS.map((n) => needs(`node${n} subscribes`, 3 * MIN, async (saw) => { const r = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg, includeSharedMemory: true }, 120_000); saw(said(r)); return good(r) || r.status === 409; })));
  say(`graph ${cg}: public, registered, open publishing; node${MEMBERS.join(' and node')} subscribed`);

  // While the list has room: a share and a newer version of it. Without this, "it does not arrive" would say nothing later.
  await share(name(1), 5 * MIN); listed.push(name(1)); let from = Date.now();
  let r = await atMembers('the first share', ARRIVES, (has) => (has.has(name(1)) ? '' : 'not there'), from, 1_000); if (!r.ok) throw new Error(`the first share does not reach the members: ${r.times}; seen last: ${r.last}`);
  const first = r.times; from = await newVersion(name(1));
  r = await atMembers('a newer version while the list has room', ARRIVES, (has) => (has.get(name(1))?.includes(2) ? '' : `versions ${has.get(name(1))?.join('+') ?? 'none'}`), from, 1_000); if (!r.ok) throw new Error(`a newer version of a share does not reach the members while the list has room: ${r.times}; seen last: ${r.last}`);
  say(`with room in the list: a share arrives at ${first}; a newer version of it at ${r.times}`); numbers.push(`newer version with room in the list: ${r.times}`);
}
async function fill() {
  const from = Date.now(), times = []; let next = 2, mark = { count: 1, at: from }, failed; now = { what: `the first ${CAP} shares`, last: '1 made' };
  const pace = (label) => { const part = listed.length - mark.count, took = Date.now() - mark.at, sorted = [...times.splice(0)].sort((a, b) => a - b); say(`PACE  ${listed.length} of ${CAP} shares after ${secs(Date.now() - from)}${label}: the last ${part} took ${secs(took)}, one answer ${secs(sorted[sorted.length >> 1] ?? 0)} in the middle, ${secs(sorted.at(-1) ?? 0)} at most`); mark = { count: listed.length, at: Date.now() }; return took / Math.max(1, part); };
  await Promise.all(Array.from({ length: LANES }, async () => {
    while (next <= CAP && !failed && !ending && Date.now() - from < FILL) {
      const mine = name(next++);
      try { times.push(await share(mine)); } catch (e) { failed ??= e; return; }
      listed.push(mine); now.last = `${listed.length} made`; if (listed.length % 128 === 0) pace('');
    }
  }));
  if (failed) throw failed;
  if (listed.length < CAP) {
    const spent = Date.now() - from, each = pace(', stopped');
    throw new Error(`node${AUTHOR} made ${listed.length} of ${CAP} shares in ${secs(spent)}, ${LANES} at a time; at the last pace the other ${CAP - listed.length} need ${secs(each * (CAP - listed.length))} more (--fill-minutes, --lanes)`);
  }
  if (listed.length % 128) pace('');
  const done = Date.now(); say(`${CAP} shares made in ${secs(done - from)}, ${LANES} at a time`);
  const r = await atMembers(`the members hold all ${CAP}`, SLOW, (has) => (without(has, listed).length ? `${among(has, listed).length} of ${CAP}, without ${few(without(has, listed))}` : ''), done, 5_000);
  if (!r.ok) throw new Error(`the members do not hold the ${CAP} shares that fit: ${r.last}`);
  say(`both members hold all ${CAP}: ${r.times} (after the last share); new lists applied in all: ${heads(T0)}`);
  numbers.push(`${CAP} shares made in ${secs(done - from)}`, `all at the members ${r.times} later`);
}

// ── The questions ───────────────────────────────────────────────────────────
async function capacity() { const r = await call(AUTHOR, 'GET', '/api/status', undefined, 20_000), c = r.json.rfc64Catalog?.authorCatalogCapacity; return c ? { full: c.scopesAtCap >= 1, text: `scopesAtCap ${c.scopesAtCap}` } : { full: false, text: `no authorCatalogCapacity in the status (${r.status === 200 ? 'HTTP 200' : said(r)})` }; }
/** The lines about this graph's list. The log puts the level after the JSON. */
const fullLines = () => logSince(AUTHOR, T0, '"catalog_full"').flatMap((l) => { try { const x = JSON.parse(l.text.slice(l.text.indexOf('{'), l.text.lastIndexOf('}') + 1)); return x.contextGraphId === cg ? [x] : []; } catch { return []; } });
async function tooMany() {
  const from = Date.now(), times = []; for (const w of waiting) times.push(await share(w));
  say(`${WAITING} more shares, one after the other, in ${secs(Date.now() - from)}; the slowest ${secs(Math.max(...times))}`);
  let state = await capacity(); const counted = await wait('the author counts a full list', 3 * MIN, async (saw) => { state = await capacity(); saw(state.text); return state.full; });
  check(counted.ok, `1: the status of node${AUTHOR}`, 'at least one full list', state.text);
  const named = await wait('the log names the full list', fixed ? 3 * MIN : 20_000, async (saw) => { const l = fullLines(); saw(l.length ? JSON.stringify(l) : 'no such line'); return l.find((x) => x.rows > CAP) ?? (!fixed && l[0]); }), line = named.value;
  if (fixed) check(named.ok && line.rowCap === CAP && Boolean(line.help), '1: the log line catalog_full', `this graph, more than ${CAP} rows, the limit, what helps`, line ? `rows ${line.rows}, limit ${line.rowCap}: ${line.rows - line.rowCap} waiting at that moment; help "${cut(line.help, 90)}"` : named.last);
  else say(`seen   (old) the log line catalog_full: ${named.last}`);
  // The members must neither lose a listed share nor get a waiting one. Watched for a minute, not looked at once.
  const seen = {}, until = Date.now() + MIN; now = { what: 'a minute with a full list', last: 'nothing' };
  do {
    await Promise.all(MEMBERS.map(async (n) => { const has = await held(n); const bad = has ? [...(without(has, listed).length ? [`without ${few(without(has, listed))}`] : []), ...(among(has, waiting).length ? [`with the waiting ${few(among(has, waiting))}`] : [])].join(', ') : `no answer: ${trouble[n]}`; seen[n] = { count: has?.size ?? seen[n]?.count ?? 0, bad: seen[n]?.bad || (has ? bad : ''), last: has || seen[n]?.count ? '' : bad }; }));
    now.last = MEMBERS.map((n) => `node${n} ${seen[n].count} ${seen[n].last}`).join('; '); await sleep(5_000);
  } while (Date.now() < until);
  check(MEMBERS.every((n) => seen[n].count === CAP && !seen[n].bad && !seen[n].last), '1: what the members hold', `the same ${CAP} for a minute, none of the ${WAITING}`, MEMBERS.map((n) => `node${n} ${seen[n].count}${seen[n].bad || seen[n].last ? ` (${seen[n].bad || seen[n].last})` : ''}`).join(', '));
}
async function update() {
  const it = name(2), from = await newVersion(it); say(`${it}, a listed share, has a newer version`);
  await question(`2: the newer version of a listed share`, (has) => (has.get(it)?.includes(2) ? '' : `versions ${has.get(it)?.join('+') ?? 'none'}`), from);
}
async function publishOne() {
  const it = name(3), [oldest, ...later] = waiting, rest = listed.filter((x) => x !== it), start = Date.now(); let r;
  const done = await wait(`the publish of ${it}`, 5 * MIN, async (saw) => { r = await call(AUTHOR, 'POST', `/api/knowledge-assets/${it}/vm/publish`, { contextGraphId: cg }, 180_000); saw(said(r)); return r.status === 200 && r.json.status === 'confirmed'; }, 5_000);
  if (!done.ok) throw new Error(`the publish of ${it} was not confirmed within 5 minutes; seen last: ${done.last}`);
  const from = Date.now(); say(`${it}, a listed share, is published after ${secs(from - start)}`);
  await question('3: the oldest waiting share', (has) => (has.has(oldest) ? '' : `${oldest} not there`), from);
  // With the lists after it nothing listed may be lost, and no later share may have come instead.
  const after = await atMembers('the other shares after that', fixed ? 5 * MIN : 20_000, (has) => [without(has, rest).length ? `without ${few(without(has, rest))}` : '', among(has, later).length ? `with the later ${few(among(has, later))}` : ''].filter(Boolean).join(', '));
  check(after.ok, '3: the other shares', `the ${rest.length} other listed ones still there, none of the ${later.length} later ones`, after.ok ? 'so at both members' : after.last);
  const vm = await wait('the published share at the members', MIN, async (saw) => { const has = await Promise.all(MEMBERS.map((n) => held(n, 'verifiable-memory'))); saw(MEMBERS.map((n, i) => `node${n} ${has[i] ? (has[i].has(it) ? 'has it' : 'not there') : trouble[n]}`).join(', ')); return has.every((h) => h?.has(it)); });
  say(`seen   ${it} as a published asset: ${vm.last}`); return it;
}
async function expire(published) { // undefined when nothing was published: then all of them have to expire
  const old = [...listed, ...waiting].filter((x) => x !== published), youngest = Date.now(); let toggled = 0, removed = 0, idle = 0, runs = 0;
  // Shares are timed by the author's node. Everything shared so far has to be older than the limit when the clean-up runs.
  await sleep(TTL + 5_000); const from = Date.now(), evicted = () => logSince(AUTHOR, from, 'SWM cleanup for').filter((l) => l.text.includes(cg)).map((l) => Number(/evicted (\d+)/.exec(l.text)?.[1] ?? 0)).reduce((a, b) => a + b, 0);
  const setLimit = async (ms) => { limitChanged = true; const r = await call(AUTHOR, 'PUT', '/api/settings/shared-memory-ttl', { ttlDays: ms / DAY }, 30_000); if (r.status !== 200 || r.json.ttlMs !== ms) say(`note: node${AUTHOR} did not take the time limit: ${said(r)}`); };
  const cleanUpFrom = Date.now(); // the rows leave the inventory while the clean-up still runs
  const gone = await wait(`the clean-up of node${AUTHOR}`, 10 * MIN, async (saw) => {
    const count = evicted(), has = await held(AUTHOR), left = has ? among(has, old).length : -1; saw(`${count} removed after ${runs} run(s), ${left < 0 ? `no answer: ${trouble[AUTHOR]}` : `${left} of ${old.length} still shown`}`);
    if (left === 0 && (count >= old.length || idle >= 2)) return true;
    // One run takes at most 1,000 shares and says so at its end. Switching while one runs starts none.
    if (!toggled || count > removed || Date.now() - toggled > 30_000) { idle = toggled && count === removed ? idle + 1 : 0; removed = count; await setLimit(0); await setLimit(TTL); toggled = Date.now(); runs++; }
    return false;
  }, 3_000);
  if (!gone.ok) throw new Error(`node${AUTHOR} did not remove the expired shares within 10 minutes; seen last: ${gone.last}`);
  say(`node${AUTHOR} removed all ${old.length} shares older than ${secs(TTL)} in ${secs(gone.ms)} (${gone.last})`); numbers.push(`clean-up of ${old.length} shares ${secs(gone.ms)}`);

  const fresh = 'z-after', since = Date.now(), took = await share(fresh), made = Date.now(); say(`${fresh} shared in ${secs(took)}, ${secs(made - youngest)} after the ones before`);
  const left = Math.min(STAYS_AWAY, toggled + CLEANUP_EVERY - 30_000 - Date.now()); // then the next clean-up would take this share as well
  const removedParts = () => logSince(AUTHOR, cleanUpFrom, 'RFC-64 SWM inventory of').filter((l) => l.text.includes(cg)).map((l) => ({ at: l.at, rows: Number(/removed (\d+) row/.exec(l.text)?.[1] ?? 0) })).filter((x) => x.rows);
  const total = (list) => list.reduce((a, x) => a + x.rows, 0);
  if (fixed) {
    // With its old limit back the node keeps the new share, however long the list takes.
    const out = await wait('the expired shares leave the inventory', toggled + CLEANUP_EVERY - 60_000 - Date.now(), async (saw) => { const n = total(removedParts()); saw(`${n} of ${old.length} rows`); return n >= old.length; });
    if (!out.ok) say(`note: ${out.last} have left the inventory before the next clean-up`);
    await setLimit(limitBefore);
  }
  await question('4: a share made after the others have expired', (has) => (has.has(fresh) ? '' : `not there, ${has.size} old ones`), made, left);
  const parts = removedParts(), sum = total(parts);
  const story = parts.length ? `${sum} of ${old.length} rows in ${parts.length} part(s): ${parts.map((x) => x.rows).join(' ')}; the last ${secs(Math.max(0, parts.at(-1).at - cleanUpFrom))} after the clean-up began` : 'no line about removed rows';
  if (!fixed) { say(`seen   (old) ${story}`); return; }
  check(sum >= old.length, '4: the expired shares leave the inventory', `all ${old.length} rows`, story); numbers.push(`expired rows: ${story}`);
  const dropped = await atMembers('the members drop the expired shares', SLOW, (has) => (among(has, old).length ? `${among(has, old).length} of ${old.length} still there` : ''), made, 5_000);
  check(dropped.ok, '4: the expired shares at the members', 'dropped with the new list', dropped.ok ? dropped.times : dropped.last); numbers.push(`dropped at the members: ${dropped.times}`);
}

async function main() {
  await setUp(); await fill(); tested = true;
  // A step that cannot be made says nothing about its question. The others are still asked.
  const step = async (label, make) => { try { return await make(); } catch (e) { if (!ending) check(false, `${label}: NOT TESTED`, 'the step itself works', cut(e?.message ?? e, 500)); return undefined; } };
  await step('1', tooMany); await step('2', update); const published = await step('3', publishOne); await step('4', () => expire(published));
}
main().then(() => finish(), (e) => finish(cut(e?.message ?? e, 700)));
