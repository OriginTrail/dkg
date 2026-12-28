// gone-author-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--only 2,6,20,updates] [--offline-s 300] [--cores-catalog on|off]   Local devnet only.
// Does a public asset survive when its author goes offline right after publishing it? And can it be updated soon after its first publish?
// Needs a running six-node devnet. Node 1 (Core) makes the graphs, nodes 1 to 4 (Cores) subscribe, node 5 (Edge) is the author, node 6 (Edge) joins late.
//   2, 6, 20  one graph each: node 5 shares four small assets, publishes them at the same time and is stopped (devnet.sh stop-node) that many seconds
//             after the last confirmation. For up to five minutes, with node 5 offline: which Core shows the content on the verifiable-memory view
//             and in the asset's own graph (the one its UAL names)? Then node 6 subscribes, node 5 still offline: does it get them within three
//             minutes? Then node 5 starts again: does what was missing arrive within four minutes?
//   updates   node 5 updates an asset 5, 20 and 60 s after its first confirmation, two assets each; a refused publish is repeated every 5 s for at
//             most three minutes. Counts the refusals and the updates that never came through.
// --expect old (10.2.5, catalog on): passes when a Core lacks an asset at the end of the author's absence (with --only updates: when an update was refused).
// --expect fixed: passes when every Core shows every asset while the author is away, node 6 gets them all, no value shows twice once the shared copy
//   is gone, and every update comes through. Refusals are counted and printed; they do not decide, as an update 5 s after the publish may still wait.
// The fault needs Cores that follow the shared-memory catalog, as a fresh devnet does. --cores-catalog off sets the global stop (rfc64Catalog.rollout.killSwitch)
//   on nodes 1 to 4 and restarts them, the Edges keep the catalog; at the end the old setting is put back. There --expect old is the control: it passes when
//   no Core lacks anything. Without the option the setting stays as it is; it is printed and must be the same on the four Cores.
// The Cores' logs say how often a signed copy was gone ("SWM count mismatch … store=0"); that is printed for each case, too.
// Usual time 12 (fixed) to 45 minutes (old), limit 60. Node 5 is started again in every way out, Ctrl-C too. The graphs stay on the local chain.
import { spawn } from 'node:child_process'; import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const expect = arg('expect') ?? 'fixed', fixed = expect === 'fixed', only = (arg('only') ?? '2,6,20,updates').split(','), coresCatalog = arg('cores-catalog');
const OFFLINE = Number(arg('offline-s') ?? 300) * 1000, JOIN = 180_000, BACK = 240_000, RETRY = 180_000, LIMIT = 60 * 60_000;
const ALL = [1, 2, 3, 4, 5, 6], CORES = [1, 2, 3, 4], OWNER = 1, AUTHOR = 5, LATE = 6, PER_CASE = 4;
const NAME = 'http://schema.org/name', NOTE = 'http://schema.org/description', T0 = Date.now(), run = T0.toString(36);
const usage = (why) => { console.log(`RESULT FAIL  ${why}`); process.exit(1); };
if (!arg('devnet') || !arg('tree') || !['old', 'fixed'].includes(expect) || ![undefined, 'on', 'off'].includes(coresCatalog) || !(OFFLINE > 0) || !only.length || only.some((o) => !['2', '6', '20', 'updates'].includes(o))) {
  usage('usage: node gone-author-live.mjs --devnet <tree>/.devnet --tree <tree> [--expect old|fixed] [--only 2,6,20,updates] [--offline-s 300] [--cores-catalog on|off]');
}
const dir = resolve(arg('devnet')), tree = resolve(arg('tree')), script = join(tree, 'scripts/devnet.sh'), home = (n) => join(dir, `node${n}`);

