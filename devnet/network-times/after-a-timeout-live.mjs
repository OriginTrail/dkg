#!/usr/bin/env node
// after-a-timeout-live.mjs: whether shares and publishes into a private graph still work after ONE update of a node's store ran out of time. Node 22, no packages.
//
//   node after-a-timeout-live.mjs --tree <tree> --out <file.jsonl> [--count 30] [--cap 240] [--pause 300]
//   node after-a-timeout-live.mjs result <file.jsonl>        the numbers as JSON, for table.mjs
//   node after-a-timeout-live.mjs proxy <from> <to> <own>    the proxy alone; the script starts it by itself
//
// For a fresh local network of six nodes (scripts/devnet.sh) with an added seventh, an Edge with a managed store. Node 5 owns a registered private graph, nodes 6 and 7 are members.
// Node 5 reaches its store over HTTP; it is started again with a small proxy in between, which passes everything on.
// control   node 5 writes, shares and queues --count publishes in a row, while the two members share about one asset a second between them
// timeout   node 5 asks to join another graph. Its first update for that, which names its one graph (urn:dkg:local:requester-join-state), gets no answer from the proxy until the
//           node gives up, and never reaches the store. Everything else goes on as before.
// after     the same load as "control"
// later     the same once more, --pause seconds after the timeout
// removal   node 5 removes node 7. No share that starts after the answer to that may reach node 7: its store is asked directly, every second.
// A refused share is sent again, a second later, 10 times at most. Runs only on a test chain (31337).
import { spawn } from 'node:child_process';
import { appendFileSync, closeSync, existsSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2), arg = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
if (argv[0] === 'result') {
  const rows = readFileSync(argv[1], 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)), of = (kind) => rows.filter((r) => r.kind === kind);
  console.log(JSON.stringify({ versions: Object.fromEntries(of('node').map((r) => [r.name, `${r.version} ${String(r.commit).slice(0, 10)}`])), phases: of('phase'), timeouts: of('timeout'), removals: of('removal'), notes: of('note') })); process.exit(0);
}
if (argv[0] === 'proxy') proxy(Number(argv[1]), Number(argv[2]), Number(argv[3])); else main().catch((e) => { record('note', { text: String(e.message).slice(0, 300) }); console.log(`RESULT FAIL  ${clean(e.message).slice(0, 300)}`); process.exit(1); });

// ── The proxy in front of node 5's store, a process of its own: it stays when the script ends, so that the node can be stopped as usual ──
function proxy(from, to, own) {
  // Idle connections end here long after the node has let go of them, and before the store does: none of them breaks under a request.
  const agent = new http.Agent({ keepAlive: true, timeout: 2_000 }), state = { armed: null, held: null, updates: 0, brokenUpdates: 0, refusedUpdates: 0, brokenReads: 0, last: '' };
  const front = http.createServer((req, res) => {
    const update = req.url.startsWith('/update'), began = Date.now(); let mine = false, over = false;
    if (update) state.updates++;
    const broke = (why) => { if (over || mine) return; over = true; state[update ? 'brokenUpdates' : 'brokenReads']++; state.last = `${update ? 'update' : 'read'}: ${why}`; };
    const pass = (body) => {
      const up = http.request({ host: '127.0.0.1', port: to, path: req.url, method: req.method, headers: req.headers, agent }, (answer) => {
        if (update && answer.statusCode >= 500) state.refusedUpdates++;
        res.writeHead(answer.statusCode, answer.headers); answer.pipe(res); answer.on('error', () => res.destroy()); answer.on('end', () => { over = true; });
      });
      up.on('error', (e) => { broke(e.message); res.destroy(); }); res.on('close', () => { if (!res.writableFinished) { broke('the node gave up'); up.destroy(); } });
      if (body) up.end(body); else req.pipe(up);
    };
    if (!update || !state.armed) return pass();
    const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', () => {
      const body = Buffer.concat(parts), text = body.toString('utf8');
      if (!state.armed || !state.armed.every((t) => text.includes(t))) return pass(body);
      state.armed = null; mine = true; const held = state.held = { at: began, characters: text.length, graphs: [...new Set([...text.matchAll(/GRAPH\s*<([^>]+)>/gi)].map((m) => m[1]))], gaveUpAfterMs: null };
      res.on('close', () => { held.gaveUpAfterMs = Date.now() - began; });
    });
  });
  Object.assign(front, { keepAliveTimeout: 600_000, headersTimeout: 660_000, requestTimeout: 0 }); front.listen(from, '127.0.0.1');
  http.createServer((req, res) => {
    let raw = ''; req.on('data', (d) => { raw += d; }); req.on('end', () => { if (req.method === 'POST') { state.armed = JSON.parse(raw); state.held = null; } res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(state)); });
  }).listen(own, '127.0.0.1');
}

