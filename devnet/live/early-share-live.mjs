// early-share-live.mjs --devnet <.devnet>   Local devnet only (#1205): does a member miss what the owner shares right after the member joins, before the two nodes gossip about the graph?
// Node 5 (Edge) owns a new private graph in every round; node 6 (Edge) and node 3 (Core, Blazegraph) join it. The owner shares 0, 2 and 6 seconds after the members START to subscribe.
// Nothing is restarted. A share counts as missed when it isn't there after 8 minutes. A second share follows once the first one has arrived or is given up.
import { readFileSync } from 'node:fs'; import { join } from 'node:path';
const arg = (n) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? undefined : process.argv[i + 1]; };
const dir = arg('devnet'), OWNER = 5, MEMBERS = [6, 3], MARK = 'urn:early-share:marker', run = Date.now().toString(36), WAIT = 480_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), home = (n) => join(dir, `node${n}`), s = (ms) => (ms === null ? 'never' : `${(ms / 1000).toFixed(1)} s`), enc = encodeURIComponent;
const admin = (n) => readFileSync(join(home(n), 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim();
const agent = (n) => Object.values(JSON.parse(readFileSync(join(home(n), 'agent-keystore.json'), 'utf8'))).find((r) => typeof r?.authToken === 'string').authToken;
async function call(n, method, route, body, { token = admin(n), ms = 60_000 } = {}) {
  try {
    const res = await fetch(`http://127.0.0.1:${9200 + n}${route}`, { method, signal: AbortSignal.timeout(ms), headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) });
    const raw = await res.text(); let json = {}; try { json = JSON.parse(raw); } catch { json = { text: raw }; } return { status: res.status, json, raw };
  } catch (e) { return { status: 0, json: {}, raw: String(e.message) }; }
}
const until = async (check, ms, every = 1000) => { const t0 = Date.now(); for (;;) { const v = await check(); if (v || Date.now() - t0 > ms) return v; await sleep(every); } };
const st = (await call(OWNER, 'GET', '/api/status')).json; if (!String(st.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only, not ${st.chain?.chainId}`);
const who = {}; for (const n of [OWNER, ...MEMBERS]) who[n] = (await call(n, 'GET', '/api/agent/identity')).json;
console.log(`version ${st.version}, commit ${st.commit ?? '-'}; owner node${OWNER}, members ${MEMBERS.map((n) => `node${n}`).join(' and ')}`);
const ownerAddress = readFileSync(join(home(OWNER), 'multiaddr'), 'utf8').trim(); let missed = 0, late = 0;
for (const delay of [0, 2000, 6000, 0, 2000]) {
  const cg = `${who[OWNER].agentAddress}/early-${run}-${Math.random().toString(36).slice(2, 7)}`;
  const made = await call(OWNER, 'POST', '/api/context-graph/create', { id: cg, name: 'early share', accessPolicy: 1, publishPolicy: 0, register: true, allowedAgents: [OWNER, ...MEMBERS].map((n) => who[n].agentAddress) }, { ms: 180_000, token: agent(OWNER) });
  if (made.json.created !== cg) { console.log(`graph: ${made.status} ${made.raw.slice(0, 300)}`); process.exit(2); }
  for (const n of MEMBERS) {
    const token = agent(n); await call(n, 'POST', '/api/connect', { multiaddr: ownerAddress });
    const signed = await call(n, 'POST', `/api/context-graph/${enc(cg)}/sign-join`, {}, { token }); let last;
    const joined = await until(async () => { last = await call(n, 'POST', `/api/context-graph/${enc(cg)}/request-join`, { delegation: signed.json.delegation, curatorPeerId: who[OWNER].peerId, agentName: `node${n}` }, { token, ms: 90_000 }); return last.status < 300; }, 120_000, 3000);
    if (!joined) { console.log(`node${n} did not join: ${last.status} ${last.raw.slice(0, 300)}`); process.exit(2); }
  }
  const t0 = Date.now(), subs = MEMBERS.map((n) => call(n, 'POST', '/api/subscribe', { contextGraphId: cg, includeSharedMemory: true }, { token: agent(n), ms: 180_000 }).then((r) => ({ n, status: r.status, ms: Date.now() - t0 })));
  await sleep(delay);
  const share = async (name) => {
    let r = await call(OWNER, 'POST', '/api/knowledge-assets', { contextGraphId: cg, name, quads: [{ subject: `urn:early-share:${run}:${name}`, predicate: MARK, object: `"${name}"` }], alsoShareSwm: true }, { token: agent(OWNER), ms: 120_000 });
    for (let i = 0; i < 60 && (r.status === 207 || (r.status === 503 && r.json.retryable)); i++) { await sleep(1000); r = await call(OWNER, 'POST', `/api/knowledge-assets/${enc(name)}/swm/share`, { contextGraphId: cg }, { token: agent(OWNER), ms: 120_000 }); }
    if (r.status >= 300 || r.status < 200) throw new Error(`share ${name}: ${r.status} ${r.raw.slice(0, 300)}`); return Date.now();
  };
  const arrives = (n, name, from) => until(async () => { const q = await call(n, 'POST', '/api/query', { contextGraphId: cg, view: 'shared-working-memory', sparql: `SELECT ?o WHERE { <urn:early-share:${run}:${name}> <${MARK}> ?o }` }, { token: agent(n), ms: 20_000 }); return (q.json?.result?.bindings ?? []).length > 0 ? Date.now() - from : 0; }, WAIT, 400).then((v) => v || null);
  const first = `first-${delay}-${cg.slice(-5)}`, at = await share(first), took = await Promise.all(MEMBERS.map((n) => arrives(n, first, at))), sub = await Promise.all(subs);
  const second = `second-${delay}-${cg.slice(-5)}`, at2 = await share(second), took2 = await Promise.all(MEMBERS.map((n) => arrives(n, second, at2)));
  missed += [...took, ...took2].filter((x) => x === null).length; late += took.filter((x) => x !== null && x > 60_000).length;
  console.log(`share started ${s(delay)} after the members began to subscribe, done after ${s(at - t0)} (subscribed: ${sub.map((x) => `node${x.n} ${x.status} at ${s(x.ms)}`).join(', ')}): first share arrives ${MEMBERS.map((n, i) => `node${n} ${s(took[i])}`).join(', ')}; next share ${MEMBERS.map((n, i) => `node${n} ${s(took2[i])}`).join(', ')}`);
}
console.log(missed ? `FAIL  ${missed} share(s) never arrived` : `PASS  every share arrived without a restart${late ? `, ${late} later than a minute` : ''}`); process.exit(missed ? 1 : 0);
