#!/usr/bin/env node
// load.mjs run --out DIR [--alone 120] [--load 480] [--parallel 8] [--own 2] [--slow-ms 40]: publishes on a six-node test network for a fixed time per phase and notes every single time.
// load.mjs numbers --out DIR: gathers what the nodes themselves noted (load-trace.jsonl, daemon.log) and writes everything as JSON to stdout.
//
// Nodes 1 to 4 are Cores (1, 2: Oxigraph server, 3, 4: Blazegraph), 5 and 6 are Edges. All publish into one public graph that is open to every publisher.
//   alone   only Cores 2 and 3 publish, --own at a time each
//   usual   the same, and beside it Edges 5 and 6 publish, --parallel at a time each: all four Cores confirm for them
//   slow    like usual, and every request to a Core's store takes --slow-ms longer each way (store-delay.sh)
// Runs only on a local test network (chain 31337). Node 22, no packages.
import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { cpus } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2), arg = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d), here = dirname(fileURLToPath(import.meta.url)), devnet = resolve(process.env.DEVNET_DIR || join(here, '../../.devnet'));
const out = resolve(arg('out')), T0 = Date.now(), inv = T0.toString(36), sleep = (ms) => new Promise((r) => setTimeout(r, ms)), lines = (file) => (existsSync(file) ? readFileSync(file, 'utf8').split('\n').flatMap((l) => { try { return l ? [JSON.parse(l)] : []; } catch { return []; } }) : []);
const CORES = [1, 2, 3, 4], OWN = [2, 3], EDGES = [5, 6], ALL = [...CORES, ...EDGES], file = join(out, 'publishes.jsonl'), phasesFile = join(out, 'phases.json');
if (argv[0] === 'numbers') { console.log(JSON.stringify(numbers())); process.exit(0); }
mkdirSync(out, { recursive: true });
const say = (t) => console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${String(t).replace(/\b0x[0-9a-f]{40}\b/gi, '<account>').slice(0, 400)}`);

const nodes = Object.fromEntries(ALL.map((n) => { const home = join(devnet, `node${n}`); return [n, { n, port: JSON.parse(readFileSync(join(home, 'config.json'), 'utf8')).apiPort, token: readFileSync(join(home, 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim() }]; }));
async function call(n, method, route, body, ms = 60_000) {
  const began = performance.now();
  try {
    const res = await fetch(`http://127.0.0.1:${n.port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${n.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* raw says it */ }
    return { status: res.status, ok: res.ok && res.status !== 207, json, raw, ms: performance.now() - began };
  } catch (e) { return { status: 0, ok: false, json: {}, raw: String(e.message), ms: performance.now() - began }; }
}
async function must(n, method, route, body, ms = 120_000, limit = 240_000) {
  for (const end = Date.now() + limit; ;) {
    const r = await call(n, method, route, body, ms); if (r.ok) return r.json;
    if (Date.now() > end || (r.status >= 400 && r.status < 500 && r.status !== 429 && !r.json.retryable)) throw new Error(`node ${n.n} ${method} ${route.split('/').slice(-2).join('/')}: HTTP ${r.status} ${r.raw.slice(0, 200)}`);
    await sleep(2_000);
  }
}

/** The graph: open to every publisher, known to every node that publishes. */
async function graph() {
  for (const n of Object.values(nodes)) {
    const s = await call(n, 'GET', '/api/status'); if (!/31337$/.test(String(s.json.chain?.chainId ?? ''))) throw new Error(`node ${n.n} is not on a test chain`);
    n.peerId = (await must(n, 'GET', '/api/agent/identity')).peerId; n.version = s.json.version;
  }
  const a = nodes[5], address = (await must(a, 'GET', '/api/agent/identity')).agentAddress, id = `${address}/publish-load-${inv}`;
  const made = await must(a, 'POST', '/api/context-graph/create', { id, name: `publish-load-${inv}`, accessPolicy: 0, publishPolicy: 1, register: true }, 180_000);
  if (made.registered !== true) await must(a, 'POST', '/api/context-graph/register', { id, accessPolicy: 0, publishPolicy: 1 }, 180_000);
  for (const n of [6, ...OWN]) for (const end = Date.now() + 180_000; ;) { const r = await call(nodes[n], 'POST', '/api/context-graph/subscribe', { contextGraphId: id }, 120_000); if (r.ok || r.status === 409) break; if (Date.now() > end) throw new Error(`node ${n} could not subscribe: HTTP ${r.status} ${r.raw.slice(0, 200)}`); await sleep(3_000); }
  return id;
}