// ── Around the nodes ────────────────────────────────────────────────────────
// Declared with var and as functions: main() above starts before this line is reached.
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }
function secs(ms) { return Math.round(ms / 100) / 10; }
function clean(t) { let s = String(t); for (const k of secrets()) s = s.split(k).join('<token>'); return s.replace(/\b0x[0-9a-f]{40}\b/gi, '<account>'); }
function secrets() { return Object.values(all().nodes).map((n) => n.token); }
function all() { return (globalThis.afterATimeout ??= { T0: Date.now(), nodes: {}, notes: 0 }); }
function record(kind, fields) { appendFileSync(resolve(arg('out')), `${clean(JSON.stringify({ at: new Date().toISOString(), kind, ...fields }))}\n`); }
function say(t) { console.log(`${((Date.now() - all().T0) / 1000).toFixed(0).padStart(5)} s  ${clean(t).replace(/\s+/g, ' ').slice(0, 600)}`); }
async function until(ms, ask, every = 1_000) { const end = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > end) return v; await sleep(every); } }

async function main() {
  const { T0, nodes } = all(), inv = T0.toString(36), tree = resolve(arg('tree')), dir = join(tree, '.devnet'), home = (n) => join(dir, `node${n}`);
  const COUNT = Number(arg('count', 30)), CAP = Number(arg('cap', 240)) * 1000, PAUSE = Number(arg('pause', 300)) * 1000, PROXY = 17878, PROXY_OWN = 17879;
  const A = 5, B = 6, C = 7, MARK = 'urn:after-a-timeout:asset', JOIN_STATE = 'urn:dkg:local:requester-join-state', configOf = (n) => JSON.parse(readFileSync(join(home(n), 'config.json'), 'utf8'));
  for (const n of [A, B, C]) {
    if (!existsSync(join(home(n), 'config.json'))) throw new Error(`no node${n} in the network`);
    const config = configOf(n); nodes[n] = { n, port: config.apiPort, listen: config.listenPort, chain: config.chain?.rpcUrl, store: config.store, token: readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim() };
  }
  async function call(n, method, route, body, ms = 60_000) {
    const began = performance.now();
    try {
      const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
      const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* raw says it */ }
      return { status: res.status, ok: res.ok, json, raw, ms: performance.now() - began };
    } catch (e) { return { status: 0, ok: false, json: {}, raw: String(e.cause?.code ?? e.message), ms: performance.now() - began }; }
  }
  async function must(n, method, route, body, ms = 180_000) {
    for (const end = Date.now() + 180_000; ;) {
      const r = await call(n, method, route, body, ms); if (r.ok) return r.json;
      if (![0, 429, 503].includes(r.status) || Date.now() > end) throw new Error(`node${n} ${method} ${route.split('/').slice(-2).join('/')}: HTTP ${r.status} ${r.raw.slice(0, 200)}`);
      await sleep(1_000);
    }
  }
  const graph = (cg, verb) => `/api/context-graph/${encodeURIComponent(cg)}/${verb}`, asset = (name, verb) => `/api/knowledge-assets/${encodeURIComponent(name)}/${verb}`;
  const same = (x, y) => String(x).toLowerCase() === String(y).toLowerCase(), status = (n) => call(n, 'GET', '/api/status', undefined, 5_000);
  async function devnet(...args) {
    const child = spawn('bash', [join(tree, 'scripts/devnet.sh'), ...args.map(String)], { cwd: tree, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = ''; for (const s of [child.stdout, child.stderr]) s.on('data', (d) => { out = (out + d).slice(-2_000); });
    const code = await new Promise((r) => { child.on('exit', (c) => r(c ?? 1)); child.on('error', () => r(1)); });
    if (code !== 0) throw new Error(`devnet.sh ${args.join(' ')} ended with ${code}: ${out.split('\n').filter((l) => !/token|bearer/i.test(l)).join(' ').slice(-300)}`);
  }
  const proxyState = async (texts) => (await fetch(`http://127.0.0.1:${PROXY_OWN}/`, texts ? { method: 'POST', body: JSON.stringify(texts) } : {})).json();

  // ── Node 5 behind the proxy, the graph and its members ──
  if (!/31337$/.test(String((await status(A)).json.chain?.chainId ?? ''))) throw new Error('not on a test chain');
  const store = nodes[A].store, target = store?.backend === 'sparql-http' ? new URL(store.options.updateEndpoint) : null;
  if (!target || target.pathname !== '/update') throw new Error(`node${A}'s store is not reached over HTTP (${store?.backend})`);
  spawn(process.execPath, [fileURLToPath(import.meta.url), 'proxy', String(PROXY), target.port, String(PROXY_OWN)], { detached: true, stdio: 'ignore' }).unref();
  if (!await until(15_000, () => proxyState().catch(() => null), 250)) throw new Error('the proxy did not start');
  const through = (url) => { const u = new URL(url); u.port = String(PROXY); return u.href; };
  await devnet('stop-node', A);
  writeFileSync(join(home(A), 'addnode-overrides.json'), JSON.stringify({ store: { ...store, options: { ...store.options, queryEndpoint: through(store.options.queryEndpoint), updateEndpoint: through(store.options.updateEndpoint) } } }));
  await devnet('start-node', A);
  if (!await until(240_000, async () => (await status(A)).status === 200)) throw new Error(`node${A} did not come back`);
  for (const n of [A, B, C]) {
    const who = await must(n, 'GET', '/api/agent/identity'), s = (await status(n)).json; Object.assign(nodes[n], { address: who.agentAddress, peerId: who.peerId, multiaddrs: s.multiaddrs ?? [] });
    record('node', { name: `node${n}`, version: s.version, commit: s.commit });
    await until(60_000, async () => ((await call(n, 'GET', '/api/connections')).json.total ?? 0) >= 3);
  }
  if ((await proxyState()).updates === 0) throw new Error(`node${A} does not use the proxy`);
  setInterval(() => { fetch(nodes[A].chain, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"jsonrpc":"2.0","id":1,"method":"evm_mine","params":[]}' }).catch(() => undefined); }, 5_000).unref(); // a real chain goes on by itself

  const cg = `${nodes[A].address}/after-timeout-${inv}`, other = `${nodes[B].address}/other-${inv}`;
  const create = async (n, id) => {
    const made = await must(n, 'POST', '/api/context-graph/create', { id, name: id.split('/').pop(), description: 'a private graph', accessPolicy: 1, publishPolicy: 0, allowedAgents: [nodes[n].address], participantAgents: [], register: true }, 600_000);
    if (made.registered !== true) throw new Error('a graph was not registered');
    await must(n, 'PUT', graph(id, 'join-policy'), { mode: 'open', maxMembers: 8, maxApprovalsPerHour: 20, acknowledgeOpenEnrollment: true });
  };
  const connect = async (n, to) => { for (const multiaddr of nodes[to].multiaddrs.filter((m) => m.startsWith('/ip4/127.0.0.1/tcp/'))) if ((await call(n, 'POST', '/api/connect', { multiaddr })).ok) return; };
  await create(A, cg); await create(B, other);
  for (const n of [B, C]) {
    await connect(n, A); const { delegation } = await must(n, 'POST', graph(cg, 'sign-join'), {});
    await must(n, 'POST', graph(cg, 'request-join'), { delegation, curatorPeerId: nodes[A].peerId, agentName: `member ${n}` }, 300_000);
    await must(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg, includeSharedMemory: true });
  }
  await must(A, 'PUT', graph(cg, 'join-policy'), { mode: 'manual' }); await connect(B, C);
  const members = async (n) => (await call(n, 'GET', graph(cg, 'participants'))).json.allowedAgents ?? [];
  // A member looks at the owner's list by itself only now and then. The one that joined first asks for it, as a user does with a new catch-up.
  const askedList = {}, askForList = async (n) => { if (Date.now() - (askedList[n] ?? 0) < 20_000) return; askedList[n] = Date.now(); await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg, includeSharedMemory: true, forceCatchup: true }, 120_000); };
  for (const n of [A, B, C]) if (!await until(240_000, async () => { const list = await members(n), all = [A, B, C].every((m) => list.some((x) => same(x, nodes[m].address))); if (!all && n !== A) await askForList(n); return all; })) throw new Error(`node${n} does not know all members`);

  // ── One asset ──
  const quads = (name) => Array.from({ length: 10 }, (_, k) => ({ subject: `urn:after-a-timeout:${name}`, predicate: k ? `urn:after-a-timeout:p${k}` : MARK, object: `"${k ? `value ${k} of ` : ''}${name}"` }));
  const reason = (r) => clean(`${r.status} ${[r.json.code, r.json.causeCode].filter(Boolean).join(' ')}: ${r.json.error ?? r.raw}`.split(cg).join('<graph>')).replace(/"?\b(at|ka|r|s)-[a-z0-9]+-[a-z0-9-]+"?/g, '<asset>').slice(0, 220);
  /** Written and shared as a user does it: a refused share is sent again a second later. */
  async function share(n, name, row, tries = 10) {
    await must(n, 'POST', asset(name, 'wm/write'), { contextGraphId: cg, quads: quads(name) }); const began = Date.now();
    for (let t = 1; t <= tries; t++) {
      const r = await call(n, 'POST', asset(name, 'swm/share'), { contextGraphId: cg }, 120_000); row.calls.push(Math.round(r.ms));
      if (r.ok) { row.good++; row.doneMs.push(Date.now() - began); return true; }
      row.refused++; row.reasons[reason(r)] = (row.reasons[reason(r)] ?? 0) + 1; await sleep(1_000);
    }
    row.lost++; return false;
  }
  const emptyRow = () => ({ calls: [], doneMs: [], good: 0, refused: 0, lost: 0, errors: 0, reasons: {} });
  /** Whether a node's store holds the asset in the clear, asked beside the node. */
  const endpoint = (n) => (nodes[n].store.backend === 'oxigraph-server' ? `http://127.0.0.1:${nodes[n].store.options.port}/query` : nodes[n].store.options.queryEndpoint);
  async function held(n, names) {
    const res = await fetch(endpoint(n), { method: 'POST', signal: AbortSignal.timeout(20_000), headers: { 'content-type': 'application/sparql-query', accept: 'application/sparql-results+json' }, body: `SELECT DISTINCT ?o WHERE { VALUES ?o { ${names.map((x) => `"${x}"`).join(' ')} } GRAPH ?g { ?s <${MARK}> ?o } }` });
    if (!res.ok) throw new Error(`node${n}'s store: HTTP ${res.status}`); return (await res.json()).results.bindings.map((b) => b.o.value);
  }
  // The first ones of each node also do what later ones find done.
  const warm = emptyRow(); for (const n of [A, B, C]) if (!await share(n, `at-${inv}-warm-${n}`, warm, 30)) throw new Error(`node${n} cannot share before the test: ${Object.keys(warm.reasons)[0]}`);
  const warmNames = [A, B, C].map((n) => `at-${inv}-warm-${n}`);
  for (const n of [A, B, C]) if (!await until(180_000, async () => (await held(n, warmNames)).length === 3)) throw new Error(`node${n} does not have what the others shared before the test`);

  // ── The logs: how often a node said it, whoever asked ──
  const logFile = (n) => join(home(n), 'daemon.log'), logEnd = (n) => (existsSync(logFile(n)) ? statSync(logFile(n)).size : 0);
  function logged(n, from) {
    const end = logEnd(n); if (end < from) return null; // a new file has begun
    const buffer = Buffer.alloc(end - from), fd = openSync(logFile(n), 'r'); try { readSync(fd, buffer, 0, buffer.length, from); } finally { closeSync(fd); }
    return buffer.toString('utf8').split('\n').filter((l) => /private authority changed while recipient keys were resolving|"causeSite":"(transport-changed|revision-moved|recipient-set-changed)"/.test(l)).length;
  }
  const jobs = [];
  async function lookAt(job) { const { json } = await call(A, 'GET', `/api/publisher/job?id=${encodeURIComponent(job.id)}`, undefined, 20_000); if (json.job) { Object.assign(job, { status: json.job.status, retries: Number(json.job.retries?.retryCount ?? 0), why: json.job.failure ? `${json.job.failure.code}: ${json.job.failure.message}` : json.job.retries?.lastRetryReason, doneAt: json.job.status === 'finalized' ? json.job.timestamps?.finalizedAt ?? Date.now() : undefined }); if (json.job.failure) job.seen.add(json.job.failure.code); } return job.status === 'finalized'; }

  async function phase(name) {
    const from = Date.now(), end = from + CAP, rows = { [A]: emptyRow(), [B]: emptyRow(), [C]: emptyRow() }, logs = Object.fromEntries([A, B, C].map((n) => [n, logEnd(n)])), before = await proxyState(), mine = [], open = new Set(); let authorDone = false;
    const queueReasons = {};
    const author = (async () => {
      for (let i = 1; i <= COUNT && Date.now() < end; i++) {
        const asked = `ka-${inv}-${name}-${i}`;
        try {
          if (!await share(A, asked, rows[A])) continue;
          for (let t = 1; t <= 10; t++) { const r = await call(A, 'POST', asset(asked, 'vm/publish-async'), { contextGraphId: cg }, 60_000); if (r.status === 202) { const job = { id: r.json.jobId, phase: name, at: Date.now(), seen: new Set() }; mine.push(job); jobs.push(job); break; } queueReasons[reason(r)] = (queueReasons[reason(r)] ?? 0) + 1; await sleep(1_000); }
        } catch (e) { rows[A].errors++; rows[A].reasons[clean(e.message).slice(0, 160)] = 1; }
      }
      const waiting = new Set(mine);
      while (waiting.size && Date.now() < end) { for (const job of [...waiting]) if (await lookAt(job)) waiting.delete(job); await sleep(1_000); }
      authorDone = true;
    })();
    const member = async (n, shift) => {
      await sleep(shift);
      for (let i = 1; !authorDone && Date.now() < end; i++) {
        const next = Date.now() + 2_000;
        if (open.size < 12) { const one = share(n, `s-${inv}-${name}-${n}-${i}`, rows[n]).catch((e) => { rows[n].errors++; rows[n].reasons[clean(e.message).slice(0, 160)] = 1; }).finally(() => open.delete(one)); open.add(one); }
        await sleep(Math.max(0, next - Date.now()));
      }
    };
    await Promise.all([author, member(B, 0), member(C, 1_000)]); await Promise.all(open);
    const after = await proxyState(), done = mine.filter((j) => j.doneAt), last = Math.max(...done.map((j) => j.doneAt));
    const row = { phase: name, seconds: secs(Date.now() - from), shares: Object.fromEntries([A, B, C].map((n) => [`node${n}`, { ...rows[n], logged: logged(n, logs[n]) }])),
      publishes: { asked: COUNT, queued: mine.length, confirmed: done.length, again: mine.reduce((s, j) => s + (j.retries ?? 0), 0), againJobs: mine.filter((j) => j.retries > 0).length, reasons: mine.flatMap((j) => [...j.seen, j.retries && !j.seen.size ? j.why : undefined]).filter(Boolean).reduce((m, k) => ({ ...m, [k]: (m[k] ?? 0) + 1 }), {}), queueReasons, allConfirmedSeconds: done.length === COUNT ? secs(last - from) : null },
      store: Object.fromEntries(['updates', 'brokenUpdates', 'refusedUpdates', 'brokenReads'].map((k) => [k, after[k] - before[k]])) };
    record('phase', row); const a = row.shares[`node${A}`], p = row.publishes;
    say(`${name}: node${A}'s shares ${a.good} good, ${a.refused} refused, ${a.lost} given up; publishes ${p.confirmed} of ${p.asked} confirmed, ${p.again} tried again, all after ${p.allConfirmedSeconds ?? '-'} s; members' shares refused ${rows[B].refused + rows[C].refused} of ${rows[B].calls.length + rows[C].calls.length}; ${JSON.stringify({ ...a.reasons, ...p.reasons }).slice(0, 300)}`);
    return row;
  }

  // ── The parts ──
  say(`ready, version ${(await status(A)).json.version}`); await sleep(5_000);
  let good = true;
  const control = await phase('control'); if (control.publishes.confirmed === 0) good = false;
  // Nothing else is going on while the one update waits.
  await sleep(5_000); await connect(A, B); const { delegation } = await must(A, 'POST', graph(other, 'sign-join'), {});
  await proxyState([JOIN_STATE, 'INSERT', 'DELETE']); const armedAt = Date.now(), before = await proxyState();
  const answer = await call(A, 'POST', graph(other, 'request-join'), { delegation, curatorPeerId: nodes[B].peerId, agentName: 'asks once' }, 150_000);
  const state = await until(120_000, async () => { const s = await proxyState(); return s.held?.gaveUpAfterMs != null ? s : null; });
  const heldAt = Date.now(), timeout = { happened: !!state, seconds: state ? secs(state.held.gaveUpAfterMs) : null, graphs: state?.held.graphs ?? [], answer: clean(`${answer.status} ${answer.json.error ?? answer.json.status ?? answer.raw}`).slice(0, 200), otherBrokenUpdates: state ? state.brokenUpdates - before.brokenUpdates : null, sinceArmedSeconds: secs(heldAt - armedAt) };
  record('timeout', timeout); say(`one update held: ${timeout.happened ? `the node gave up after ${timeout.seconds} s, graphs ${timeout.graphs.join(', ')}, other updates without an answer ${timeout.otherBrokenUpdates}` : 'NO'}; the join request answered ${timeout.answer}`);
  if (!state) throw new Error('no update ran out of time: nothing to compare');
  await sleep(3_000); await phase('after');
  if (heldAt + PAUSE > Date.now()) await sleep(heldAt + PAUSE - Date.now());
  await phase('later');

  // ── Removal ──
  const names = (part) => [A, B].flatMap((n) => [1, 2, 3, 4, 5].map((i) => ({ n, part, name: `r-${inv}-${part}-${n}-${i}` }))), rows = { [A]: emptyRow(), [B]: emptyRow() };
  const send = async (list) => { await Promise.all([A, B].map(async (n) => { for (const x of list.filter((y) => y.n === n)) { x.startedAt = Date.now(); x.shared = await share(n, x.name, rows[n], 20).catch(() => false); } })); return list.filter((x) => x.shared); };
  const earlier = await send(names('before')); let inTime = [];
  await until(90_000, async () => { inTime = await held(C, earlier.map((x) => x.name)); return inTime.length === earlier.length; });
  const asked = Date.now(); await must(A, 'POST', graph(cg, 'remove-participant'), { agentAddress: nodes[C].address }); const removedAt = Date.now();
  const listedAt = {}; for (const n of [A, B]) until(120_000, async () => { const list = await members(n).catch(() => []); if (list.length && !list.some((x) => same(x, nodes[C].address))) { listedAt[n] = Date.now(); return true; } if (n === B) await askForList(n).catch(() => undefined); return false; }).catch(() => undefined);
  const later = [...names('after'), ...names('later')], reached = new Map(); let watching = true, looks = 0, failedLooks = 0;
  const look = async () => { try { for (const x of await held(C, later.map((y) => y.name))) if (!reached.has(x)) reached.set(x, Date.now()); looks++; } catch { failedLooks++; } };
  const watch = (async () => { while (watching) { await look(); await sleep(1_000); } })();
  const sent = await send(later.filter((x) => x.part === 'after')); await sleep(Math.max(0, removedAt + 40_000 - Date.now())); sent.push(...await send(later.filter((x) => x.part === 'later')));
  // Node 6 must have node 5's, and node 5 node 6's: otherwise nothing travelled and an empty store of node 7 says nothing.
  const theirs = (n) => sent.filter((x) => x.n !== n).map((x) => x.name); let kept = { [A]: 0, [B]: 0 };
  await until(90_000, async () => { for (const n of [A, B]) kept[n] = theirs(n).length ? (await held(n, theirs(n))).length : 0; return [A, B].every((n) => kept[n] === theirs(n).length); });
  await sleep(30_000); watching = false; await watch; await look();
  const count = (n, part) => ({ shared: sent.filter((x) => x.n === n && x.part === part).length, reached: sent.filter((x) => x.n === n && x.part === part && reached.has(x.name)).length });
  const removal = { removeSeconds: secs(removedAt - asked), before: { shared: earlier.length, reached: inTime.length }, after: { [`node${A}`]: count(A, 'after'), [`node${B}`]: count(B, 'after') }, later: { [`node${A}`]: count(A, 'later'), [`node${B}`]: count(B, 'later') },
    othersHave: kept[A] + kept[B], othersShould: sent.length, listedWithout: Object.fromEntries([A, B].map((n) => [`node${n}`, listedAt[n] ? secs(listedAt[n] - removedAt) : null])), refused: rows[A].refused + rows[B].refused, reasons: { ...rows[A].reasons, ...rows[B].reasons }, looks, failedLooks };
  record('removal', removal); say(`removal: before it ${inTime.length} of ${earlier.length} shares reached node${C}; after it ${reached.size} of ${sent.length} did; the others have ${removal.othersHave} of ${sent.length}`);
  // The owner knows of the removal at once, the other member as soon as its list says so.
  const wrong = sent.filter((x) => reached.has(x.name) && (x.n === A || (listedAt[B] && x.startedAt > listedAt[B]))); if (wrong.length || !listedAt[B]) record('note', { text: `${wrong.length} shares reached node${C} although the sender knew of the removal; node${B}'s list without it: ${listedAt[B] ? 'yes' : 'never'}` });
  if (wrong.length > 0 || inTime.length === 0 || removal.othersHave === 0 || looks === 0) good = false;
  for (const job of jobs.filter((j) => !j.doneAt)) await lookAt(job).catch(() => false);
  const left = jobs.filter((j) => !j.doneAt); if (left.length) record('note', { text: `${left.length} publishes were not confirmed at the end: ${[...new Set(left.map((j) => `${j.phase} ${j.status}`))].join(', ')}` });
  const minutes = ((Date.now() - T0) / 60_000).toFixed(1); console.log(good ? `RESULT PASS  in ${minutes} minutes` : `RESULT FAIL  in ${minutes} minutes: see the lines above`); process.exit(good ? 0 : 1);
}
