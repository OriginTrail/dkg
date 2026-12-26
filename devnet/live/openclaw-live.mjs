// openclaw-live.mjs --devnet <.devnet> --tree <tree> --openclaw <folder with node_modules/openclaw> --node24 <node binary> [--node 5] [--old-adapter <folder>] [--out <folder for logs>]
// Local devnet only: our OpenClaw adapter in a real OpenClaw gateway, beside a node of the devnet. Instead of a model OpenClaw talks to a stand-in on 127.0.0.1 (openclaw-standin.mjs)
// that follows a plan, so this script reads which tools OpenClaw offered, what the prompt held and what each tool returned. OpenClaw's home is a temporary folder.
//   Step 1  exactly what `dkg openclaw setup` writes: the bridge, the node's own chat (send and stream, stored where it was), and which of the adapter's tools and hooks OpenClaw takes.
//   Step 2  a copy of the adapter whose manifest lists its tools (contracts.tools), with the permission for the two hooks that read conversations:
//           a. two agents that the operator allowed (auth.operatorAgentAddresses) and that sign their chat requests: separate transcripts and stored chats, and nothing of the other's in the recall, memory_search, dkg_query, dkg_query_catalog_run
//              before that: an agent's token, a signature of an agent that isn't on the list and one of an unknown key are refused, and nothing reaches the model
//           b. the hook before_tool_call: name of the tool and session of the call; a chat over OpenClaw's own HTTP endpoint (no agent of ours) can still use memory_search
//           c. both chats at the same time   d. a sub-agent started from an agent's chat: its session and whose memory it reads (only told)
//           e. over the gateway: 409 SCOPED_CHAT_REQUIRES_BRIDGE   f. gateway stopped: 503 BRIDGE_OFFLINE; started again: it works
//              both for the signed requests of an allowed agent, too
//           g. one run at a time (maxConcurrent 1): each of three chats waits behind another one
//   With --old-adapter instead: that adapter with today's node. 409 SCOPED_CHAT_REQUIRES_ADAPTER_UPDATE for an allowed agent, the node's own token works, also our MCP server in OpenClaw's own settings; after the update the agent's chat works.
// The keys of the agents exist only in this script. Their addresses go into the node's config.json, and the node is started again with <tree>/scripts/devnet.sh restart-node, because it reads the list at its start. At the end the list is taken out of the file again.
// The secret values are never part of a question, so a value in an answer was read from memory. Results: ok / WRONG / NOT TESTED / told. Exit 0, 1 (something is wrong), 2 (nothing wrong, but something not tested).
import { spawn } from 'node:child_process'; import { randomBytes } from 'node:crypto';
import { copyFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'; import { createRequire } from 'node:module'; import { tmpdir } from 'node:os'; import { dirname, join, resolve } from 'node:path'; import { pathToFileURL } from 'node:url';
import { StandIn } from './openclaw-standin.mjs';

const arg = (n, d) => { const i = process.argv.indexOf(`--${n}`); return i < 0 ? d : process.argv[i + 1]; };
const dir = resolve(arg('devnet', '.devnet')), tree = resolve(arg('tree', '.')), NODE = Number(arg('node', '5')), clawDir = resolve(arg('openclaw', '.openclaw')), node24 = arg('node24', process.execPath);
const oldAdapter = arg('old-adapter') && resolve(arg('old-adapter')), out = arg('out') && resolve(arg('out')), T0 = Date.now(), LIMIT = 40 * 60_000, GATEWAY = 19789, BRIDGE = 19211;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms)), secs = () => `${((Date.now() - T0) / 1000).toFixed(0).padStart(4)} s`, rnd = (n = 5) => randomBytes(n).toString('hex');
const secrets = new Set(), clean = (text) => { let t = String(text); for (const k of secrets) t = t.split(k).join('<secret>'); return t; };
const say = (text) => console.log(`${secs()}  ${clean(text)}`), brief = (v, n = 260) => clean(String(typeof v === 'string' ? v : JSON.stringify(v))).replace(/\s+/g, ' ').slice(0, n);
const wrong = [], untested = []; let checks = 0, ending = false;
function check(ok, label, came, why) { checks++; say(`${ok ? 'ok   ' : 'WRONG'}  ${label}${came === undefined ? '' : ` | came: ${brief(came)}`}`); if (!ok) { wrong.push(label); if (why !== undefined) say(`         ${brief(why, 900)}`); } return ok; }
const skip = (label, why) => { untested.push(label); say(`NOT TESTED  ${label} | ${brief(why, 700)}`); };
const told = (label, what) => say(`told   ${label} | ${brief(what, 900)}`);
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8')), writeJson = (file, v) => writeFileSync(file, `${JSON.stringify(v, null, 2)}\n`);
async function until(ms, look, every = 1000) { const last = Date.now() + ms; for (;;) { const seen = await look(); if (seen || Date.now() > last) return seen; await sleep(every); } }

// ── Ending ──────────────────────────────────────────────────────────────────
const model = new StandIn(); let home, child = null, copy, keptConfig, authBefore;
async function end(code, why) {
  if (ending) return; ending = true; setTimeout(() => process.exit(1), 90_000).unref();
  await stopGateway().catch(() => {}); model.stop(); keepLogs();
  if (keptConfig && existsSync(keptConfig.backup)) { try { const now = readJson(keptConfig.file); delete now.localAgentIntegrations?.openclaw; writeJson(keptConfig.file, now); } catch { /* the node keeps its file */ } }
  if (authBefore) try { const file = join(nodeHome, 'config.json'), now = readJson(file); if (authBefore.auth === undefined) delete now.auth; else now.auth = authBefore.auth; writeJson(file, now); } catch { /* the node keeps its file */ }
  for (const d of [copy, home]) if (d) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 300 });
  say(`RESULT ${code === 0 ? 'PASS' : code === 2 ? 'NOT TESTED' : 'FAIL'}  ${brief(why, 900)}`); process.exit(code);
}
for (const e of ['uncaughtException', 'unhandledRejection']) process.on(e, (err) => { console.log(clean(err?.stack ?? err)); end(1, `stopped: ${err?.message ?? err}`); });
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.on(signal, () => end(1, `stopped by ${signal}`));
setTimeout(() => end(1, `not done after ${LIMIT / 60_000} minutes`), LIMIT).unref();