// ── Output, stop and limits ─────────────────────────────────────────────────
process.stdout.on('error', () => {});
const tokens = new Set(), since = (t) => `${((Date.now() - t) / 1000).toFixed(0)} s`, cut = (t, n = 260) => { const s = String(t ?? '').replace(/\s+/g, ' '); return s.length > n ? `${s.slice(0, n)}…` : s; };
const say = (text) => { let t = String(text); for (const k of tokens) t = t.split(k).join('<token>'); console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${t}`); };
let ending = false, away = false; const changed = new Map(); // away: node 5 was stopped by this script; changed: Cores with another catalog setting, and their old one
const sleep = async (ms) => { await new Promise((r) => setTimeout(r, ms)); if (ending) throw new Error('stopped'); };
async function end(pass, why) {
  if (ending) return; ending = true;
  if (away) { try { await devnet(['start-node', AUTHOR]); } catch (e) { pass = false; why += `; node5 did not start again: ${cut(e.message)}`; } }
  for (const [n, before] of [...changed]) { try { setCatalog(n, before); await devnet(['restart-node', n]); } catch (e) { pass = false; why += `; node${n} did not get its catalog setting back: ${cut(e.message)}`; } }
  say(`RESULT ${pass ? 'PASS' : 'FAIL'}  ${why}`); process.exit(pass ? 0 : 1);
}
for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(s, () => { say(`${s}: putting the nodes back`); void end(false, `stopped by ${s}`); });
process.on('uncaughtException', (e) => void end(false, `stopped: ${e?.message ?? e}`));
process.on('unhandledRejection', (e) => void end(false, `stopped: ${e?.message ?? e}`));
setTimeout(() => void end(false, `not done after ${LIMIT / 60_000} minutes`), LIMIT);

// ── Nodes: 127.0.0.1 only ───────────────────────────────────────────────────
const nodes = {};
for (const n of ALL) {
  if (!existsSync(join(home(n), 'config.json'))) usage(`no node${n} in ${dir}`);
  const config = JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8'));
  const token = readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim(); tokens.add(token);
  if (new URL(config.chain?.rpcUrl).hostname !== '127.0.0.1') usage(`local devnet only: node${n} names another chain`);
  nodes[n] = { token, port: config.apiPort ?? 9200 + n, listenPort: config.listenPort, role: config.nodeRole, store: config.store?.backend ?? 'default', rpc: config.chain.rpcUrl };
}
async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* raw says it */ }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.cause?.code ?? e.message) }; }
}
const good = (r) => r.status >= 200 && r.status < 300 && r.status !== 207, failed = (what, r) => new Error(`${what}: HTTP ${r.status} ${cut(r.raw)}`);
/** Calls again while the node answers "503, retryable". */
async function steady(n, method, route, body, ms) {
  let r; for (let i = 0; i < 8; i++) { r = await call(n, method, route, body, ms); if (!(r.status === 503 && r.json.retryable)) break; await sleep(2_000); }
  return r;
}
async function until(ms, ask, every = 2_000) { const stop = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > stop) return v; await sleep(every); } }
/** devnet.sh in a process group of its own, so that Ctrl-C reaches this script only. */
async function devnet(args) {
  const child = spawn('bash', [script, ...args.map(String)], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env,
    PATH: `${dirname(process.execPath)}:${process.env.PATH}`, DEVNET_DIR: dir, HARDHAT_PORT: new URL(nodes[OWNER].rpc).port, API_PORT_BASE: String(nodes[1].port), LIBP2P_PORT_BASE: String(nodes[1].listenPort) } });
  let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-4_000); });
  // 'exit', not 'close': the node that is started here may hold the pipes open.
  const code = await new Promise((r) => { child.on('exit', (c) => r(c ?? 1)); child.on('error', (e) => { out += e.message; r(1); }); });
  if (code !== 0) throw new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${cut(out.slice(-500), 500)}`);
}
/** The `rfc64Catalog` member of a node's config.json; undefined takes it out. A node reads it at its start only. */
function setCatalog(n, value) {
  const file = join(home(n), 'config.json'), config = JSON.parse(readFileSync(file, 'utf8'));
  const before = config.rfc64Catalog; if (value === undefined) delete config.rfc64Catalog; else config.rfc64Catalog = value;
  writeFileSync(file, JSON.stringify(config, null, 2)); return before;
}
/** Whether this node follows the shared-memory catalog, from its own status. */
async function catalogOn(n) {
  const r = await call(n, 'GET', '/api/status', undefined, 15_000), c = r.json.rfc64Catalog;
  if (r.status !== 200 || typeof c?.rollout?.killSwitch !== 'boolean') throw failed(`node${n} does not say whether it follows the catalog`, r);
  return c.enabled !== false && !c.rollout.killSwitch && (c.rollout.defaultMode ?? c.configuration?.defaultMode ?? 'catalog') === 'catalog';
}
const logSize = (n) => { try { return statSync(join(home(n), 'daemon.log')).size; } catch { return 0; } };
const inLog = (n, text, from = 0) => { try { const t = readFileSync(join(home(n), 'daemon.log')); return t.subarray(from <= t.length ? from : 0).toString('utf8').split('\n').filter((l) => l.includes(text)); } catch { return []; } };

