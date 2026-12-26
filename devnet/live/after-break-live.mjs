// after-break-live.mjs --devnet <tree>/.devnet --tree <tree> [--rounds 8]
// Local devnet only: a member's node was off for a while. How long after its start does it show what the owner shared and published in the meantime?
// Fresh six-node devnet. The owner is node 5, the member node 6 (both Edges). --graphs registered graphs (4), private and public in turns, all followed by node 6.
// Part A, --rounds times: node 6 stops; node 5 shares one asset and publishes another one in each graph, 10 s go by, node 6 starts. The clock runs from the first
// answer of node 6's API until its shared-memory view shows the shared asset and its verifiable-memory view the published one (asked twice a second, at most 5 min).
// Part B, --late times: the same, but node 5 stops before node 6 starts and comes back --wait seconds after it (40; a list goes round), as two laptops do. The clock runs from the first answer of node 5.
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const usage = (why) => { console.log(`RESULT FAIL  ${why}`); process.exit(1); };
const MIN = 60_000, T0 = Date.now(), run = T0.toString(36), expectMode = 'measuring', ROUNDS = Number(arg('rounds') ?? 6), LATE = Number(arg('late') ?? 4), GRAPHS = Number(arg('graphs') ?? 4), CAP = 5 * MIN, WAITS = (arg('wait') ?? '40').split(',').map(Number);
if (!arg('devnet') || !arg('tree') || !(Number.isInteger(ROUNDS) && ROUNDS >= 1 && ROUNDS <= 20) || !(LATE >= 0 && LATE <= 20) || !(GRAPHS >= 1 && GRAPHS <= 12) || !WAITS.every((w) => w >= 0 && w <= 300)) usage('usage: node after-break-live.mjs --devnet <tree>/.devnet --tree <tree> [--rounds 1..20] [--late 0..20] [--graphs 1..12] [--wait 40[,25,…]]');
const ALL = [1, 2, 3, 4, 5, 6], CURATOR = 5, MEMBER = 6, MEMBERS = [MEMBER], LIMIT = 120 * MIN, tree = resolve(arg('tree'));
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
  chainUrl ??= config.chain.rpcUrl; nodes[n] = { token: MEMBERS.includes(n) ? agent : token, port: config.apiPort, listenPort: config.listenPort, title: `node${n} (${config.nodeRole}, ${config.store?.backend ?? 'default store'})` };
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

