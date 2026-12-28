// quiet-members-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect fixed|old] [--settle 90] [--minutes 6] [--few 5] [--many 10]
// quiet-members-live.mjs --logs <folder with daemon.log> [--logs …]      no network: prints what this script counts in the logs of an earlier run
// Local devnet only: how often do the members of a private graph that isn't registered ask the chain whether it is, while nobody does anything?
// Needs a fresh six-node devnet. Nodes 1 to 4 are Cores, 5 and 6 Edges. The curator is node 5, the members are node 3 (a Core) and node 6 (an Edge).
//   1  Node 5 makes a private graph without registering it. Nodes 3 and 6 ask to join, node 5 approves them, and they subscribe. Each of the three shares one
//      asset; all three must hold all of them.
//   2  --settle seconds, then --minutes quiet minutes in which this script asks no node anything.
//   3  Node 5 registers the graph. Right afterwards node 5 and node 3 share one asset each. They must reach the other two within 3 minutes.
//   4  90 s of settling, then two quiet minutes: the lookups must have ended.
// Counted from each node's own log. A node writes once a minute what it asked since the time before ("rpc_request_governor" is there every time):
//   not registered   "rpc_usage_by_consumer … consumer=authorityProjection.absentNameHead": the head block that a lookup reads before it says "this name is not
//                    registered" once more. One for each lookup that asks the chain; a lookup that is answered from the node's own index has none.
//   all requests     the sum of its lines "rpc_usage method=…", of every kind and for every reason.
// Only whole minutes inside the quiet time count. The nodes 1, 2 and 4 are not in the graph: they show what a node asks anyway.
//   --expect fixed   PASS when each member makes at most --few lookups a minute (5)
//   --expect old     PASS when a member makes at least --many a minute (10), so that the first answer means something. Shares and registration must work here too.
// The limits are a choice, not a measurement: a node outside of any such graph makes 0 to 1 a minute, two nodes elsewhere made about 25.
// About 16 minutes; the script stops itself after 35.
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const usage = (why) => { console.log(`RESULT FAIL  ${why}`); process.exit(1); };
const MIN = 60_000, T0 = Date.now(), run = T0.toString(36);