// ── Graphs and assets ───────────────────────────────────────────────────────
async function subscribe(n, cg) {
  const r = await until(90_000, async () => { const x = await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg }); return good(x) || x.status === 409 ? x : undefined; }, 3_000);
  if (!r) throw new Error(`node${n} could not subscribe to ${cg}`);
}
async function newGraph(label) {
  const id = `gone-author-${label}-${run}`;
  const made = await call(OWNER, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000);
  const cg = made.json.created ?? made.json.contextGraphId ?? made.json.id;
  if (!good(made) || !cg || made.json.registered === false) throw failed('create graph', made);
  await Promise.all([...CORES, AUTHOR].filter((n) => n !== OWNER).map((n) => subscribe(n, cg)));
  if (!await until(120_000, async () => ((await call(AUTHOR, 'GET', '/api/context-graph/list', undefined, 20_000)).json.contextGraphs ?? []).some((g) => g.id === cg && g.onChainId))) throw new Error(`node5 never saw the on-chain id of ${cg}`);
  say(`graph ${cg} (public, open publishing); the Cores and node5 subscribe, node6 does not`);
  return cg;
}
const route = (asset, verb) => `/api/knowledge-assets/${encodeURIComponent(asset.name)}/${verb}`;
const newAsset = (cg, label) => ({ cg, label, name: `gone-${label}-${run}`, subject: `urn:gone-author:${run}:${label}` });
async function share(asset, value) {
  const create = () => steady(AUTHOR, 'POST', '/api/knowledge-assets', { contextGraphId: asset.cg, name: asset.name, alsoShareSwm: true, quads: [{ subject: asset.subject, predicate: NAME, object: `"${value}"` }, { subject: asset.subject, predicate: NOTE, object: '"Stays the same"' }] }, 90_000);
  // A node knows a graph's on-chain id before it holds the graph's own description, and takes no write until then.
  const began = Date.now(); let r = await create();
  while (r.status === 400 && r.json.code === 'CONTEXT_GRAPH_NOT_FOUND' && Date.now() - began < 120_000) { await sleep(2_000); r = await create(); }
  for (let i = 0; i < 20 && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) { await sleep(2_000); r = await call(AUTHOR, 'POST', route(asset, 'swm/share'), { contextGraphId: asset.cg }, 90_000); }
  if (!good(r)) throw failed(`share ${asset.name}`, r);
}
/** Publishes, and repeats a refused publish every 5 s for at most three minutes. */
async function publish(asset) {
  const began = Date.now(), refused = [];
  for (;;) {
    const r = await call(AUTHOR, 'POST', route(asset, 'vm/publish'), { contextGraphId: asset.cg }, 150_000);
    if (r.status === 200 && (r.json.status ?? 'confirmed') === 'confirmed') {
      const id = BigInt(r.json.kaId); asset.author = `0x${(id >> 96n).toString(16).padStart(40, '0')}`; asset.number = String(id & ((1n << 96n) - 1n)); asset.confirmedAt = Date.now();
      return { ok: true, refused, ms: Date.now() - began };
    }
    refused.push(`${r.status} ${r.json.code ?? cut(r.json.error ?? r.raw, 90)}`);
    if (Date.now() - began > RETRY) return { ok: false, refused, ms: Date.now() - began };
    await sleep(5_000);
  }
}
const plain = (v) => String(v ?? '').replace(/^"(.*)"(\^\^<[^>]*>|@[\w-]+)?$/s, '$1');
async function names(n, asset, options, graph) {
  const pattern = `<${asset.subject}> <${NAME}> ?o`;
  const r = await call(n, 'POST', '/api/query', { contextGraphId: asset.cg, sparql: `SELECT ?o WHERE { ${graph ? `GRAPH <${graph}> { ${pattern} }` : pattern} }`, ...options }, 20_000);
  return r.status === 200 ? (r.json.result?.bindings ?? []).map((b) => plain(b.o)) : [`HTTP ${r.status}`];
}
const VIEW = { view: 'verifiable-memory' };
const vmGraph = (a) => `did:dkg:context-graph:${a.cg}/_verifiable_memory/${a.author}/${a.number}`;
/** Published content on this node: on the view and in the graph that the UAL names. */
async function serves(n, asset, value) {
  const [view, own] = await Promise.all([names(n, asset, VIEW), names(n, asset, VIEW, vmGraph(asset))]);
  return view.includes(value) && own.includes(value);
}
/** Waits until every node of `where` serves every asset, or `ms` are over. Returns the assets missing on each node, and when each came. */
async function arrivals(where, assets, value, ms) {
  const began = Date.now(), open = new Map(where.map((n) => [n, new Set(assets)])), came = {};
  await until(ms, async () => {
    await Promise.all(where.flatMap((n) => [...open.get(n)].map(async (a) => { if (await serves(n, a, value(a))) { open.get(n).delete(a); (came[n] ??= []).push(((Date.now() - began) / 1000).toFixed(0)); } })));
    return where.every((n) => open.get(n).size === 0);
  }, 3_000);
  const text = where.map((n) => `node${n} ${assets.length - open.get(n).size} of ${assets.length}${came[n] ? ` (after ${came[n].join(', ')} s)` : ''}`).join('; ');
  return { open, text, missing: where.reduce((s, n) => s + open.get(n).size, 0) };
}
const ualTail = (a) => `${a.author}/${a.number}`;
const goneCopies = (assets, from) => CORES.map((n) => [n, assets.filter((a) => inLog(n, 'SWM count mismatch', from[n]).some((l) => l.includes(`${ualTail(a)}: head=`) && l.includes('store=0'))).length]).filter(([, k]) => k > 0).map(([n, k]) => `node${n} ${k}`).join(', ') || 'none';