let counter = 0;
/** One asset as a user publishes it: written, shared, published; after a 500 or 503 again every 3 seconds, five times at most. */
async function publish(cg, n, phase) {
  const i = ++counter, name = `load-${inv}-${i}`, subject = `urn:publish-load:${inv}:${i}`, body = { contextGraphId: cg }, route = (verb) => `/api/knowledge-assets/${name}/${verb}`, codes = [], row = { kind: 'publish', phase, node: n.n, at: Date.now() };
  const quads = Array.from({ length: 60 }, (_, k) => ({ subject: k < 4 ? subject : `${subject}/${k >> 2}`, predicate: `urn:publish-load:p${k & 3}`, object: `"value ${k} of asset ${i}, ${'x'.repeat(40)}"` }));
  try {
    const step = async (verb, payload) => { const began = performance.now(); await must(n, 'POST', route(verb), payload, 120_000, 60_000); return Math.round(performance.now() - began); };
    row.writeMs = await step('wm/write', { ...body, quads }); row.shareMs = await step('swm/share', body);
    const began = performance.now();
    for (row.tries = 1; ; row.tries++) {
      const r = await call(n, 'POST', route('vm/publish'), body, 300_000); if (row.tries === 1) row.firstMs = Math.round(r.ms);
      if (r.json.status === 'confirmed') { row.ok = true; break; }
      codes.push(`${r.status} ${r.json.code ?? r.json.status ?? r.raw.slice(0, 80)}`.trim());
      if (row.tries >= 5 || !(r.status === 500 || r.status === 503)) break;
      await sleep(3_000);
    }
    row.publishMs = Math.round(performance.now() - began);
  } catch (e) { codes.push(String(e.message).slice(0, 200)); }
  appendFileSync(file, `${JSON.stringify({ ...row, ok: row.ok === true, codes })}\n`); return row.ok === true;
}
const busy = () => cpus().reduce((sum, { times: t }) => ({ all: sum.all + t.user + t.nice + t.sys + t.idle + t.irq, idle: sum.idle + t.idle }), { all: 0, idle: 0 });
async function phase(cg, name, seconds, publishers) {
  const from = Date.now(), end = from + seconds * 1000, before = busy(); let good = 0, bad = 0;
  await Promise.all(publishers.flatMap(([n, parallel]) => Array.from({ length: parallel }, async () => { while (Date.now() < end) { if (await publish(cg, nodes[n], name)) good++; else { bad++; await sleep(1_000); } } })));
  const after = busy(), row = { name, from, end, drained: Date.now(), good, bad, processorsBusy: Math.round(100 * (1 - (after.idle - before.idle) / (after.all - before.all))) };
  say(`${name}: ${good} published, ${bad} not, ${Math.round((row.drained - end) / 1000)} s until the last one was done, processors ${row.processorsBusy}% busy`); return row;
}

