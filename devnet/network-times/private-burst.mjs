#!/usr/bin/env node
// private-burst.mjs: how soon a member of a private graph has the assets that its owner publishes many of at once, right after the member joined and later. Node 22, no packages.
//
//   node private-burst.mjs --a <port>,<home> --b <port>,<home> --out <file.jsonl> [--waits 0,10,20,30,45,60] [--count 30] [--parallel 3] [--minutes 70]
//   node private-burst.mjs result <file.jsonl>        the numbers as JSON, for table.mjs
//
// For every wait: a registers a new private graph, b joins it (open policy, signed request, subscribe, until it is synced),
// the wait passes, and a publishes --count assets, --parallel at a time ("first"). When b has them all, a publishes as many again ("again").
// b is asked every second which of them it has as confirmed. One line per asset and one per series. Runs only on a local test network (chain 31337).
import { appendFileSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

const argv = process.argv.slice(2), arg = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d);
const lines = (file) => readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
if (argv[0] === 'result') { console.log(JSON.stringify({ series: lines(argv[1]).filter((r) => r.kind === 'series') })); process.exit(0); }

const T0 = Date.now(), inv = T0.toString(36), sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const file = resolve(arg('out')), waits = arg('waits', '0,10,20,30,45,60').split(',').map(Number), COUNT = Number(arg('count', 30)), PARALLEL = Number(arg('parallel', 3));
const END = T0 + Number(arg('minutes', 70)) * 60_000, IN_TIME = 600_000;
const record = (kind, fields) => appendFileSync(file, `${JSON.stringify({ at: new Date().toISOString(), kind, ...fields })}\n`);
const say = (t) => console.log(`${((Date.now() - T0) / 1000).toFixed(0).padStart(5)} s  ${String(t).replace(/\b0x[0-9a-f]{40}\b/gi, '<account>').slice(0, 400)}`);
const secs = (ms) => Math.round(ms / 100) / 10;

function node(name) {
  const [port, home] = String(arg(name)).split(',');
  const token = readFileSync(join(resolve(home), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  return { name, port, token };
}
const a = node('a'), b = node('b');
async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${n.port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${n.token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* raw says it */ }
    return { status: res.status, ok: res.ok && res.status !== 207, json, raw };
  } catch (e) { return { status: 0, ok: false, json: {}, raw: String(e.message) }; }
}
async function must(n, method, route, body, ms = 120_000) {
  let r; const end = Date.now() + 180_000;
  for (;;) {
    r = await call(n, method, route, body, ms);
    if (r.ok) return r.json;
    if (!([429, 503].includes(r.status) && r.json.retryable) || Date.now() > end) throw new Error(`${n.name} ${method} ${route.split('/').slice(-2).join('/')}: HTTP ${r.status} ${r.raw.slice(0, 200)}`);
    await sleep(1_000);
  }
}
async function until(ms, ask, every = 1_000) { const end = Date.now() + ms; for (;;) { const v = await ask(); if (v || Date.now() > end) return v; await sleep(every); } }
const graph = (cg, verb) => `/api/context-graph/${encodeURIComponent(cg)}/${verb}`, asset = (name, verb) => `/api/knowledge-assets/${encodeURIComponent(name)}/${verb}`;
const EK = 'urn:private-burst:';

async function join_(cg) {
  const began = Date.now();
  const made = await must(a, 'POST', '/api/context-graph/create', { id: cg, name: cg.split('/').pop(), description: 'burst test', accessPolicy: 1, publishPolicy: 0, allowedAgents: [a.address], participantAgents: [], register: true }, 600_000);
  if (made.registered !== true) throw new Error(`not registered: ${JSON.stringify(made).slice(0, 200)}`);
  await must(a, 'PUT', graph(cg, 'join-policy'), { mode: 'open', maxMembers: 8, maxApprovalsPerHour: 20, acknowledgeOpenEnrollment: true });
  for (const multiaddr of a.multiaddrs.filter((m) => m.startsWith('/ip4/127.0.0.1/tcp/'))) if ((await call(b, 'POST', '/api/connect', { multiaddr })).json.connected) break;
  const asked = Date.now(), { delegation } = await must(b, 'POST', graph(cg, 'sign-join'), {});
  const joined = await must(b, 'POST', graph(cg, 'request-join'), { delegation, curatorPeerId: a.peerId, agentName: 'member' }, 300_000);
  await must(b, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg, includeSharedMemory: true });
  const synced = await until(180_000, async () => ((await call(b, 'GET', '/api/context-graph/subscriptions')).json.subscriptions ?? []).some((s) => s.contextGraphId === cg && s.subscribed && s.synced));
  if (!synced) throw new Error(`the member is not synced (${joined.status})`);
  await must(a, 'PUT', graph(cg, 'join-policy'), { mode: 'manual' });
  if (!await until(120_000, async () => JSON.stringify((await call(a, 'GET', graph(cg, 'participants'))).json).toLowerCase().includes(b.address.toLowerCase()))) throw new Error('the owner does not list the member');
  return { createSeconds: secs(asked - began), joinSeconds: secs(Date.now() - asked) };
}