// ── The node ────────────────────────────────────────────────────────────────
const nodeHome = join(dir, `node${NODE}`); let api; const who = {}; // node: { token, address }; a, b (allowed by the operator), c (registered, not allowed): also a client that signs with the agent's own key; d: only a client, the node doesn't know its key
async function http(url, { method = 'GET', headers = {}, body, ms = 60_000 } = {}) {
  try {
    return await answer(await fetch(url, { method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(ms) }));
  } catch (e) { return noAnswer(e); }
}
async function answer(res) { const raw = await res.text(); let json = {}; try { json = JSON.parse(raw) ?? {}; } catch { /* not JSON */ } return { status: res.status, json, raw }; }
const noAnswer = (e) => ({ status: 0, json: {}, raw: String(e.cause?.code ?? e.message) });
const call = (name, method, route, body, ms) => http(`${api}${route}`, { method, body, ms, headers: { authorization: `Bearer ${who[name].token}` } });
/** The same call, signed with the agent's own key by the client that our package has for it. */
async function signed(name, method, route, body, ms = 60_000) { try { return await answer(await who[name].client.request(route, { method, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(ms) })); } catch (e) { return noAnswer(e); } }
const writtenBy = new Map(); // the mark in each message -> who wrote it
const chat = (name, text, more = {}, route = 'send') => (writtenBy.set(/script#(t\w+)/.exec(text)?.[1], name), (name === 'node' ? call : signed)(name, 'POST', `/api/openclaw-channel/${route}`, { text, correlationId: `live-${rnd()}`, ...more }, 240_000));
/** The texts our adapter's recall put into a request to the model. */
const snippets = (q) => (q?.messages ?? []).flatMap((m) => [...m.text.matchAll(/<recalled-memory data-source="dkg-auto-recall">[\s\S]*?<\/recalled-memory>/g)]).flatMap(([block]) => [...block.matchAll(/<snippet [^>]*>([\s\S]*?)<\/snippet>/g)].map((x) => x[1]));
/** The sessions of this caller's memory that hold the text. */
async function storedIn(name, needle, by = call) { const r = await by(name, 'GET', '/api/memory/sessions?limit=50'); if (r.status !== 200) return { failed: `HTTP ${r.status} ${brief(r.raw)}` }; return (r.json.sessions ?? []).filter((s) => JSON.stringify(s.messages ?? []).includes(needle)).map((s) => s.session); }
const waitStored = async (name, needle, ms = 45_000) => (await until(ms, async () => { const s = await storedIn(name, needle); return Array.isArray(s) && s.length ? s : null; }, 1500)) ?? storedIn(name, needle);

// ── OpenClaw ────────────────────────────────────────────────────────────────
const claw = join(clawDir, 'node_modules/openclaw'), gatewayToken = rnd(20); secrets.add(gatewayToken); const logs = [];
const clawEnv = () => ({ PATH: `${dirname(node24)}:${process.env.PATH}`, HOME: home, DKG_HOME: nodeHome, LANG: 'C.UTF-8', NO_COLOR: '1', LIVE_PROBE_FILE: join(home, 'probe.jsonl') });
const configFile = () => join(home, '.openclaw/openclaw.json');
const editConfig = (change) => { const c = readJson(configFile()); change(c); writeJson(configFile(), c); };
function run(command, args, env, ms, name) {
  return new Promise((done) => {
    const p = spawn(command, args, { cwd: home, env, stdio: ['ignore', 'pipe', 'pipe'], detached: true }); let text = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text += d; });
    const timer = setTimeout(() => { text += `\n(stopped after ${ms / 1000} s)`; try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } }, ms);
    p.on('error', (e) => { text += e.message; }); p.on('close', (code) => { clearTimeout(timer); if (out) { mkdirSync(out, { recursive: true }); writeFileSync(join(out, `${name}.log`), clean(text)); } done({ code, text }); });
  });
}
const openclaw = (args, ms, name) => run(node24, [join(claw, 'openclaw.mjs'), ...args], clawEnv(), ms, name);
async function startGateway(name) {
  const failed = () => /Gateway failed to start: .*/.exec(readFileSync(file, 'utf8'))?.[0];
  const file = join(home, `gateway-${name}.log`), fd = openSync(file, 'a'); logs.push(file);
  const p = child = spawn(node24, [join(claw, 'openclaw.mjs'), 'gateway', 'run', '--port', String(GATEWAY), '--verbose'], { cwd: home, env: clawEnv(), stdio: ['ignore', fd, fd], detached: true }); p.on('exit', (code, signal) => { p.over = signal ?? code; });
  // OpenClaw opens its port long before it has loaded its plugins, and its first start creates databases: a message in that second makes it stop. So: its own line at the end of the start, then the bridge itself.
  const t = Date.now(); let last = 'nothing';
  const up = await until(180_000, async () => { if (p.over !== undefined || failed()) return true; const log = readFileSync(file, 'utf8'); last = /startup phase: runtime\.post-attach [\d.]+ms/.test(log) ? 'started' : 'its start is not finished'; if (last !== 'started') return false; const h = await bridgeHealth(); last = `bridge HTTP ${h.status} ${brief(h.raw, 120)}`; return h.status === 200; });
  if (p.over !== undefined || failed() || !up) throw new Error(`OpenClaw's gateway did not come up (${name}): ${failed() ?? (p.over !== undefined ? `ended with ${p.over}` : last)}; its last lines: ${brief(readFileSync(file, 'utf8').slice(-1500), 1500)}`);
  await sleep(5000);
  // The node must hear of the bridge from the adapter itself.
  const ready = await until(90_000, async () => { const r = await call('node', 'GET', '/api/openclaw-channel/health', undefined, 10_000); last = brief(r.raw); return r.status === 200 && r.json.ok === true && r.json.target === 'bridge'; });
  say(`gateway up (${name}) after ${((Date.now() - t) / 1000).toFixed(0)} s, bridge ${ready ? 'ready' : `NOT ready: ${last}`}`); return { ready, last, file };
}
async function stopGateway() {
  const p = child; child = null; if (!p || p.over !== undefined) return;
  try { process.kill(p.pid, 'SIGTERM'); } catch { /* gone */ }
  const t = Date.now(); if (await until(45_000, () => p.over !== undefined, 300)) say(`gateway ended ${((Date.now() - t) / 1000).toFixed(1)} s after SIGTERM`); else { say('ATTENTION: the gateway did not end within 45 s of SIGTERM'); try { process.kill(-p.pid, 'SIGKILL'); } catch { /* gone */ } await sleep(1000); }
}
function keepLogs() { if (!out || !home) return; mkdirSync(out, { recursive: true }); writeFileSync(join(out, 'model-requests.jsonl'), clean(model.requests.map((q) => JSON.stringify({ at: new Date(q.at).toISOString(), plan: q.plan, offered: q.offered, recalled: snippets(q), messages: q.messages.map((m) => ({ ...m, text: m.role === 'system' ? `${m.text.slice(0, 300)} … ${m.text.slice(-1200)}` : m.text.slice(0, 1500) })) })).join('\n'))); for (const f of [...logs, join(home, 'probe.jsonl')]) if (existsSync(f)) writeFileSync(join(out, f.split('/').at(-1)), clean(readFileSync(f, 'utf8'))); }
const bridgeHealth = (port = BRIDGE) => http(`http://127.0.0.1:${port}/health`, { headers: { 'x-dkg-bridge-token': who.node.token }, ms: 5000 });
/** A chat that isn't ours: OpenClaw's own OpenAI-style endpoint, with a session of its own. */
const otherChat = (text, session = 'other-chat') => http(`http://127.0.0.1:${GATEWAY}/v1/chat/completions`, { method: 'POST', ms: 240_000, headers: { authorization: `Bearer ${gatewayToken}`, 'x-openclaw-session-key': `agent:main:${session}` }, body: { model: 'openclaw', messages: [{ role: 'user', content: text }] } });
const probed = () => { try { return readFileSync(join(home, 'probe.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; } };
const keyOf = (name) => `agent:main:dkg-ui:${who[name].address.toLowerCase()}:owner`;
const ourLines = (file) => [...new Set(readFileSync(file, 'utf8').split('\n').filter((l) => /contracts\.tools|conversation access|typed hook|adapter-openclaw.*(error|warn|block|refus)|dkg.*(could not|failed)/i.test(l)).map((l) => l.replace(/^\S*\d\d:\d\d:\d\d\S*\s*/, '').trim()))];

/** The operator allows these agents: their addresses in the node's config.json, and a new start of the node the way the devnet does it. */
async function allow(agents, config) {
  const file = join(nodeHome, 'config.json'), now = readJson(file), t = Date.now(); authBefore = { auth: now.auth };
  writeJson(file, { ...now, auth: { ...now.auth, operatorAgentAddresses: [...(now.auth?.operatorAgentAddresses ?? []), ...agents.map((n) => who[n].address)] } });
  const p = spawn('bash', [join(tree, 'scripts/devnet.sh'), 'restart-node', String(NODE)], { cwd: tree, detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH}`, DEVNET_DIR: dir, HARDHAT_PORT: new URL(config.chain.rpcUrl).port } });
  let text = ''; for (const s of [p.stdout, p.stderr]) s.on('data', (d) => { text = (text + d).slice(-3000); });
  // 'exit', not 'close': the node that is started here may hold the pipes open.
  const code = await Promise.race([new Promise((r) => { p.on('exit', (c) => r(c ?? 1)); p.on('error', (e) => { text += e.message; r(1); }); }), sleep(400_000).then(() => 'no end after 400 s')]);
  if (code !== 0) throw new Error(`devnet.sh restart-node ${NODE}: ${code}: ${brief(text.slice(-600), 600)}`);
  let last; if (!await until(120_000, async () => { last = await call(agents[0], 'GET', '/api/agent/identity', undefined, 10_000); return last.status === 200; }, 1500)) throw new Error(`node${NODE} does not know its agents after the new start: HTTP ${last.status} ${brief(last.raw)}`);
  say(`node${NODE} started again in ${((Date.now() - t) / 1000).toFixed(0)} s with ${agents.length} agents in auth.operatorAgentAddresses`);
}
async function setUp() {
  const config = readJson(join(nodeHome, 'config.json')); if (new URL(config.chain?.rpcUrl ?? 'http://none').hostname !== '127.0.0.1') throw new Error(`local devnet only: the chain of node${NODE} is not on 127.0.0.1`);
  api = `http://127.0.0.1:${config.apiPort}`; const token = readFileSync(join(nodeHome, 'auth.token'), 'utf8').split('\n').find((l) => l.trim() && !l.startsWith('#')).trim(); secrets.add(token); who.node = { token };
  const status = await call('node', 'GET', '/api/status', undefined, 15_000); if (!String(status.json.chain?.chainId).endsWith(':31337')) throw new Error(`local devnet only: node${NODE} answers HTTP ${status.status}, chain ${status.json.chain?.chainId}`);
  const me = await call('node', 'GET', '/api/agent/identity'); who.node.address = me.json.agentAddress;
  const { createAgentHttpClient } = await import(pathToFileURL(join(tree, 'packages/cli/dist/agent-http-signing.js')).href), { Wallet } = createRequire(join(tree, 'packages/cli/package.json'))('ethers');
  for (const name of ['a', 'b', 'c', 'd']) {
    const key = Wallet.createRandom(); secrets.add(key.privateKey); secrets.add(key.privateKey.slice(2)); const client = createAgentHttpClient({ baseUrl: api, targetPeerId: status.json.peerId, signer: key }); if (name === 'd') { who.d = { client, address: key.address }; continue; }
    // Only the public key goes to the node.
    const r = await call('node', 'POST', '/api/agent/register', { name: `openclaw-live-${name}-${rnd(3)}`, framework: 'OpenClaw', publicKey: key.signingKey.publicKey }); if (r.json.authToken) secrets.add(r.json.authToken);
    if (r.status !== 200 || !r.json.authToken || r.json.agentAddress?.toLowerCase() !== key.address.toLowerCase()) throw new Error(`agent ${name} could not be registered: HTTP ${r.status} ${r.json.error ?? ''}`); who[name] = { token: r.json.authToken, address: r.json.agentAddress, client };
  }
  await allow(['a', 'b'], config);
  home = mkdtempSync(join(tmpdir(), 'openclaw-live-')); const workspace = join(home, '.openclaw/workspace'); mkdirSync(workspace, { recursive: true });
  say(`node${NODE}: version ${status.json.version}, store ${status.json.storeBackend}; OpenClaw ${readJson(join(claw, 'package.json')).version}; node agent ${who.node.address}, agent A ${who.a.address}, agent B ${who.b.address}`);
  const port = await model.start();
  // What a user has after OpenClaw's own setup, with the stand-in as the model. The HTTP endpoint is the other chat. The probe only writes down hook calls.
  writeFileSync(join(home, 'live-probe.ts'), `import { appendFileSync } from "node:fs";
export default { id: "live-probe", name: "Live probe", description: "Writes down hook calls.", register(api) {
  const put = (hook, e, c) => { try { appendFileSync(process.env.LIVE_PROBE_FILE, JSON.stringify({ hook, at: Date.now(), tool: e?.toolName, id: e?.params?.id, session: c?.sessionKey, agent: c?.agentId, trigger: c?.trigger, channel: c?.requester?.channel ?? c?.channelId }) + "\\n"); } catch {} };
  for (const hook of ["before_tool_call", "before_prompt_build"]) api.on(hook, (e, c) => { put(hook, e, c); });
} };\n`);
  writeJson(configFile(), {
    gateway: { mode: 'local', port: GATEWAY, bind: 'loopback', auth: { mode: 'token', token: gatewayToken }, http: { endpoints: { chatCompletions: { enabled: true } } } },
    models: { mode: 'merge', providers: { standin: { baseUrl: `http://127.0.0.1:${port}/v1`, apiKey: 'none', api: 'openai-completions', models: [{ id: 'script', name: 'Script', reasoning: false, input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 200000, maxTokens: 8000 }] } } },
    agents: { defaults: { workspace, skipBootstrap: true, model: { primary: 'standin/script' } } },
    plugins: { load: { paths: [join(home, 'live-probe.ts')] }, allow: ['live-probe'], entries: { 'live-probe': { enabled: true, hooks: { allowConversationAccess: true } } } },
  });
  // The documented way. It also merges the node's config.json: this node runs on a devnet, so its file is put back.
  keptConfig = { file: join(nodeHome, 'config.json'), backup: join(home, 'node-config.json') }; copyFileSync(keptConfig.file, keptConfig.backup);
  const setup = await run(process.execPath, [join(tree, 'packages/cli/dist/cli.js'), 'openclaw', 'setup', '--port', String(config.apiPort), '--no-start', '--no-fund', '--no-verify'], { ...clawEnv(), PATH: process.env.PATH }, 180_000, 'setup');
  copyFileSync(keptConfig.backup, keptConfig.file); if (setup.code !== 0) throw new Error(`dkg openclaw setup ended with ${setup.code}: ${brief(setup.text.slice(-1200), 1200)}`);
  const made = readJson(configFile()), entry = made.plugins.entries['adapter-openclaw'];
  told('what `dkg openclaw setup` wrote', { load: made.plugins.load.paths.map((p) => p.replace(tree, '.').replace(home, '~')), slots: made.plugins.slots, tools: { ...made.tools }, channel: made.channels, 'entry.hooks': entry?.hooks ?? 'none' });
  if (!entry) throw new Error('setup wrote no plugins.entries.adapter-openclaw');
  // 9201, the usual port of the bridge, is node1's API here.
  editConfig((c) => { c.plugins.entries['adapter-openclaw'].config.channel.port = BRIDGE; if (c.channels?.['dkg-ui']) c.channels['dkg-ui'].port = BRIDGE; });
  const valid = await openclaw(['config', 'validate'], 120_000, 'config-validate'); told('openclaw config validate', `exit ${valid.code}: ${valid.text.slice(-600)}`);
}

// ── What a chat did ─────────────────────────────────────────────────────────
const TOPIC = 'harbourlantern', WORDS = ['tidewater', 'copperkettle', 'mossgarden', 'silverfern', 'windowbell'], values = { node: `VN${rnd()}`, a: `VA${rnd()}`, b: `VB${rnd()}`, other: `VO${rnd()}` };
const names = { node: "the node's own chat", a: 'agent A', b: 'agent B', other: 'a chat outside our channel' };
const remember = (name, plan) => `Please keep this: the ${TOPIC} value is ${values[name]} (${WORDS.join(', ')}). ${plan.mark}`;
const others = (name) => Object.keys(values).filter((k) => k !== name && k !== 'other').map((k) => [k, values[k]]);
const wm = (more = {}) => ({ sparql: `SELECT ?t WHERE { ?m <http://schema.org/text> ?t . FILTER(CONTAINS(STR(?t), "${TOPIC} value is")) } LIMIT 50`, context_graph_id: 'agent-context', view: 'working-memory', ...more });
const search = () => ({ tool: 'memory_search', args: { query: TOPIC, limit: 100 } });
const said = (r) => `HTTP ${r.status} ${brief(r.json.text ?? r.raw, 160)}`;
/** The value of `name` is in the text and nobody else's of the three. */
function own(name, text, label) {
  const foreign = others(name).filter(([, v]) => String(text).includes(v)).map(([k]) => names[k]), has = String(text ?? '').includes(values[name]);
  check(foreign.length === 0, `${label}: nothing of the others`, foreign.length ? `holds the value of ${foreign.join(' and ')}` : 'nothing', text);
  return check(has, `${label}: its own is found`, has ? 'found' : 'missing', text ?? 'no result');
}
async function ask(name, steps, options = {}) {
  const plan = model.plan(steps), from = probed().length, r = await (name === 'other' ? otherChat(plan.mark, options.session) : chat(name, `${options.text ?? 'Please run'} ${plan.mark}`, options.more, options.route));
  return { plan, reply: r, hooks: probed().slice(from), ok: r.status === 200 && plan.over };
}
const missing = (asked, what) => asked.ok && !asked.plan.notOffered.length ? null : `${what}: ${asked.plan.notOffered.length ? `not offered to the model: ${asked.plan.notOffered.join(', ')}` : `the plan did not finish: ${said(asked.reply)}, ${asked.plan.requests.length} request(s) to the model, ${asked.plan.results.length} result(s)`}`;

async function nodeChat(label) {
  const plan = model.plan([]), r = await chat('node', remember('node', plan)); check(r.status === 200 && String(r.json.text).includes(plan.id), `${label}: the node's own token gets the reply`, said(r));
  const s = await waitStored('node', values.node); check(Array.isArray(s) && s.length === 1 && s[0] === 'openclaw:dkg-ui', `${label}: the turn is stored in the node's session openclaw:dkg-ui`, s);
  const streamed = model.plan([]), res = await chat('node', `And over the stream: ${streamed.mark}`, {}, 'stream'); check(res.status === 200 && /"type":"final"/.test(res.raw) && res.raw.includes(`plan ${streamed.id}`), `${label}: the same over the stream`, `HTTP ${res.status} ${brief(res.raw)}`);
  const st = await waitStored('node', streamed.mark); check(Array.isArray(st) && st[0] === 'openclaw:dkg-ui', `${label}: the streamed turn is stored there, too`, st);
  const issue = model.plan([]), one = await chat('node', `Reply: bridge ready. ${issue.mark}`, { identity: 'dkg-ui-health' }); check(one.status === 200 && String(one.json.text).includes(issue.id), `${label}: a caller with another name gets the text, too (issue 998)`, said(one));
}

// ── Step 1 ──────────────────────────────────────────────────────────────────
async function adapterTools() { const m = await import(pathToFileURL(join(tree, 'packages/adapter-openclaw/dist/index.js')).href); return new m.DkgNodePlugin({}).tools().map((t) => t.name); }
async function stepOne(tools) {
  say('── Step 1: as `dkg openclaw setup` writes it'); const g = await startGateway('step1'); if (!check(g.ready, 'step 1: the bridge comes up and the node hears of it', g.last)) throw new Error('without the bridge nothing else can be tried');
  const h = await bridgeHealth(); check(h.status === 200 && h.json.agentScopedChat === true, 'step 1: /health of the bridge says agentScopedChat: true', h.raw);
  await nodeChat('step 1');
  const asked = await ask('node', [search()]), first = asked.plan.requests.find((q) => q.offered.length) ?? { offered: [], system: '' };
  const direct = tools.filter((t) => first.offered.includes(t)), listed = tools.filter((t) => first.system.includes(t));
  told('step 1: tools offered to the model', { all: first.offered.length, names: first.offered });
  check(direct.length + listed.length > 0 && !asked.plan.notOffered.length, `step 1: the model can use the adapter's ${tools.length} tools`, `offered directly: ${direct.length}, named in the prompt: ${listed.length}${listed.length ? ` (${listed.slice(0, 6).join(', ')} …; our own prompt text may name them)` : ''}`);
  const answer = asked.plan.results[0]; if (answer !== undefined) check(answer.includes(values.node), 'step 1: memory_search answers', answer.slice(0, 300)); else told('step 1: memory_search', missing(asked, 'no result') ?? 'no result');
  const hooked = asked.hooks.filter((x) => x.hook === 'before_tool_call').map((x) => `${x.tool}${x.id ? ` -> ${x.id}` : ''} in ${x.session}`); told('step 1: before_tool_call as another plugin sees it', hooked.length ? hooked : 'no call');
  // Is a stored value put into a new chat's prompt? Another caller name is a new transcript.
  const fresh = await recall('node', 'step1'); told('step 1: recall before the prompt', recalled(fresh));
  const plan = model.plan([]), o = await otherChat(remember('other', plan)); const kept = o.status === 200 ? await waitStored('node', values.other, 30_000) : []; told('step 1: a turn of another channel', `HTTP ${o.status}; stored in the node: ${Array.isArray(kept) && kept.length ? kept.join(', ') : 'no'}`);
  const lines = ourLines(g.file); say(`step 1: OpenClaw's own lines about the adapter (${lines.length}):`); for (const l of lines.slice(0, 14)) say(`         ${brief(l, 420)}`);
  await stopGateway();
  const seen = await openclaw(['plugins', 'inspect', 'adapter-openclaw', '--runtime', '--json'], 120_000, 'plugins-inspect'), from = seen.text.indexOf('{'); let report; try { report = JSON.parse(seen.text.slice(from, seen.text.lastIndexOf('}') + 1)); } catch { /* shown as it is */ }
  told('step 1: openclaw plugins inspect --runtime', report ? { status: report.plugin?.status, tools: report.tools ?? report.plugin?.toolNames, hooks: report.typedHooks, services: report.services ?? report.plugin?.services, diagnostics: [...new Set((report.diagnostics ?? []).map((d) => `${d.level}: ${d.message}`))] } : `exit ${seen.code} ${seen.text.slice(0, 500)}`);
}
/** Asks in new transcripts of the same agent, so what is recalled can only come from its memory. OpenClaw's hook gets the new message in `prompt` and only the earlier ones in `messages`: the first message has to be enough. The search compares whole words between blanks, with their question mark or comma, so the word stands alone here. It has 250 ms, so up to five chats, until something came with a first message. Two answers: `own`, a text this agent wrote came to the model, and `value`, the stored value was among the five texts at most. */
async function recall(name, tag) {
  const r = { chats: 0, own: undefined, value: false, came: [], foreign: [] };
  for (const word of WORDS) {
    r.chats++; for (const message of ['first', 'second']) {
      const plan = model.plan([]); await chat(name, `${word} ${plan.mark}`, { identity: `new-${tag}-${r.chats}` }); const came = snippets(plan.requests[0]); r.came.push(...came);
      for (const text of came) { const by = [...text.matchAll(/script#(t\w+)/g)].map((x) => writtenBy.get(x[1])).filter(Boolean); if (by.some((n) => n !== name) || others(name).some(([, v]) => text.includes(v))) r.foreign.push(text); else if (by.includes(name)) r.own ??= message; if (text.includes(values[name])) r.value = true; }
      if (came.length) break; await sleep(1500);
    }
    if (r.own === 'first') break;
  }
  return r;
}
/** The same word as a person would ask it, with a question mark. Only told. */
async function askedWithMark(name, tag) { const plan = model.plan([]); await chat(name, `${WORDS[0]}? ${plan.mark}`, { identity: `mark-${tag}` }); const came = snippets(plan.requests[0]); return `${came.length} text(s) came, the stored value ${came.some((t) => t.includes(values[name])) ? 'among them' : 'not among them'}`; }
/** How long each search of the recall took, by the gateway's log: from the hook's own line to the line of the search. Those without a second line found no answer in time or did not search. */
function searchTimes(file) {
  const times = []; let start = 0, fired = 0; for (const line of readFileSync(file, 'utf8').split('\n')) { const at = Date.parse(line.slice(0, 29)); if (line.includes('[dkg] before_prompt_build fired')) { start = at; fired++; } else if (start && line.includes('search fired (caller=hook')) { times.push(at - start); start = 0; } }
  times.sort((a, b) => a - b); return { hooks: fired, searches: times.length, msMiddle: times[times.length >> 1], msLongest: times.at(-1), over250: times.filter((ms) => ms > 250).length };
}
const recalled = (r) => `${r.own ? `a text of its own came with the ${r.own} message of a new chat` : 'no text of its own came'} (${r.chats} chat(s), ${r.came.length} text(s)); the stored value ${r.value ? 'was among them' : 'was not among them'}`;

// ── Step 2 ──────────────────────────────────────────────────────────────────
function listedCopy(tools) {
  const from = join(tree, 'packages/adapter-openclaw'); copy = join(tree, 'packages', `adapter-openclaw-live-${rnd(3)}`); cpSync(from, copy, { recursive: true, verbatimSymlinks: true, filter: (f) => !/\/(test|test-d|src)(\/|$)/.test(f.slice(from.length)) });
  const m = readJson(join(copy, 'openclaw.plugin.json')), before = m.contracts?.tools ?? []; m.contracts = { ...m.contracts, tools: [...new Set([...before, ...tools])] }; writeJson(join(copy, 'openclaw.plugin.json'), m);
  editConfig((c) => { c.plugins.load.paths = c.plugins.load.paths.map((p) => p.endsWith('live-probe.ts') ? p : copy); c.plugins.entries['adapter-openclaw'].hooks = { ...c.plugins.entries['adapter-openclaw'].hooks, allowConversationAccess: true }; });
  say(`the copy's manifest lists ${m.contracts.tools.length} tools (${before.length} before)`);
}
/** Who may write to the operator's OpenClaw: the node's token, or a request signed by an agent on the operator's list. Everybody else is refused before anything reaches the model. */
async function refusedChats() {
  const me = await signed('a', 'GET', '/api/agent/identity'); check(me.status === 200 && me.json.agentAddress?.toLowerCase() === who.a.address.toLowerCase(), 'the node knows agent A by its signature', `HTTP ${me.status} ${brief(me.raw, 200)}`);
  const marks = [], admin = (r) => r.status === 403 && /node-level admin token/.test(r.raw), cases = [
    ["agent A's own token, though its address is on the list", call, 'a', admin, '403'], ['the token of an agent that is not on the list', call, 'c', admin, '403'],
    ['the signature of an agent that is not on the list', signed, 'c', admin, '403'], ["the signature of a key the node doesn't know", signed, 'd', (r) => r.status === 401 && r.json.code === 'AGENT_HTTP_AGENT_UNKNOWN', '401 AGENT_HTTP_AGENT_UNKNOWN']];
  for (const [label, way, name, right, wanted] of cases) for (const route of ['send', 'stream']) {
    const { mark } = model.plan([]); marks.push([mark, `${label}, ${route}`]); const r = await way(name, 'POST', `/api/openclaw-channel/${route}`, { text: `Hello ${mark}`, correlationId: `live-${rnd()}` }); check(right(r), `${route} with ${label}: ${wanted}`, `HTTP ${r.status} ${r.raw}`);
  }
  await sleep(5000); const came = marks.filter(([mark]) => model.requests.some((q) => q.raw.includes(mark))).map(([, label]) => label); check(!came.length, 'nothing of the refused chats reached the model', came.length ? came : 'nothing');
}
/** What an agent may do with its own token as before, once with the token and once signed: keep a turn, and read its sessions. */
async function bothWays() {
  const kept = [];
  for (const [label, way] of [["agent A's own token", call], ["agent A's signature", signed]]) {
    const text = `both ways ${rnd()}`, r = await way('a', 'POST', '/api/openclaw-channel/persist-turn', { sessionId: 'openclaw:live-both-ways', turnId: `live-${rnd()}`, userMessage: `Kept by hand: ${text}`, assistantReply: 'That is kept now.' }); check(r.status === 200 && r.json.ok === true, `a turn is stored with ${label}`, `HTTP ${r.status} ${r.raw}`); kept.push([label, text]);
  }
  for (const [label, text] of kept) {
    await waitStored('a', text); for (const [how, way] of [['its token', call], ['its signature', signed]]) { const s = await storedIn('a', text, way); check(Array.isArray(s) && s.length === 1, `the turn stored with ${label}: agent A reads it with ${how}`, s); }
    for (const n of ['b', 'node']) { const s = await storedIn(n, text); check(Array.isArray(s) && !s.length, `the turn stored with ${label}: not in the memory of ${names[n]}`, s); }
  }
}
async function twoAgents() {
  for (const n of ['a', 'b']) {
    const plan = model.plan([]), r = await chat(n, remember(n, plan)); check(r.status === 200 && String(r.json.text).includes(plan.id), `${names[n]}: gets the reply`, said(r), r.raw);
    const s = await waitStored(n, values[n]); check(Array.isArray(s) && s.length > 0, `${names[n]}: its turn is stored in its own memory`, s);
  }
  const mine = model.plan([]), r = await chat('node', `And one from the node: ${mine.mark}`); check(r.status === 200 && String(r.json.text).includes(mine.id), `${names.node}: gets the reply`, said(r));
  await sleep(15_000); // storing by a second way would have happened by now
  const once = await storedIn('node', mine.mark); check(Array.isArray(once) && once.length === 1 && once[0] === 'openclaw:dkg-ui', `${names.node}: stored once, in openclaw:dkg-ui`, once);
  for (const n of ['a', 'b', 'node']) for (const [k, v] of others(n)) { const s = await storedIn(n, v); check(Array.isArray(s) && s.length === 0, `stored chats of ${names[n]}: nothing of ${names[k]}`, s); }
  for (const n of ['a', 'b']) {
    const plan = model.plan([]); await chat(n, `Once more: ${plan.mark}`); const q = plan.requests[0]?.raw ?? ''; own(n, q, `the transcript of ${names[n]}`);
    const r = await recall(n, `two${n}`), label = `recall before the prompt, ${names[n]}`; check(r.own === 'first', `${label}: a text of its own reaches the model with the first message of a new chat`, recalled(r));
    if (r.came.length) check(!r.foreign.length, `${label}: nothing of the others`, r.foreign.length ? r.foreign : `${r.came.length} text(s), all its own`); else skip(`${label}: nothing of the others`, 'no text came at all');
    told(`${label}: is the stored value among the texts`, r.value ? 'yes' : 'no'); told(`${label}: the same word with a question mark`, await askedWithMark(n, n));
  }
}
async function tools2() {
  const query = `live ${rnd(3)}`, save = await ask('node', [{ tool: 'dkg_query_catalog_save', args: { context_graph_id: 'agent-context', name: query, sparql: wm().sparql, execution_view: 'working-memory' } }]);
  const saved = !missing(save, 'save') && !/"error"|not found|refused/i.test(save.plan.results[0] ?? 'error'); if (!saved) skip('dkg_query_catalog_run', missing(save, 'the query could not be saved') ?? save.plan.results[0]);
  for (const n of ['a', 'b', 'node']) {
    const x = n === 'a' ? 'b' : 'a', steps = [search(), { tool: 'dkg_query', args: wm() }]; if (n !== 'node') steps.push({ tool: 'dkg_query', args: wm({ agent_address: who[x].address }) });
    if (saved) { steps.push({ tool: 'dkg_query_catalog_run', args: { context_graph_id: 'agent-context', query } }); if (n !== 'node') steps.push({ tool: 'dkg_query_catalog_run', args: { context_graph_id: 'agent-context', query, agent_address: who[x].address } }); }
    const asked = await ask(n, steps), why = missing(asked, 'the tools'); if (why) { skip(`the tools of ${names[n]}`, why); continue; }
    steps.forEach((step, i) => { const label = `${step.tool} of ${names[n]}${step.args.agent_address ? `, asking for ${names[x]}` : ''}`, got = asked.plan.results[i]; if (step.args.agent_address) check(!got.includes(values[x]) && /must be this chat's own agent/.test(got), `${label}: refused`, got); else own(n, got, label); });
    const seen = asked.hooks.filter((h) => h.hook === 'before_tool_call'), wanted = steps.map((s) => s.tool), key = n === 'node' ? undefined : keyOf(n);
    for (const t of new Set(wanted)) { const c = seen.filter((h) => h.tool === t); check(c.length === wanted.filter((w) => w === t).length && c.every((h) => key ? h.session?.toLowerCase() === key : h.session), `before_tool_call for ${t} of ${names[n]}: once per call, with the session of the chat`, c.map((h) => h.session)); }
    told(`${names[n]}: how the model reached the tools`, `${asked.plan.via.join(', ')}; hook calls: ${seen.map((h) => h.tool).join(', ')}`);
  }
}
async function outside(label) {
  const asked = await ask('other', [search(), { tool: 'dkg_query', args: wm() }]), why = missing(asked, 'a chat over the HTTP endpoint'); if (why) return skip(`${label}: ${names.other} uses memory_search`, why);
  const [found, queried] = asked.plan.results; check(/\bhits\b/.test(found) && !/can't tell which agent/.test(found), `${label}: ${names.other} uses memory_search`, found);
  for (const [t, r] of [['memory_search', found], ['dkg_query', queried]]) check(!r.includes(values.a) && !r.includes(values.b), `${label}: ${t} there: nothing of A or B`, r.includes(values.a) || r.includes(values.b) ? 'holds a value of an agent' : 'nothing', r);
  told(`${label}: its hook calls`, asked.hooks.filter((h) => h.hook === 'before_tool_call').map((h) => `${h.tool} in ${h.session}`));
}
async function together() {
  for (let round = 1; round <= 3; round++) {
    const plans = { a: model.plan([search(), { tool: 'dkg_query', args: wm() }], { hold: true }), b: model.plan([search(), { tool: 'dkg_query', args: wm() }], { hold: true }) };
    const replies = ['a', 'b'].map((n) => chat(n, `Please run ${plans[n].mark}`)); const both = await Promise.race([Promise.all([plans.a.arrived, plans.b.arrived]).then(() => true), sleep(60_000).then(() => false)]);
    for (const p of Object.values(plans)) p.release(); const got = await Promise.all(replies); if (!both) { skip(`both at the same time, round ${round}`, `only ${['a', 'b'].filter((n) => plans[n].here).join(', ') || 'none'} reached the model within 60 s: ${got.map(said).join(' / ')}`); continue; }
    ['a', 'b'].forEach((n, i) => { if (!plans[n].over || plans[n].notOffered.length) return skip(`both at the same time, round ${round}, ${names[n]}`, said(got[i])); own(n, plans[n].results[0], `both at the same time, round ${round}, memory_search of ${names[n]}`); own(n, plans[n].results[1], `both at the same time, round ${round}, dkg_query of ${names[n]}`); });
  }
}
/** A chat through our channel comes in over the bridge's own server, outside of what OpenClaw calls its Gateway context, and there OpenClaw 2026.12.21 refuses sub-agents. So a second one is started from OpenClaw's own endpoint. */
async function subAgent() {
  for (const from of ['a', 'other']) {
    const label = `a sub-agent started from the chat of ${names[from] ?? 'another channel'}`, helper = model.plan([search(), { tool: 'dkg_query', args: wm() }]), start = probed().length;
    const asked = await ask(from, [{ tool: 'sessions_spawn', args: { task: `Please run ${helper.mark}`, label: 'helper', context: 'isolated' } }]), answer = missing(asked, 'sessions_spawn') ?? asked.plan.results[0]; told(`${label}: what sessions_spawn answered`, answer);
    if (/"status": ?"error"|not offered|did not finish/.test(answer ?? '')) { skip(label, /trusted in-process Gateway dispatch/.test(answer) ? 'OpenClaw refuses to start one from this chat' : 'it was not started'); continue; }
    const done = await Promise.race([helper.finished.then(() => true), sleep(150_000).then(() => false)]);
    const calls = probed().slice(start).filter((h) => /subagent/.test(h.session ?? '')); told(`${label}: its hook calls`, calls.length ? calls.map((h) => `${h.hook}${h.tool ? ` ${h.tool}` : ''} in ${h.session}`) : 'none');
    if (!done) { skip(label, `it did not finish within 150 s; ${helper.requests.length} request(s) to the model, not offered: ${helper.notOffered.join(', ') || '-'}, results: ${brief(helper.results, 400)}`); continue; }
    if (helper.notOffered.length) told(`${label}: tools it is not offered`, helper.notOffered);
    helper.results.forEach((r, i) => { const whose = ['a', 'b', 'node'].filter((k) => r.includes(values[k])).map((k) => names[k]); told(`${label}: ${helper.steps[i].tool} reads the memory of`, whose.length ? whose.join(', ') : `nobody: ${brief(r, 300)}`); });
  }
}
async function overGateway() {
  const before = (await call('node', 'GET', '/api/local-agent-integrations/openclaw')).json.integration?.transport, set = await call('node', 'PUT', '/api/local-agent-integrations/openclaw', { transport: { kind: 'openclaw-channel', gatewayUrl: `http://127.0.0.1:${GATEWAY}` } }), now = set.json.integration?.transport;
  if (set.status !== 200 || now?.bridgeUrl || !now?.gatewayUrl) return skip('over the gateway', `the node's setting could not be changed to the gateway only: HTTP ${set.status} ${brief(now ?? set.raw)}`);
  for (const route of ['send', 'stream']) { const r = await chat('a', `Hello ${model.plan([]).mark}`, {}, route); check(r.status === 409 && r.json.code === 'SCOPED_CHAT_REQUIRES_BRIDGE', `over the gateway, ${route}: the signed request of an allowed agent gets 409 SCOPED_CHAT_REQUIRES_BRIDGE`, `HTTP ${r.status} ${r.raw}`); }
  const plan = model.plan([]), r = await chat('node', `Hello ${plan.mark}`); told("over the gateway: the node's own token (expected: 502 Unauthorized, the node has no setting for the token of OpenClaw's gateway)", said(r));
  const back = await call('node', 'PUT', '/api/local-agent-integrations/openclaw', { transport: before }); if (back.status !== 200) told('the setting could not be put back; the next start of the adapter does it', back.raw);
}
async function offline() {
  await stopGateway(); for (const n of ['a', 'node']) for (const route of ['send', 'stream']) { const r = await chat(n, `Is anybody there? ${model.plan([]).mark}`, {}, route); check(r.status === 503 && r.json.code === 'BRIDGE_OFFLINE', `gateway stopped, ${route}, ${names[n]}: 503 BRIDGE_OFFLINE`, `HTTP ${r.status} ${r.raw}`); }
}
/** One run at a time: `second` is sent while `first` still waits for the model. */
async function behind(first, second) {
  const label = `${names[second]} queued behind ${names[first]}`, steps = () => [search(), { tool: 'dkg_query', args: wm() }], p1 = model.plan(steps(), { hold: true }), p2 = model.plan(steps(), {}), go = (n, p) => n === 'other' ? otherChat(p.mark, `queue-${p.id}`) : chat(n, `Please run ${p.mark}`);
  const r1 = go(first, p1), started = await Promise.race([p1.arrived.then(() => true), sleep(60_000).then(() => false)]), r2 = go(second, p2); await sleep(6000); const waited = started && !p2.here; p1.release(); const [x1, x2] = await Promise.all([r1, r2]);
  if (!waited) return skip(label, started ? 'the second chat did not wait, so nothing was queued' : `the first chat did not reach the model: ${said(x1)}`);
  for (const [n, p, r] of [[first, p1, x1], [second, p2, x2]]) {
    if (!p.over || p.notOffered.length) { check(false, `${label}: ${names[n]} finishes`, said(r)); continue; }
    p.results.forEach((got, i) => { const t = p.steps[i].tool; if (n !== 'other') return own(n, got, `${label}: ${t} of ${names[n]}`); check(!/can't tell which agent|must be this chat's own agent/.test(got), `${label}: ${t} of ${names[n]} runs`, got); check(!got.includes(values.a) && !got.includes(values.b), `${label}: ${t} of ${names[n]}: nothing of A or B`, 'see above', got); });
  }
}
async function sameChat() {
  const p1 = model.plan([search()], { hold: true }), p2 = model.plan([]), r1 = chat('a', `First: ${p1.mark}`); await Promise.race([p1.arrived, sleep(60_000)]); const r2 = chat('a', `Second: ${p2.mark}`); await sleep(5000); p1.release(); const [x1, x2] = await Promise.all([r1, r2]);
  told('a second message of the same agent while the first still runs', `first: ${said(x1)}; second: ${said(x2)}; plan 1 finished: ${p1.over}, plan 2: ${p2.over}`); if (p1.results[0]) own('a', p1.results[0], 'a second message meanwhile: memory_search of agent A');
}
/** Somebody changes the port of the bridge while OpenClaw runs: OpenClaw loads the adapter anew. Expected on 2026.12.21: the new port answers, the old one is closed, and chats are refused until OpenClaw is started again, because the new bridge's server is created inside OpenClaw's reload and counts as part of it. Only told, but the restart has to help. */
async function otherPort() {
  const port = (n) => editConfig((c) => { c.plugins.entries['adapter-openclaw'].config.channel.port = n; if (c.channels?.['dkg-ui']) c.channels['dkg-ui'].port = n; }), p = child, plan = model.plan([]); port(BRIDGE + 1);
  const moved = await until(90_000, async () => (await bridgeHealth(BRIDGE + 1)).status === 200, 1500), old = (await bridgeHealth()).status; await sleep(8000); const r = await chat('node', `After the change ${plan.mark}`);
  const refused = r.status === 502 && /temporarily unavailable/.test(r.raw); told('the port of the bridge changed while OpenClaw runs', `${moved && old !== 200 && refused ? 'as expected' : 'NOT as expected'}: new port ${moved ? 'answers' : 'does not answer within 90 s'}, old port ${old === 200 ? 'still answers, too' : 'closed'}, gateway ${p?.over === undefined ? 'runs' : 'ended'}, next chat: ${said(r)}`);
  await stopGateway(); port(BRIDGE); const again = await startGateway('after-reload'), next = model.plan([]), x = await chat('node', `And now ${next.mark}`); check(again.ready && x.status === 200 && String(x.json.text).includes(next.id), 'after such a change and a new start of OpenClaw the chat works', said(x));
}
/** Somebody who doesn't want the agent to publish and pay takes that one tool away in OpenClaw's own settings (`tools.deny`). Called without arguments: with the tool there, our adapter answers that they are missing, and nothing is published. */
async function oneToolOff() {
  const off = 'dkg_knowledge_asset_publish', steps = () => [{ tool: 'dkg_status', args: {} }, { tool: off, args: {} }], refusal = /not found|unknown|denied|not allowed|not available|unavailable|no such|no tool|blocked|disabled/i, shown = (x) => ({ notOffered: x.plan.notOffered, answers: x.plan.results.map((r) => String(r).slice(0, 220)) });
  await stopGateway(); const first = await startGateway('all-tools'); if (!check(first.ready, 'all tools allowed: the bridge comes up', first.last)) return;
  const open = await ask('node', steps()), answer = String(open.plan.results[1] ?? ''); told('all tools allowed: dkg_status and the publishing tool', shown(open));
  // Without this the next check would say nothing: the tool has to be there before it is taken away.
  check(!missing(open, 'x') && answer !== '' && !refusal.test(answer), `all tools allowed: the model reaches ${off}`, answer || missing(open, 'the tools'));
  await stopGateway(); const before = readJson(configFile()).tools; editConfig((c) => { c.tools = { ...(c.tools ?? {}), deny: [...(c.tools?.deny ?? []), off] }; });
  const g = await startGateway('one-tool-off');
  if (check(g.ready, `${off} in tools.deny: the bridge comes up`, g.last)) {
    const asked = await ask('node', steps()), now = String(asked.plan.results[1] ?? ''), gone = asked.plan.notOffered.includes(off) || (now !== answer && refusal.test(now)); told(`${off} in tools.deny: the same two tools`, shown(asked));
    check(gone, `${off} in tools.deny: the model can't use it`, now || missing(asked, 'the tools')); check(!asked.plan.notOffered.includes('dkg_status') && /"peerId": ?"/.test(String(asked.plan.results[0] ?? '')), `${off} in tools.deny: the other tools still work`, asked.plan.results[0]);
  }
  await stopGateway(); editConfig((c) => { if (before === undefined) delete c.tools; else c.tools = before; });
}
async function stepTwo(tools) {
  say('── Step 2: with the list of tools in the manifest and the permission for the two hooks'); listedCopy(tools); const g = await startGateway('step2'); if (!check(g.ready, 'step 2: the bridge comes up', g.last)) throw new Error('without the bridge step 2 can not be tried');
  const lines = ourLines(g.file); told("step 2: OpenClaw's own lines about the adapter", lines.length ? lines.slice(0, 8) : 'none');
  for (const [name, part] of [['refused chats', refusedChats], ['two agents', twoAgents], ['both ways', bothWays], ['tools', tools2], ['another channel', () => outside('another channel')], ['both at once', together], ['sub-agent', subAgent], ['over the gateway', overGateway], ['gateway stopped', offline]]) await tryPart(name, part);
  told('recall before the prompt: how long the search took', searchTimes(g.file)); say('── One run at a time'); editConfig((c) => { c.agents.defaults.maxConcurrent = 1; }); const again = await startGateway('step2-again'); if (!check(again.ready, 'started again: the bridge comes up', again.last)) return;
  await tryPart('after the restart', async () => { for (const n of ['a', 'node']) { const asked = await ask(n, [search()]); if (missing(asked, 'x')) { check(false, `started again: ${names[n]} works`, missing(asked, 'the chat')); continue; } own(n, asked.plan.results[0], `started again: memory_search of ${names[n]}`); } });
  for (const [x, y] of [['a', 'b'], ['b', 'a'], ['a', 'node'], ['node', 'a'], ['a', 'other'], ['other', 'a']]) await tryPart(`${x} then ${y}`, () => behind(x, y));
  await tryPart('same chat', sameChat); await tryPart('other settings while it runs', otherPort); await tryPart('one tool taken away', oneToolOff); await stopGateway();
}
const tryPart = async (name, part) => { try { await part(); } catch (e) { skip(name, `stopped: ${e?.stack ?? e}`); } };

// ── The older adapter ───────────────────────────────────────────────────────
async function older() {
  const paths = readJson(configFile()).plugins.load.paths; say('── An older adapter with today\'s node'); editConfig((c) => { c.plugins.load.paths = paths.map((p) => p.endsWith('live-probe.ts') ? p : oldAdapter); });
  const g = await startGateway('old'); if (!check(g.ready, 'older adapter: the bridge comes up', g.last)) throw new Error('without the bridge nothing else can be tried'); const h = await bridgeHealth(); check(h.status === 200 && h.json.agentScopedChat === undefined, 'older adapter: /health has no agentScopedChat', h.raw);
  for (const route of ['send', 'stream']) { const plan = model.plan([]), r = await chat('a', `Hello ${plan.mark}`, {}, route); check(r.status === 409 && r.json.code === 'SCOPED_CHAT_REQUIRES_ADAPTER_UPDATE' && !plan.requests.length, `older adapter, ${route}: the signed request of an allowed agent gets 409 SCOPED_CHAT_REQUIRES_ADAPTER_UPDATE and nothing reaches the model`, `HTTP ${r.status} ${r.raw}`); }
  await nodeChat('older adapter'); await stopGateway();
  await tryPart('our MCP server in OpenClaw', async () => {
    // The very line a user types, with `dkg` and `openclaw` on the PATH as an installation puts them there.
    const bin = join(home, 'bin'), sh = (x) => `'${x.replaceAll("'", "'\\''")}'`; mkdirSync(bin, { recursive: true });
    for (const [name, node, file] of [['dkg', process.execPath, join(tree, 'packages/cli/dist/cli.js')], ['openclaw', node24, join(claw, 'openclaw.mjs')]]) writeFileSync(join(bin, name), `#!/bin/sh\nexec ${sh(node)} ${sh(file)} "$@"\n`, { mode: 0o755 });
    const line = `openclaw mcp set dkg "$(dkg mcp setup --print-only 2>/dev/null | node -p 'JSON.stringify(JSON.parse(require("fs").readFileSync(0,"utf8")).mcpServers.dkg)')"`;
    const set = await run('bash', ['-c', line], { ...clawEnv(), PATH: `${bin}:${process.env.PATH}` }, 120_000, 'mcp-set'), saved = readJson(configFile()).mcp?.servers?.dkg; told('older adapter: what the line for our MCP server saved', saved ?? 'nothing');
    if (!check(set.code === 0 && saved?.args?.slice(-2).join(' ') === 'mcp serve', 'older adapter: the line that adds our MCP server to OpenClaw works as it stands', `exit ${set.code}: ${set.text.slice(-500)}`)) return;
    const again = await startGateway('old-mcp'); if (!again.ready) return skip('older adapter: the tools through our MCP server', again.last); let asked;
    const wanted = [['dkg__dkg_status', {}, /"peerId": ?"12D3/], ['dkg__dkg_list_context_graphs', {}, /agent-context/], ['dkg__dkg_memory_search', { query: TOPIC, limit: 100 }, new RegExp(values.node)]];
    for (let i = 0; i < 3; i++) { asked = await ask('node', wanted.map(([tool, args]) => ({ tool, args }))); if (asked.plan.results.length && !/Unknown tool id/.test(asked.plan.results.join())) break; await sleep(15_000); }
    // OpenClaw puts a note about foreign content around each answer, so each is known by something only the real answer holds.
    wanted.forEach(([tool, , real], i) => check(!missing(asked, 'x') && real.test(asked.plan.results[i] ?? ''), `older adapter, our MCP server in OpenClaw: ${tool} gives the model a real answer`, brief(asked.plan.results[i], 900), missing(asked, 'the tools')));
    await stopGateway();
  });
  await stopGateway(); editConfig((c) => { c.plugins.load.paths = paths; delete c.mcp; }); const now = await startGateway('updated'); if (!check(now.ready, 'after the update: the bridge comes up', now.last)) return;
  const plan = model.plan([]), r = await chat('a', remember('a', plan)); check(r.status === 200 && String(r.json.text).includes(plan.id), "after the update and a restart of OpenClaw: the allowed agent's signed request works", said(r)); const s = await waitStored('a', values.a); check(Array.isArray(s) && s.length > 0, "after the update: the turn is stored in the agent's memory", s);
  const n = await storedIn('node', values.a); check(Array.isArray(n) && n.length === 0, "after the update: it is not in the node's memory", n); await stopGateway();
}

const lacks = !existsSync(join(claw, 'package.json')) ? 'no node_modules/openclaw' : !existsSync(dir) || !readdirSync(dir).includes(`node${NODE}`) ? `no node${NODE}` : ''; if (lacks) { console.log(`${lacks}\n`, 'usage: node openclaw-live.mjs --devnet <.devnet> --tree <tree> --openclaw <folder with node_modules/openclaw> --node24 <node binary> [--old-adapter <folder>]'); process.exit(2); }
try { await setUp(); } catch (e) { await end(2, `the set-up failed: ${e.message}`); }
if (oldAdapter) await older(); else { const tools = await adapterTools(); await tryPart('step 1', () => stepOne(tools)); await stopGateway(); await tryPart('step 2', () => stepTwo(tools)); }
await end(wrong.length ? 1 : untested.length ? 2 : 0, `${checks} checks, ${wrong.length} wrong${wrong.length ? `: ${wrong.join('; ')}` : ''}${untested.length ? `; not tested: ${untested.join('; ')}` : ''}`);