// ── The author goes offline ─────────────────────────────────────────────────
const wrong = [], seen = { missing: 0, nobody: 0, late: 0, forever: 0, assets: 0 };
async function goneCase(delay) {
  say(`── author stopped ${delay} s after the last confirmation`);
  const cg = await newGraph(`${delay}s`), assets = Array.from({ length: PER_CASE }, (_, i) => newAsset(cg, `${delay}s-${i + 1}`)), value = (a) => `Value ${a.label}`;
  const from = Object.fromEntries(CORES.map((n) => [n, logSize(n)])), fromAuthor = logSize(AUTHOR);
  for (const a of assets) await share(a, value(a));
  const results = await Promise.all(assets.map((a) => publish(a)));
  if (results.some((r) => !r.ok)) throw new Error(`a first publish did not come through: ${results.find((r) => !r.ok).refused.at(-1)}`);
  const last = Math.max(...assets.map((a) => a.confirmedAt)); seen.assets += assets.length;
  const signers = inLog(AUTHOR, 'Valid ACK from', fromAuthor).map((l) => /identity=(\d+)/.exec(l)?.[1]);
  await sleep(Math.max(0, last + delay * 1000 - Date.now()));
  away = true; const asked = Date.now(); let quiet;
  const stopped = devnet(['stop-node', AUTHOR]);
  for (let i = 0; i < 200 && !quiet; i++) { if ((await call(AUTHOR, 'GET', '/api/status', undefined, 2_000)).status === 0) quiet = Date.now(); else await sleep(200); }
  await stopped;
  say(`node5 published ${assets.length} assets (${results.reduce((s, r) => s + r.refused.length, 0)} refusals; confirmations by identity: ${CORES.map((n) => `${n}: ${signers.filter((s) => s === String(n)).length}`).join(', ')}); asked to stop ${((asked - last) / 1000).toFixed(1)} s after the last confirmation, silent after ${(((quiet ?? Date.now()) - last) / 1000).toFixed(1)} s, gone after ${((Date.now() - last) / 1000).toFixed(1)} s`);

  const cores = await arrivals(CORES, assets, value, OFFLINE);
  const nobody = assets.filter((a) => CORES.every((n) => cores.open.get(n).has(a))); seen.missing += cores.missing; seen.nobody += nobody.length;
  say(`${cores.missing ? 'LACKS' : 'ok   '}  node5 offline, published content on the Cores: ${cores.text}; on no Core at all: ${nobody.length} of ${assets.length}; signed copies found gone: ${goneCopies(assets, from)}`);
  if (cores.missing) wrong.push(`${delay} s: ${cores.missing} of ${CORES.length * assets.length} copies missing on the Cores after ${OFFLINE / 1000} s without the author, ${nobody.length} assets on no Core`);

  await subscribe(LATE, cg);
  const late = await arrivals([LATE], assets, value, JOIN); seen.late += late.missing;
  say(`${late.missing ? 'LACKS' : 'ok   '}  node5 offline, node6 joined: ${late.text}`);
  if (late.missing) wrong.push(`${delay} s: node6 got ${assets.length - late.missing} of ${assets.length} while the author was away`);

  await devnet(['start-node', AUTHOR]); const back = Date.now();
  if (!await until(180_000, async () => (await call(AUTHOR, 'GET', '/api/status', undefined, 5_000)).status === 200)) throw new Error('node5 did not come back');
  away = false;
  const all = await arrivals([...CORES, AUTHOR, LATE], assets, value, BACK); seen.forever += all.missing;
  say(`${all.missing ? 'LACKS' : 'ok   '}  node5 back since ${since(back)}: ${all.text}`);
  if (all.missing) wrong.push(`${delay} s: ${all.missing} copies still missing ${BACK / 1000} s after the author came back`);
  // The shared copy goes once the published one is in place: then each value shows once by default.
  const double = async () => (await Promise.all([...CORES, LATE].flatMap((n) => assets.map(async (a) => { const v = await names(n, a, {}); return v.length > 1 ? `node${n} ${a.label}: ${v.length} times` : undefined; })))).filter(Boolean);
  let twice = await double(); if (!all.missing) { await until(90_000, async () => { twice = await double(); return !twice.length; }, 5_000); }
  say(`${twice.length ? 'TWICE' : 'ok   '}  values that show more than once by default: ${twice.join('; ') || 'none'}`);
  if (twice.length) wrong.push(`${delay} s: shown twice: ${twice.join('; ')}`);
}