function quads(run, i) {
  const subject = `${EK}${run}:${i}`, rows = [{ subject, predicate: `${EK}run`, object: `"${run}"` }, { subject, predicate: 'http://schema.org/name', object: `"asset ${i} of ${run}"` }];
  for (let k = 0; k < 28; k++) rows.push({ subject: `${subject}/${k >> 2}`, predicate: `${EK}p${k & 3}`, object: `"value ${k} of asset ${i}, run ${run}, ${'x'.repeat(40)}"` });
  return { subject, rows };
}

/** One burst, and until b has all of it. */
async function series(cg, g, wait, phase) {
  const run = `${inv}-${g}-${phase}`, confirmed = new Map(), seen = new Map(), codes = [];
  let next = 1, publishing = true;
  const publish = async () => {
    for (let i = next++; i <= COUNT; i = next++) {
      const name = `burst-${run}-${i}`, { subject, rows } = quads(run, i), body = { contextGraphId: cg };
      try {
        await must(a, 'POST', asset(name, 'wm/write'), { ...body, quads: rows }); await must(a, 'POST', asset(name, 'swm/share'), body);
        for (let tries = 1; ; tries++) {
          const r = await call(a, 'POST', asset(name, 'vm/publish'), body, 300_000);
          if (r.json.status === 'confirmed') { confirmed.set(subject, Date.now()); break; }
          codes.push(`${r.status} ${r.json.code ?? ''}`.trim());
          if (tries >= 30 || !(r.status === 500 || r.status === 503)) break;
          await sleep(3_000);
        }
      } catch (e) { codes.push(String(e.message).slice(0, 120)); }
    }
  };
  const read = async () => {
    for (;;) {
      const began = Date.now();
      const r = await call(b, 'POST', '/api/query', { contextGraphId: cg, view: 'verifiable-memory', sparql: `SELECT ?s WHERE { ?s <${EK}run> "${run}" }` }, 30_000);
      for (const row of r.json.result?.bindings ?? []) { const s = String(row.s?.value ?? row.s).replace(/^<|>$/g, ''); if (!seen.has(s)) seen.set(s, Date.now()); }
      if (!publishing && [...confirmed.keys()].every((s) => seen.has(s))) return;
      if (!publishing && Date.now() > Math.max(...confirmed.values()) + IN_TIME) return;
      if (Date.now() > END) return;
      await sleep(Math.max(0, 1_000 - (Date.now() - began)));
    }
  };
  const reading = read();
  await Promise.all(Array.from({ length: PARALLEL }, publish)); publishing = false;
  await reading;
  const at = [...confirmed.values()], first = Math.min(...at), last = Math.max(...at), got = [...confirmed.keys()].filter((s) => seen.has(s)), lastSeen = Math.max(...got.map((s) => seen.get(s)));
  for (const [s, t] of confirmed) record('asset', { graph: g, wait, phase, asset: s, confirmedAt: t, seconds: seen.has(s) ? secs(Math.max(0, seen.get(s) - t)) : null });
  const row = { graph: g, wait, phase, published: confirmed.size, missing: confirmed.size - got.length, publishSeconds: secs(last - first), settledSeconds: secs(Math.max(0, lastSeen - last)), totalSeconds: secs(lastSeen - first), meanSeconds: secs(got.reduce((x, s) => x + Math.max(0, seen.get(s) - confirmed.get(s)), 0) / Math.max(1, got.length)), firstAt: first, lastAt: last, codes: codes.slice(0, 5), failures: codes.length };
  record('series', row); say(`graph ${g}, ${wait} s after joining, ${phase}: ${row.published} published in ${row.publishSeconds} s, all there ${row.settledSeconds} s after the last one (mean ${row.meanSeconds} s), missing ${row.missing}${codes.length ? `, answers: ${codes.slice(0, 3).join('; ')}` : ''}`);
}

for (const n of [a, b]) {
  const s = await call(n, 'GET', '/api/status'), who = await call(n, 'GET', '/api/agent/identity');
  if (!/31337$/.test(String(s.json.chain?.chainId ?? ''))) { console.log(`RESULT FAIL  ${n.name} is not on a test chain`); process.exit(1); }
  Object.assign(n, { address: who.json.agentAddress, peerId: who.json.peerId, multiaddrs: s.json.multiaddrs ?? [] }); record('node', { name: n.name, version: s.json.version, commit: s.json.commit });
}
let done = 0;
for (const [g, wait] of waits.entries()) {
  if (Date.now() > END - 5 * 60_000) { say(`no time left for the graph after ${wait} s`); break; }
  const cg = `${a.address}/burst-${inv}-${g}`;
  try {
    const joined = await join_(cg); record('joined', { graph: g, wait, ...joined }); say(`graph ${g}: registered in ${joined.createSeconds} s, joined in ${joined.joinSeconds} s`);
    await sleep(wait * 1000); await series(cg, g, wait, 'first'); await sleep(5_000); await series(cg, g, wait, 'again'); done++;
  } catch (e) { record('note', { graph: g, wait, text: String(e.message).slice(0, 300) }); say(`graph ${g}: ${e.message}`); }
}
console.log(done === waits.length ? `RESULT PASS  ${done} graphs in ${((Date.now() - T0) / 60_000).toFixed(1)} minutes` : `RESULT FAIL  ${done} of ${waits.length} graphs`);
process.exit(done === waits.length ? 0 : 1);