// ── Joining ─────────────────────────────────────────────────────────────────
async function joinAs(n, cg, route) {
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

const running = new Set();
/** devnet.sh in its own process group, so that Ctrl-C reaches this script only. */
async function devnet(args, env = {}, ms = 300_000) {
  const child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args.map(String)], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: {
    ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, DEVNET_DIR: dir, HARDHAT_PORT: new URL(chainUrl).port, API_PORT_BASE: String(nodes[1].port), LIBP2P_PORT_BASE: String(nodes[1].listenPort), ...env } });
  let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-3_000); });
  const job = { child, done: new Promise((r) => { child.on('exit', (code) => r(code ?? 1)); child.on('error', (e) => { out += e.message; r(1); }); }) }; running.add(job);
  const timer = setTimeout(() => { try { process.kill(-child.pid, 'SIGTERM'); } catch { /* gone */ } }, ms);
  const code = await job.done; clearTimeout(timer); running.delete(job);
  if (code !== 0) throw new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${cut(out.split('\n').filter((l) => !/token|bearer/i.test(l)).join(' ').slice(-400), 400)}`);
}

// ── The two graphs ──────────────────────────────────────────────────────────
const MARK = 'urn:after-break:asset', graphs = [];
async function makeGraph(kind, number) {
  const id = `${nodes[CURATOR].address}/after-break-${kind}-${number}-${run}`, open = kind === 'public', policies = { accessPolicy: open ? 0 : 1, publishPolicy: open ? 1 : 0 }; let r;
  r = await call(CURATOR, 'POST', '/api/context-graph/create', { id, name: `after a break, ${kind}, ${run}`, ...policies, register: false, ...(open ? {} : { allowedAgents: [nodes[CURATOR].address] }) }, 180_000);
  if (!good(r) || r.json.created !== id) throw failed(`create the ${kind} graph`, r);
  const g = { kind, number, id, route: `/api/context-graph/${encodeURIComponent(id)}` };
  if (!open) await joinAs(MEMBER, g.id, g.route);
  if (!await until(180_000, async () => { r = await call(CURATOR, 'POST', '/api/context-graph/register', { id, ...policies }, 180_000); return good(r); }, 3_000)) throw failed(`register the ${kind} graph`, r);
  if (open && !await until(180_000, async () => { r = await call(MEMBER, 'POST', '/api/subscribe', { contextGraphId: id, includeSharedMemory: true }, 120_000); return good(r); }, 3_000)) throw failed('node6 could not subscribe', r);
  graphs.push(g); say(`graph ${number}, ${kind}: registered as ${r.json.onChainId ?? 'known'}`); return g;
}
/** Shares one asset, and publishes it too when asked. Asks again while the node says "later". */
async function asset(g, name, publish) {
  const quads = [{ subject: `urn:after-break:${run}:${name}`, predicate: MARK, object: `"${name}"` }, { subject: `urn:after-break:${run}:${name}`, predicate: 'http://schema.org/name', object: `"${name} in the ${g.kind} graph"` }];
  let r, made = false;
  if (!await until(180_000, async () => {
    r = made ? await call(CURATOR, 'POST', `/api/knowledge-assets/${name}/swm/share`, { contextGraphId: g.id }, 120_000) : await call(CURATOR, 'POST', '/api/knowledge-assets', { contextGraphId: g.id, name, quads, alsoShareSwm: true }, 120_000);
    if (good(r)) return true; made ||= [207, 409].includes(r.status); return false; })) throw failed(`share ${name}`, r);
  if (publish && !await until(240_000, async () => { r = await call(CURATOR, 'POST', `/api/knowledge-assets/${name}/vm/publish`, { contextGraphId: g.id }, 240_000); return good(r) && r.json.status === 'confirmed'; }, 3_000)) throw failed(`publish ${name}`, r);
}
async function shows(g, view, name) {
  const r = await call(MEMBER, 'POST', '/api/query', { contextGraphId: g.id, view, sparql: `SELECT DISTINCT ?o WHERE { ?s <${MARK}> ?o }` }, 20_000);
  return r.status === 200 && (r.json.result?.bindings ?? []).some((b) => String(b.o?.value ?? b.o).replace(/^"(.*?)"(\^\^.*|@.*)?$/s, '$1') === name);
}
const WANT = () => graphs.flatMap((g) => [{ g, view: 'shared-working-memory', kind: 'shared', key: `${g.number} ${g.kind} shared` }, { g, view: 'verifiable-memory', kind: 'published', key: `${g.number} ${g.kind} published` }]);
/** Seconds until node 6 shows all four, from now on. */
async function watch(from, name, cap = CAP) {
  const open = new Map(WANT().map((w) => [w.key, w])), out = {};
  while (open.size && Date.now() - from < cap) {
    await Promise.all([...open.values()].map(async (w) => { if (await shows(w.g, w.view, name(w))) { out[w.key] = (Date.now() - from) / 1000; open.delete(w.key); } }));
    if (open.size) await sleep(500);
  }
  for (const k of open.keys()) out[k] = null; return out;
}
const answers = (n) => call(n, 'GET', '/api/status', undefined, 5_000).then((r) => r.status === 200);
async function stopNode(n) { await devnet(['stop-node', n]); if (!await until(60_000, async () => !await answers(n), 1_000)) throw new Error(`node${n} did not stop`); }
/** Starts a node and returns when its API answers; `ready` ends with devnet.sh. */
async function startNode(n) {
  const began = Date.now(), ready = devnet(['start-node', n]); ready.catch(() => {});
  if (!await until(180_000, () => answers(n), 250)) throw new Error(`node${n} did not come back`); return { at: Date.now(), after: (Date.now() - began) / 1000, ready };
}
const middle = (list) => { const s = [...list].sort((a, b) => a - b), m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };

async function main() {
  for (const n of ALL) {
    const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (r.status !== 200) usage(`node${n} does not answer (HTTP ${r.status})`);
    if (!String(r.json.chain?.chainId).endsWith(':31337')) usage(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
    if (n === CURATOR) say(`version ${r.json.version}, commit ${r.json.commit ?? '-'}; owner ${nodes[n].title}, member ${nodes[MEMBER].title}; ${GRAPHS} graphs, ${ROUNDS} rounds with the owner on, ${LATE} with the owner back later`);
  }
  for (const n of [CURATOR, MEMBER]) { const r = await call(n, 'GET', '/api/agent/identity'); if (!r.json.agentAddress || !r.json.peerId) throw failed(`node${n} does not say who it is`, r); Object.assign(nodes[n], { address: r.json.agentAddress, peerId: r.json.peerId }); }
  setInterval(() => { chainCall('evm_mine').catch(() => {}); }, 5_000).unref(); // a real chain goes on by itself
  for (let i = 1; i <= GRAPHS; i++) await makeGraph(i % 2 ? 'private' : 'public', i);
  const put = (tag) => Promise.all(graphs.map(async (g) => { await asset(g, `s${tag}-${g.number}`, false); await asset(g, `v${tag}-${g.number}`, true); }));
  const nameOf = (tag) => (w) => `${w.kind === 'shared' ? 's' : 'v'}${tag}-${w.g.number}`;
  await put('0'); const first = await watch(Date.now(), nameOf('0'));
  say(`while both are on: ${Object.entries(first).map(([k, v]) => `${k} ${v === null ? 'NOT WITHIN 5 MIN' : `${v.toFixed(1)} s`}`).join(', ')}`);
  check(Object.values(first).every((v) => v !== null), 'node6 shows the first assets of all graphs'); if (wrong.length) throw new Error('node6 does not follow the graphs, so a break would show nothing');
  const all = { A: [], B: [] };
  for (const [part, count] of [['A', ROUNDS], ['B', LATE]]) for (let i = 1; i <= count; i++) {
    const tag = `${part.toLowerCase()}${i}`; await sleep(20_000); await stopNode(MEMBER); await put(tag); await sleep(10_000);
    if (part === 'B') await stopNode(CURATOR);
    const member = await startNode(MEMBER); let clock = member, owner;
    if (part === 'B') { await member.ready; await sleep(WAITS[(i - 1) % WAITS.length] * 1_000); clock = owner = await startNode(CURATOR); }
    const got = await watch(clock.at, nameOf(tag)); await member.ready; if (owner) await owner.ready;
    const times = Object.values(got), last = times.includes(null) ? null : Math.max(...times);
    for (const [key, v] of Object.entries(got)) all[part].push({ key, kind: key.split(' ')[2], graph: key.split(' ')[1], v }); all[part].push({ key: 'everything', kind: 'everything', graph: '', v: last });
    say(`ROUND ${part}${i}${part === 'B' ? ` (owner ${((clock.at - member.at) / 1000).toFixed(0)} s after the member)` : ''}  API after ${clock.after.toFixed(1)} s; then ${Object.entries(got).map(([k, v]) => `${k} ${v === null ? 'NOT WITHIN 5 MIN' : `${v.toFixed(1)}`}`).join(', ')}; everything ${last === null ? 'NOT WITHIN 5 MIN' : `${last.toFixed(1)} s`}`);
  }
  const line = (part, what, rows) => { if (!rows.length) return; const ok = rows.filter((r) => r.v !== null).map((r) => r.v);
    check(ok.length === rows.length, `KPI ${part} ${what}: ${ok.length} of ${rows.length} arrived, median ${ok.length ? middle(ok).toFixed(1) : '-'} s, slowest ${ok.length ? Math.max(...ok).toFixed(1) : '-'} s`); };
  for (const part of ['A', 'B']) { const rows = all[part];
    for (const graph of ['private', 'public']) for (const kind of ['shared', 'published']) line(part, `${graph} ${kind}`, rows.filter((r) => r.graph === graph && r.kind === kind));
    line(part, 'everything', rows.filter((r) => r.kind === 'everything')); }
}
main().then(() => finish(), (e) => finish(cut(e.message, 500)));