// ── What a log says about the chain requests, minute by minute ──────────────
// 2026-12-25 16:13:36 system <id> [chain-rpc] rpc_usage_by_consumer method=eth_getBlockByNumber consumer=authorityProjection.absentNameHead count=9 window_s=60 chain=evm:31337
const LINE = /^(\d{4}-\d\d-\d\d) (\d\d:\d\d:\d\d) .*\[chain-rpc\] (rpc_usage|rpc_usage_by_consumer|rpc_request_governor) (.*)$/;
const ABSENT = 'authorityProjection.absentNameHead';
/** One entry for each time the node wrote its counts: when, over how long, all requests, the lookups, and who asked. */
function minutesOf(files) {
  const found = []; let open;
  for (const file of files) {
    let text; try { text = readFileSync(file, 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      const m = LINE.exec(line); if (!m) continue;
      const at = new Date(`${m[1]}T${m[2]}`).getTime(), field = (name) => new RegExp(`(?:^| )${name}=(\\S+)`).exec(m[4])?.[1];
      // The lines of one report have the same second or the next one.
      if (!open || at - open.at > 5_000 || at < open.at) found.push(open = { at, seconds: Number(field('window_s') ?? 60), complete: false, all: 0, absent: 0, by: {} });
      if (m[3] === 'rpc_request_governor') { open.complete = true; continue; }
      const count = Number(field('count')); if (!(count > 0)) continue;
      if (m[3] === 'rpc_usage') { open.all += count; continue; }
      const who = field('consumer') ?? '?'; open.by[who] = (open.by[who] ?? 0) + count; if (who === ABSENT) open.absent += count;
    }
  }
  return found.filter((w) => w.complete);
}
const mean = (l) => (l.length ? l.reduce((a, b) => a + b, 0) / l.length : 0), short = (x) => x.toFixed(1).replace(/\.0$/, '');
/** The numbers of some minutes in words. */
const words = (list) => `not registered ${short(mean(list.map((w) => w.absent)))} a minute (${list.map((w) => w.absent).join(' ') || 'no minutes'}), all requests ${short(mean(list.map((w) => w.all)))} a minute (${list.map((w) => w.all).join(' ') || 'no minutes'})`;
/** Who asks most, by the names in the log. */
function askers(list, n = 4) {
  const sum = {}; for (const w of list) for (const [who, count] of Object.entries(w.by)) sum[who] = (sum[who] ?? 0) + count;
  return Object.entries(sum).sort((a, b) => b[1] - a[1]).slice(0, n).map(([who, count]) => `${who} ${short(count / list.length)}`).join(', ') || 'nobody';
}

if (arg('logs')) {
  const folders = process.argv.flatMap((a, i) => (process.argv[i - 1] === '--logs' ? [a] : []));
  for (const folder of folders) { const list = minutesOf(['daemon.log.1', 'daemon.log'].map((f) => join(folder, f))); console.log(`${folder}: ${list.length} minutes; ${words(list)}; most: ${askers(list)}`); }
  process.exit(0);
}

const expectMode = arg('expect') ?? 'fixed', MINUTES = Number(arg('minutes') ?? 6), FEW = Number(arg('few') ?? 5), MANY = Number(arg('many') ?? 10);
// The tries after a join go on for four minutes; after that a member asks once with every pass, which comes every five minutes.
const FIRST_SETTLE = Number(arg('settle') ?? 90) * 1000;
if (!arg('devnet') || !arg('tree') || !['old', 'fixed'].includes(expectMode) || !(Number.isInteger(MINUTES) && MINUTES >= 2 && MINUTES <= 15) || !(FEW >= 0 && MANY > FEW)) {
  usage('usage: node quiet-members-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect fixed|old] [--minutes 2..15] [--few 5] [--many 10], or --logs <folder>');
}
const ALL = [1, 2, 3, 4, 5, 6], CURATOR = 5, MEMBERS = [3, 6], GROUP = [CURATOR, ...MEMBERS], OTHERS = ALL.filter((n) => !GROUP.includes(n));
const LIMIT = 35 * MIN, SETTLE = 90_000, WITHIN = 180_000, AFTER = 2, ENDED = 3;
const dir = resolve(arg('devnet')), home = (n) => join(dir, `node${n}`);

// ── Output and stop ─────────────────────────────────────────────────────────
process.stdout.on('error', () => {});
const secrets = new Set(), wrong = []; let checks = 0, ending = false;
const cut = (t, n = 260) => { const s = String(t ?? '').replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n)}…` : s; };
const say = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<token>'); console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${t}`); };
const check = (ok, text) => { checks++; say(`${ok ? 'ok    ' : 'WRONG '} ${text}`); if (!ok) wrong.push(cut(text, 200)); return ok; };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = (ms) => `${(ms / 1000).toFixed(0)} s`;
async function until(ms, ask, every = 2_000) { const stop = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > stop) return v; await sleep(every); } }
function finish(why) {
  if (ending) return; ending = true;
  const bad = [...(why ? [why] : []), ...(wrong.length ? [`${wrong.length} of ${checks} checks wrong: ${wrong.join('; ')}`] : [])];
  say(`RESULT ${bad.length ? `FAIL  ${bad.join(' | ')}` : `PASS  ${checks} checks as expected`} (expect ${expectMode})`); process.exit(bad.length ? 1 : 0);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => finish(`stopped by ${s}`));
for (const s of ['uncaughtException', 'unhandledRejection']) process.on(s, (e) => finish(`stopped: ${cut(e?.message ?? e)}`));
setTimeout(() => finish(`not done after ${LIMIT / MIN} minutes`), LIMIT);