// ── An update soon after the first publish ──────────────────────────────────
const updates = { done: 0, refusedOnce: 0, refusals: 0, lost: 0 };
async function updateCase() {
  say('── updates soon after the first publish');
  const cg = await newGraph('updates');
  for (const delay of [5, 20, 60]) await Promise.all([1, 2].map(async (i) => {
    const a = newAsset(cg, `update-${delay}s-${i}`), from = Object.fromEntries(CORES.map((n) => [n, logSize(n)])); await share(a, 'Old');
    const first = await publish(a); if (!first.ok) throw new Error(`the first publish of ${a.name} did not come through: ${first.refused.at(-1)}`);
    const kaId = ualTail(a); await sleep(Math.max(0, a.confirmedAt + delay * 1000 - Date.now()));
    // pull-from unlocks the published asset; discard drops the copied old statements, so that the new draft holds the new ones only.
    for (const [verb, body] of [['wm/pull-from', { layer: 'vm', onConflict: 'replace' }], ['wm/discard', {}]]) { const r = await steady(AUTHOR, 'POST', route(a, verb), { contextGraphId: cg, ...body }); if (!good(r)) throw failed(`${verb} ${a.name}`, r); }
    await share(a, 'New');
    const second = await publish(a); updates.done++; updates.refusals += second.refused.length; if (second.refused.length) updates.refusedOnce++;
    if (!second.ok) { updates.lost++; wrong.push(`update ${delay} s after the publish refused for ${RETRY / 1000} s: ${second.refused.at(-1)}`); }
    if (second.ok && ualTail(a) !== kaId) wrong.push(`${a.name}: the update made another asset`);
    say(`${second.ok ? (second.refused.length ? 'later' : 'ok   ') : 'LOST '}  update ${delay} s after the publish: ${second.ok ? 'confirmed' : 'given up'} after ${(second.ms / 1000).toFixed(0)} s, ${second.refused.length} refusals${second.refused.length ? ` (${[...new Set(second.refused)].join('; ')})` : ''}; signed copies found gone: ${goneCopies([a], from)}`);
    if (second.ok) {
      const got = await arrivals(CORES, [a], () => 'New', 120_000); say(`${got.missing ? 'LACKS' : 'ok   '}  … the new value on the Cores: ${got.text}`);
      if (got.missing) wrong.push(`update ${delay} s after the publish: the new value is missing on ${got.missing} Cores after 120 s`);
    }
  }));
}

