// hub-live.mjs --devnet <.devnet> --tree <tree> [--graphs 12] [--rotations 8] [--expect any]   Local devnet only.
// What do the four Cores answer to short questions (POST /api/query/bounded, two seconds at most, as in
// scripts/lib/qa/hub-rotation-authority.mjs) around a Hub event? Makes public registered graphs on all six nodes, one asset each, waits
// until every Core lists them, asks in rounds, then sends Hub.setContractAddress(Token, same address) again and again and asks as the
// repository's own check does: ten seconds later, every five seconds. Prints the code and the time of every answer that isn't a 200.
// RESULT PASS: every answer that wasn't a 200 was a retryable 503, and at the end each Core answers for every graph.
// --graphs 0 makes no graphs and asks about every registered graph that a Core lists, exactly as the check does: for a network that
// has run other suites before. --rounds N asks N rounds after each event (36 = the check's three minutes). --strict: any answer that
// isn't a 200 fails. Answers slower than a second are printed at once.
import { existsSync, readFileSync } from 'node:fs'; import { join } from 'node:path'; import { createRequire } from 'node:module';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const dir = arg('devnet'), tree = arg('tree'), GRAPHS = Number(arg('graphs', '12')), ROTATIONS = Number(arg('rotations', '8')), ROUNDS = Number(arg('rounds', '6')), STRICT = process.argv.includes('--strict');
const ALL = [1, 2, 3, 4, 5, 6], CORES = [1, 2, 3, 4], T0 = Date.now(), LIMIT = Number(arg('minutes', '28')) * 60_000, run = T0.toString(36);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`;
const tokens = new Set();
const say = (text) => { let t = String(text); for (const k of tokens) t = t.split(k).join('<token>'); console.log(`${secs()}  ${t}`); };
const end = (pass, why) => { say(`RESULT ${pass ? 'PASS' : 'FAIL'}  ${why}`); process.exit(pass ? 0 : 1); };
process.on('uncaughtException', (e) => end(false, `stopped: ${e?.message ?? e}`));
process.on('unhandledRejection', (e) => end(false, `stopped: ${e?.message ?? e}`));
setTimeout(() => end(false, `not done after ${LIMIT / 60_000} minutes`), LIMIT);
if (!dir || !tree) end(false, 'usage: node hub-live.mjs --devnet <.devnet folder> --tree <tree>');

const nodes = Object.fromEntries(ALL.map((n) => {
  const config = JSON.parse(readFileSync(join(dir, `node${n}`, 'config.json'), 'utf8'));
  const token = readFileSync(join(dir, `node${n}`, 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
  tokens.add(token);
  return [n, { token, port: config.apiPort ?? 9200 + n, store: config.store?.backend ?? 'default', rpc: config.chain?.rpcUrl }];
}));
async function call(n, method, route, body, ms = 60_000) {
  try {
    const res = await fetch(`http://127.0.0.1:${nodes[n].port}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${nodes[n].token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw); } catch { json = { text: raw }; }
    return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.message) }; }
}
const good = (r) => r.status >= 200 && r.status < 300, failed = (what, r) => new Error(`${what}: ${r.status} ${r.raw.slice(0, 260)}`);

for (const n of ALL) {
  const r = await call(n, 'GET', '/api/status', undefined, 15_000); if (r.status !== 200) throw failed(`node${n} status`, r);
  if (!String(r.json.chain?.chainId).endsWith(':31337')) end(false, `local devnet only: node${n} is on chain ${r.json.chain?.chainId}`);
  if (n === 1) say(`version ${r.json.version}, commit ${r.json.commit ?? '-'}; ${ALL.map((x) => `node${x} ${nodes[x].store}`).join(', ')}`);
}