/** Everything about each phase, value by value. */
function numbers() {
  const { phases, peers, notes } = JSON.parse(readFileSync(phasesFile, 'utf8')), publishes = lines(file), nodeOf = new Map(Object.entries(peers).map(([n, id]) => [String(id).slice(-8), Number(n)]));
  const traces = Object.fromEntries(ALL.map((n) => [n, lines(join(devnet, `node${n}`, 'load-trace.jsonl'))]));
  const queue = Object.fromEntries(ALL.map((n) => { const dir = join(devnet, `node${n}`); return [n, readdirSync(dir).filter((f) => /^daemon\.log(\.\d+)?$/.test(f)).flatMap((f) => readFileSync(join(dir, f), 'utf8').split('\n')).filter((l) => l.includes('async_admission_usage interval_s=')).map((l) => ({ at: Date.parse(l.slice(0, 19).replace(' ', 'T')), l })).sort((x, y) => x.at - y.at)]; }));
  const count = (list) => list.reduce((all, key) => ({ ...all, [key]: (all[key] ?? 0) + 1 }), {});
  return { notes, phases: phases.map((p) => {
    const within = (at) => at >= p.from && at <= p.drained, mine = publishes.filter((r) => r.phase === p.name), result = { ...p, own: {}, others: {}, confirm: {}, answer: {}, rounds: {}, queue: {} };
    for (const n of [...OWN, ...EDGES]) { const r = mine.filter((x) => x.node === n); if (r.length) result[OWN.includes(n) ? 'own' : 'others'][n] = { publishMs: r.filter((x) => x.ok).map((x) => x.publishMs), shareMs: r.filter((x) => x.shareMs !== undefined).map((x) => x.shareMs), writeMs: r.filter((x) => x.writeMs !== undefined).map((x) => x.writeMs), again: r.filter((x) => x.tries > 1).length, failed: r.filter((x) => !x.ok).length, codes: count(r.flatMap((x) => x.codes)) }; }
    for (const n of CORES) {
      // A Core's work for others, from the request to its answer. Its own publishes also ask itself: those are left out.
      const r = traces[n].filter((x) => x.kind === 'confirm' && x.whose === 'remote' && within(x.at));
      result.confirm[n] = { ms: r.filter((x) => x.outcome === 'confirmed').map((x) => x.ms), declinedMs: r.filter((x) => x.outcome === 'declined').map((x) => x.ms), failed: r.filter((x) => x.outcome === 'failed').length, why: count(r.filter((x) => x.outcome !== 'confirmed').map((x) => x.code ?? '?')) };
      // The same as its askers saw it. "Not needed any more": three others had answered before.
      const a = EDGES.flatMap((e) => traces[e]).filter((x) => x.kind === 'answer' && nodeOf.get(x.peer) === n && within(x.at));
      result.answer[n] = { ms: a.filter((x) => x.outcome === 'confirmed').map((x) => x.sinceBegin), outcomes: count(a.map((x) => x.outcome)) };
    }
    for (const n of ALL) {
      const r = traces[n].filter((x) => x.kind === 'round' && within(x.at)); if (r.length) result.rounds[n] = { ms: r.filter((x) => x.ok).map((x) => x.ms), failed: r.filter((x) => !x.ok).length };
      const waits = {}, all = queue[n], inside = all.filter((x) => x.at >= p.from + 15_000 && x.at <= p.end + 15_000), rejected = (l) => Object.fromEntries([...(/ store_rejections=(\S+)/.exec(l ?? '')?.[1] ?? '').matchAll(/([^,:]+):(\d+)/g)].map((m) => [m[1], Number(m[2])]));
      for (const { l } of inside) for (const m of (/ store_wait_buckets=(\S+)/.exec(l)?.[1] ?? '').matchAll(/([^,:]+):([^,]+)/g)) for (const b of m[2].matchAll(/(\d+|inf)x(\d+)/g)) { const lane = waits[m[1]] ??= {}; lane[b[1]] = (lane[b[1]] ?? 0) + Number(b[2]); }
      const last = rejected(inside.at(-1)?.l), first = rejected(all.filter((x) => x.at < p.from + 15_000).at(-1)?.l);
      result.queue[n] = { waits, refused: Object.fromEntries(Object.entries(last).map(([k, v]) => [k, v - (first[k] ?? 0)]).filter(([, v]) => v > 0)) };
    }
    return result;
  }) };
}

const phases = [], notes = [], save = () => writeFileSync(phasesFile, JSON.stringify({ phases, notes, peers: Object.fromEntries(Object.values(nodes).map((n) => [n.n, n.peerId])) }));
const cg = await graph(); say(`graph registered, nodes ${[...new Set(Object.values(nodes).map((n) => n.version))].join(', ')}`);
const own = OWN.map((n) => [n, Number(arg('own', 2))]), everyone = [...own, ...EDGES.map((n) => [n, Number(arg('parallel', 8))])], seconds = Number(arg('load', 480));
// Until every publisher has published once: the first one of a node also waits for things that later ones find done.
for (const [n] of everyone) for (let t = 1; !await publish(cg, nodes[n], 'warm-up'); t++) if (t >= 20) throw new Error(`node ${n} cannot publish`); else await sleep(5_000);
phases.push(await phase(cg, 'alone', Number(arg('alone', 120)), own)); save(); await sleep(20_000);
phases.push(await phase(cg, 'usual', seconds, everyone)); save(); await sleep(20_000);
const slow = Number(arg('slow-ms', 40)); let delay = 'NO DELAY';
if (slow > 0) {
  try { delay = execFileSync('bash', [join(here, 'store-delay.sh'), 'on', String(slow)], { encoding: 'utf8' }).trim().split('\n').at(-1); } catch (e) { delay = `NO DELAY: ${e.message}`; }
  say(delay); notes.push(delay);
  if (delay.startsWith('delay on')) { phases.push(await phase(cg, 'slow', seconds, everyone)); save(); }
  execFileSync('bash', [join(here, 'store-delay.sh'), 'off']);
}
await sleep(20_000); save();
const enough = phases.length === (slow > 0 ? 3 : 2) && phases.every((p) => p.good > 0);
console.log(enough ? `RESULT PASS  ${phases.length} phases` : `RESULT FAIL  ${phases.length} phases, ${notes.join('; ')}`); process.exit(enough ? 0 : 1);