// ── The network, read from its own files: 127.0.0.1 only ────────────────────
const nodes = {}; let chainUrl;
for (const n of ALL) {
  if (!existsSync(join(home(n), 'config.json'))) usage(`no node${n} in ${dir}`);
  const config = JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8')), token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  secrets.add(token);
  for (const u of JSON.stringify([config.chain, config.store]).match(/\b(?:https?|wss?):\/\/[^"\s]+/g) ?? []) if (new URL(u).hostname !== '127.0.0.1') usage(`local devnet only: node${n} names ${new URL(u).hostname}`);
  if (!config.chain?.rpcUrl || !Number.isInteger(config.apiPort)) usage(`node${n} names no chain or no API port in its config.json`);
  // A member joins, shares and asks as its own agent; the devnet keeps that token beside the node's.
  let agent; try { agent = Object.values(JSON.parse(readFileSync(join(home(n), 'agent-keystore.json'), 'utf8'))).find((e) => typeof e?.authToken === 'string')?.authToken; } catch { /* the check below says it */ }
  if (agent) secrets.add(agent); if (MEMBERS.includes(n) && !agent) usage(`node${n} has no agent of its own in agent-keystore.json`);
  chainUrl ??= config.chain.rpcUrl; nodes[n] = { token: MEMBERS.includes(n) ? agent : token, port: config.apiPort, title: `node${n} (${config.nodeRole}, ${config.store?.backend ?? 'default store'})` };
}
async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* raw says it */ }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.cause?.code ?? e.message) }; }
}
/** The devnet's own chain; its address was checked above. */
async function chainCall(method, params = []) {
  const res = await fetch(chainUrl, { method: 'POST', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/json' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }) });
  const json = await res.json(); if (json.error) throw new Error(`the devnet's chain refused ${method}: ${cut(json.error.message, 120)}`); return json.result;
}
const blockNumber = async () => Number(await chainCall('eth_blockNumber'));
const good = (r) => r.status >= 200 && r.status < 300 && r.status !== 207, failed = (what, r) => new Error(`${what}: HTTP ${r?.status} ${cut(r?.raw)}`);
const sameAgent = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();

// ── The private graph and its members ───────────────────────────────────────
let cg, route;
async function graph() {
  for (const n of GROUP) { const r = await call(n, 'GET', '/api/agent/identity'); if (!r.json.agentAddress || !r.json.peerId) throw failed(`node${n} does not say who it is`, r); Object.assign(nodes[n], { address: r.json.agentAddress, peerId: r.json.peerId }); }
  const id = `${nodes[CURATOR].address}/quiet-members-${run}`;
  const made = await call(CURATOR, 'POST', '/api/context-graph/create', { id, name: `quiet members ${run}`, accessPolicy: 1, publishPolicy: 0, register: false, allowedAgents: [nodes[CURATOR].address] }, 180_000);
  if (!good(made) || made.json.created !== id) throw failed('create the graph', made);
  if (made.json.registered === true || made.json.onChainId) throw failed('the graph must not be registered yet', made);
  cg = id; route = `/api/context-graph/${encodeURIComponent(cg)}`;
}
async function joinAs(n) {
  const { address } = nodes[n], multiaddr = readFileSync(join(home(CURATOR), 'multiaddr'), 'utf8').trim(); let last;
  if (!multiaddr.startsWith('/ip4/127.0.0.1/')) throw new Error(`local devnet only: node${CURATOR} is not at 127.0.0.1`);
  await until(60_000, async () => (await call(n, 'POST', '/api/connect', { multiaddr })).json.connected === true);
  const signed = await call(n, 'POST', `${route}/sign-join`, {}); if (!signed.json.delegation) throw failed(`node${n} could not sign its request to join`, signed);
  if (!await until(120_000, async () => { last = await call(n, 'POST', `${route}/request-join`, { delegation: signed.json.delegation, curatorPeerId: nodes[CURATOR].peerId, agentName: `node${n}` }, 120_000); return good(last) && last.json.ok === true; }, 5_000)) throw failed(`node${n} could not ask to join`, last);
  if (last.json.status === 'pending') {
    if (!await until(120_000, async () => { last = await call(CURATOR, 'GET', `${route}/join-requests`); return (last.json.requests ?? []).some((r) => sameAgent(r?.agentAddress, address)); })) throw failed(`the request of node${n} did not reach node${CURATOR}`, last);
    if (!await until(120_000, async () => { last = await call(CURATOR, 'POST', `${route}/approve-join`, { agentAddress: address }, 120_000); return good(last); }, 5_000)) throw failed(`node${CURATOR} could not approve node${n}`, last);
  }
  if (!await until(180_000, async () => { last = await call(n, 'GET', `${route}/participants`); return (last.json.allowedAgents ?? []).some((a) => sameAgent(a, address)); })) throw failed(`node${n} does not find itself among the members`, last);
  if (!await until(120_000, async () => { last = await call(n, 'POST', '/api/subscribe', { contextGraphId: cg, includeSharedMemory: true }, 120_000); return good(last) || last.status === 409; }, 3_000)) throw failed(`node${n} could not subscribe`, last);
}

// ── Shares, and who holds them ──────────────────────────────────────────────
const MARK = 'urn:quiet-members:asset';
/** Shares one asset and returns when the node had taken it. Asks again while the node says "later". */
async function share(n, name) {
  const quads = [{ subject: `urn:quiet-members:${run}:${name}`, predicate: MARK, object: `"${name}"` }, { subject: `urn:quiet-members:${run}:${name}`, predicate: 'http://schema.org/name', object: `"${name} of node${n}"` }];
  let r, made = false;
  const ok = await until(120_000, async () => {
    r = made ? await call(n, 'POST', `/api/knowledge-assets/${name}/swm/share`, { contextGraphId: cg }, 120_000) : await call(n, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name, quads, alsoShareSwm: true }, 120_000);
    if (good(r)) return true; made ||= [207, 409].includes(r.status); return false; // 409: the asset is there from the try before, only its share is missing
  }, 2_000);
  if (!ok) throw failed(`node${n} could not share ${name} within 2 minutes`, r); return Date.now();
}
const trouble = {};
async function held(n) {
  const r = await call(n, 'POST', '/api/query', { contextGraphId: cg, view: 'shared-working-memory', sparql: `SELECT DISTINCT ?o WHERE { ?s <${MARK}> ?o }` });
  if (r.status !== 200 || !Array.isArray(r.json.result?.bindings)) { trouble[n] = `HTTP ${r.status} ${cut(r.raw, 120)}`; return []; }
  trouble[n] = undefined; return r.json.result.bindings.map((b) => String(b.o?.value ?? b.o).replace(/^"(.*?)"(\^\^.*|@.*)?$/s, '$1'));
}
/** One check per node: all of `shared` (name → when it was shared) within WITHIN after the last of them. */
async function everyoneHolds(what, shared) {
  const names = [...shared.keys()], last = Math.max(...shared.values());
  await Promise.all(GROUP.map(async (n) => {
    let has = []; const ok = await until(Math.max(0, last + WITHIN - Date.now()), async () => { has = await held(n); return names.every((x) => has.includes(x)); }, 1_000);
    check(ok, `${what}: node${n} holds ${names.filter((x) => has.includes(x)).length} of ${names.length}${ok ? ` ${secs(Math.max(0, Date.now() - last))} after the last share` : `, without ${names.filter((x) => !has.includes(x)).join(' and ')} after ${secs(WITHIN)}${trouble[n] ? ` (${trouble[n]})` : ''}`}`);
  }));
}

// ── Quiet minutes ───────────────────────────────────────────────────────────
/** Waits, asks nothing, and returns each node's first `count` whole minutes since now. */
async function quiet(count, what) {
  const from = Date.now(); say(`${what}: ${count} quiet minutes`);
  // a node's minute begins at a second of its own, and the lines may come a little late; a real chain goes on in the meantime, so a block comes every five seconds
  const first = await blockNumber(); while (Date.now() < from + count * MIN + 80_000) { await sleep(5_000); await chainCall('evm_mine'); }
  const last = await blockNumber(); check(last > first, `${what}: the chain went on, block ${first} to ${last}`);
  return Object.fromEntries(ALL.map((n) => {
    const list = minutesOf(['daemon.log.1', 'daemon.log'].map((f) => join(home(n), f))).filter((w) => w.at - w.seconds * 1_000 >= from - 1_000).slice(0, count);
    if (list.length < count) check(false, `${what}: node${n} wrote its counts for ${list.length} whole minutes, not ${count}`);
    say(`COUNT  ${nodes[n].title}, ${n === CURATOR ? 'curator' : MEMBERS.includes(n) ? 'member' : 'not in the graph'}: ${words(list)}; most: ${askers(list)}`);
    return [n, { lookups: mean(list.map((w) => w.absent)), all: mean(list.map((w) => w.all)), minutes: list.length }];
  }));
}

async function main() {
  for (const n of ALL) {
    const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (r.status !== 200) usage(`node${n} does not answer (HTTP ${r.status})`);
    if (!String(r.json.chain?.chainId).endsWith(':31337')) usage(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
    if (n === CURATOR) say(`version ${r.json.version}, commit ${r.json.commit ?? '-'}; expect ${expectMode}; curator ${nodes[n].title}, members ${MEMBERS.map((m) => nodes[m].title).join(' and ')}`);
  }
  await graph(); for (const n of MEMBERS) await joinAs(n); say(`private graph ${cg}, not registered; node${MEMBERS.join(' and node')} are members`);
  const before = new Map(); for (const n of GROUP) before.set(`before-${n}`, await share(n, `before-${n}`));
  await everyoneHolds('shares before', before); if (wrong.length) throw new Error('the members do not get the shares, so quiet minutes would show nothing');

  await sleep(FIRST_SETTLE); const calm = await quiet(MINUTES, 'not registered');
  const extra = mean(MEMBERS.map((n) => calm[n].all)) - mean(OTHERS.map((n) => calm[n].all));
  say(`NUMBERS a minute: ${MEMBERS.map((n) => `node${n} ${short(calm[n].lookups)} lookups for "not registered", ${short(calm[n].all)} requests`).join('; ')}; a member asks ${short(Math.abs(extra))} ${extra < 0 ? 'less' : 'more'} than a node outside of the graph`);
  if (expectMode === 'fixed') for (const n of MEMBERS) check(calm[n].minutes > 0 && calm[n].lookups <= FEW, `node${n}: ${short(calm[n].lookups)} lookups for "not registered" a minute, at most ${FEW} expected`);
  else check(MEMBERS.some((n) => calm[n].lookups >= MANY), `${MEMBERS.map((n) => `node${n} ${short(calm[n].lookups)}`).join(', ')} lookups for "not registered" a minute, at least ${MANY} on one of them expected`);

  let r; const registered = await until(120_000, async () => { r = await call(CURATOR, 'POST', '/api/context-graph/register', { id: cg, accessPolicy: 1, publishPolicy: 0 }, 180_000); if (!good(r) && !r.json.retryable && r.status < 500 && r.status !== 0) throw failed('register the graph', r); return good(r) && r.json.registered === cg && r.json.onChainId; }, 3_000);
  if (!registered) throw failed('register the graph', r); say(`the graph is registered with the number ${r.json.onChainId}`);
  const after = new Map(); await Promise.all([CURATOR, MEMBERS[0]].map(async (n) => { after.set(`after-${n}`, await share(n, `after-${n}`)); }));
  await everyoneHolds('shares right after the registration', after);

  await sleep(SETTLE); const later = await quiet(AFTER, 'registered');
  for (const n of MEMBERS) check(later[n].minutes > 0 && later[n].lookups <= ENDED, `node${n}: ${short(later[n].lookups)} lookups for "not registered" a minute once the graph is registered, at most ${ENDED} expected (other names)`);
}
main().then(() => finish(), (e) => finish(cut(e.message, 500)));