// ── Run ─────────────────────────────────────────────────────────────────────
for (const n of ALL) {
  const r = await call(n, 'GET', '/api/status', undefined, 15_000);
  if (r.status !== 200) throw failed(`node${n} status`, r);
  if (!String(r.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
  if (n === 1) say(`version ${r.json.version}, commit ${r.json.commit ?? '-'}; expect ${expect}; ${ALL.map((x) => `node${x} ${nodes[x].role}/${nodes[x].store}`).join(', ')}`);
}
if (CORES.some((n) => nodes[n].role !== 'core') || nodes[AUTHOR].role !== 'edge') throw new Error('nodes 1 to 4 must be Cores and node 5 an Edge');
if (coresCatalog) for (const n of CORES) {
  if (await catalogOn(n) === (coresCatalog === 'on')) continue;
  const now = JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8')).rfc64Catalog;
  changed.set(n, now); setCatalog(n, { ...now, rollout: { ...now?.rollout, killSwitch: coresCatalog === 'off' } });
  await devnet(['restart-node', n]);
  if (!await until(180_000, async () => (await call(n, 'GET', '/api/status', undefined, 5_000)).status === 200)) throw new Error(`node${n} did not come back`);
}
const follows = Object.fromEntries(await Promise.all(ALL.map(async (n) => [n, await catalogOn(n)]))), onCores = CORES.filter((n) => follows[n]).length;
say(`shared-memory catalog: ${ALL.map((n) => `node${n} ${follows[n] ? 'on' : 'stopped'}`).join(', ')}`);
if (onCores % CORES.length || (coresCatalog && (onCores > 0) !== (coresCatalog === 'on'))) throw new Error('the four Cores must have the same catalog setting, the one asked for');
if (changed.size) await sleep(20_000); // connections among the restarted Cores
const delays = only.filter((o) => o !== 'updates').map(Number);
for (const delay of delays) await goneCase(delay);
if (only.includes('updates')) await updateCase();

const sums = [
  `catalog ${onCores ? 'on' : 'stopped'} on the Cores`,
  ...(delays.length ? [`without the author ${seen.missing} of ${seen.assets * CORES.length} copies missing on the Cores, ${seen.nobody} of ${seen.assets} assets on no Core, node6 lacked ${seen.late}; ${seen.forever} copies missing after the author's return`] : []),
  ...(updates.done ? [`updates: ${updates.refusedOnce} of ${updates.done} refused at least once (${updates.refusals} refusals), ${updates.lost} never came through`] : []),
].join('; ');
if (fixed) await end(!wrong.length, `${sums}${wrong.length ? ` | ${wrong.join(' | ')}` : ''}`);
else if (onCores) await end(delays.length ? seen.missing > 0 : updates.refusals > 0, sums);
else await end(!seen.missing && !updates.lost, `control, the catalog is stopped on the Cores: ${sums}`);