// ── Graphs, one asset in each ───────────────────────────────────────────────
const graphs = [];
await Promise.all(ALL.map(async (n) => {
  for (let i = n - 1; i < GRAPHS; i += ALL.length) {
    const id = `hub-${run}-${i}`; let r;
    for (let k = 0; k < 6; k++) { r = await call(n, 'POST', '/api/context-graph/create', { id, name: id, accessPolicy: 0, publishPolicy: 1, register: true }, 150_000); if (good(r) || r.status < 500) break; await sleep(3000); }
    const cg = r.json.created ?? r.json.contextGraphId ?? r.json.id; if (!good(r) || !cg) throw failed(`node${n} create`, r);
    // Six nodes register at once, and the check of a name can be overtaken by another registration: the answer then says to try again.
    for (let k = 1; r.json.registered === false; k++) {
      say(`node${n} ${cg}: not registered at try ${k}: ${String(r.json.registerError ?? r.json.error ?? '').slice(-170)}`); if (k > 10) throw failed(`node${n} register`, r);
      await sleep(2000); const again = await call(n, 'POST', '/api/context-graph/register', { id: cg }, 150_000); r = { ...again, json: { ...again.json, registered: good(again) } };
    }
    graphs.push(cg);
    const share = await call(n, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name: `asset-${i}`, alsoShareSwm: true, quads: [{ subject: `urn:hub:${run}:${i}`, predicate: 'http://schema.org/name', object: `"Asset ${i}"` }] }, 120_000);
    if (!good(share)) { say(`node${n} asset ${i}: ${share.status} ${share.raw.slice(0, 200)}`); continue; }
    const pub = await call(n, 'POST', `/api/knowledge-assets/asset-${i}/vm/publish`, { contextGraphId: cg }, 240_000);
    if (!good(pub)) say(`node${n} publish ${i}: ${pub.status} ${pub.raw.slice(0, 200)}`);
  }
}));
say(`${graphs.length} public graphs on chain, one asset in each`);
await Promise.all(CORES.map(async (n) => { for (const cg of graphs) await call(n, 'POST', '/api/context-graph/subscribe', { contextGraphId: cg }, 60_000); }));

// ── What each Core can be asked about (as captureAuthorityTargets does) ─────
const question = (contextGraphId) => ({ version: 1, contextGraphId, view: 'verifiable-memory', mode: 'complete', maxRows: 1, sparql: 'SELECT (COUNT(*) AS ?n) WHERE { ?s <urn:dkg:hub-rotation-probe:absent> ?o }' });
const ask = async (n, id) => { const t = performance.now(), r = await call(n, 'POST', '/api/query/bounded', question(id), 15_000); return { n, id, ms: performance.now() - t, status: r.status, code: r.json.code ?? '', retryable: r.json.retryable === true, error: String(r.json.error ?? r.raw).slice(0, 90) }; };
const listed = async (n) => { const r = await call(n, 'GET', '/api/context-graph/list', undefined, 20_000); return (r.json.contextGraphs ?? []).filter((g) => /^[1-9]\d*$/.test(String(g.onChainId ?? '')) && g.nameKnown !== false).map((g) => g.id); };
const targets = {};
await Promise.all(CORES.map(async (n) => {
  for (const t = Date.now(); ; await sleep(3000)) { const ids = await listed(n); if (graphs.every((g) => ids.includes(g))) break; if (Date.now() - t > 240_000) throw new Error(`node${n} lists ${ids.length} graphs, not all of them`); }
  targets[n] = [];
  for (const id of new Set(await listed(n))) { let a; for (let k = 0; k < 10; k++) { a = await ask(n, id); if (a.status !== 503) break; await sleep(3000); } if (a.status === 200) targets[n].push(id); else say(`node${n} ${id}: left out, ${a.status} ${a.code}`); }
}));
say(`readable before the first event: ${CORES.map((n) => `node${n} ${targets[n].length}`).join(', ')}`);

// ── Rounds ──────────────────────────────────────────────────────────────────
const all = [], bad = [];
const round = async (label, t0) => {
  const at = Date.now();
  const answers = (await Promise.all(CORES.map(async (n) => { const out = []; for (const id of targets[n]) { const a = await ask(n, id); a.after = t0 ? (Date.now() - t0) / 1000 : null; a.label = label; out.push(a); all.push(a); if (a.ms > 1000) say(`slow: ${a.ms.toFixed(0)} ms  node${n} (${nodes[n].store})  ${label}${t0 ? `, asked ${(a.after - a.ms / 1000).toFixed(1)} s after it` : ''}, question ${out.length} of ${targets[n].length}  ${a.status} ${a.code}  ${id}`); if (a.status !== 200) { bad.push(a); say(`  ${label}: node${n} ${id}: ${a.status} ${a.code || a.error} after ${a.ms.toFixed(0)} ms${t0 ? `, ${a.after.toFixed(1)} s after the event` : ''}`); } } return out; }))).flat();
  return { answers, took: Date.now() - at };
};
const spread = (list) => { const s = list.map((a) => a.ms).sort((x, y) => x - y), q = (p) => s.length ? s[Math.min(s.length - 1, Math.floor(p * s.length))].toFixed(0) : '-'; return `${s.length} answers, half within ${q(0.5)} ms, 95% within ${q(0.95)} ms, longest ${q(1)} ms`; };
for (let i = 0; i < 4; i++) { await round('before any event'); await sleep(5000); }
say(`before any event: ${spread(all)}`);

const { ethers } = createRequire(join(tree, 'packages/chain/package.json'))('ethers');
const rpcUrl = nodes[1].rpc ?? 'http://127.0.0.1:8545'; if (!/^http:\/\/(127\.0\.0\.1|localhost):/.test(rpcUrl)) end(false, 'the chain is not local');
const provider = new ethers.JsonRpcProvider(rpcUrl); if ((await provider.getNetwork()).chainId !== 31337n) end(false, 'not the local chain');
const hubFile = join(dir, 'hardhat', 'hub_address'); if (!existsSync(hubFile)) end(false, 'no Hub address');
const hub = new ethers.Contract(readFileSync(hubFile, 'utf8').trim(), ['function getContractAddress(string) view returns (address)', 'function setContractAddress(string,address)'], await provider.getSigner(0));
const token = await hub.getContractAddress('Token');
for (let r = 1; r <= ROTATIONS; r++) {
  const from = all.length; await (await hub.setContractAddress('Token', token)).wait(); const t0 = Date.now(); await sleep(10_000);
  for (let i = 0; i < ROUNDS; i++) { await round(`event ${r}`, t0); await sleep(5000); }
  const part = all.slice(from), refused = part.filter((a) => a.status !== 200);
  say(`event ${r}: ${spread(part)}; not a 200: ${refused.length}${refused.length ? ` (${[...new Set(refused.map((a) => `node${a.n} ${a.code || a.status}`))].join(', ')})` : ''}`);
}
for (const a of [...all].sort((x, y) => y.ms - x.ms).slice(0, 8)) say(`slowest: ${a.ms.toFixed(0)} ms  node${a.n} (${nodes[a.n].store})  ${a.label}${a.after === null ? '' : `, answered ${a.after.toFixed(1)} s after it`}  ${a.status} ${a.code}`);
let last; for (let i = 0; i < 24; i++) { last = await round('at the end'); if (last.answers.every((a) => a.status === 200)) break; await sleep(5000); }
const codes = {}; for (const a of bad) codes[`${a.status} ${a.code || a.error}`] = (codes[`${a.status} ${a.code || a.error}`] ?? 0) + 1;
say(`all: ${spread(all)}; not a 200: ${bad.length} of ${all.length} ${JSON.stringify(codes)}`);
const wrong = bad.filter((a) => !(a.status === 503 && a.retryable)), lost = last.answers.filter((a) => a.status !== 200);
end(!wrong.length && !lost.length && !(STRICT && bad.length), `${bad.length} of ${all.length} answers were a 503 that says "ask again", ${wrong.length} something else; at the end ${lost.length} graphs stay unreadable`);
