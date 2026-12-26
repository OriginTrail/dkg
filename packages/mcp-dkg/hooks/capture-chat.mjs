#!/usr/bin/env node
/**
 * capture-chat.mjs
 *
 * Cursor / Claude Code hook script. Bridges coding-assistant chat turns
 * into a DKG project's `chat` sub-graph so teammates on the same CG can
 * see what your assistant is working on (and let their assistants query
 * it back via MCP).
 *
 * Event model (V10 — V9 prompt-injection sub-system retired in #18 / #21)
 * -----------------------------------------------------------------------
 * Cursor invokes this same script for two events, passing the event
 * payload on stdin as JSON:
 *
 *   beforeSubmitPrompt — stash the pending user prompt for the next turn
 *   afterAgentResponse — flush (user prompt + assistant response) as one chat:Turn
 *
 * The `sessionStart` and `sessionEnd` hook events that the V9 version
 * handled have been retired — they only existed to (a) inject V9-era
 * additionalContext (annotation-protocol scaffolding now gone with the
 * dropped sugared-write tools), and (b) auto-register an Agent entity
 * in `meta` (V9-onboarding-specific). The remaining `chat:Session`
 * triple write is handled lazily as a "bootstrap" inside
 * `handleAfterAgentResponse` on the first turn of any session whose
 * Session entity hasn't been written yet, so dropping `sessionStart`
 * loses no V10-relevant behaviour.
 *
 * The event name is passed as argv[2]:
 *
 *   node capture-chat.mjs <eventName>
 *
 * Design principles
 * -----------------
 * 1. FAIL OPEN. This script must never block the user's chat. Any error
 *    is logged to /tmp/dkg-capture.log and we still exit 0 with `{}`
 *    on stdout.
 * 2. CANONICAL DKG OPS. Writes go through the existing
 *    `POST /api/knowledge-assets/<name>/wm/write` (JSON triples) and
 *    shares atomically through `POST /api/knowledge-assets/<name>/swm/share`,
 *    matching every other seeding script in the repo.
 * 3. NO PROMPT INJECTION. Per the V10 retirement of sugared writes
 *    (#18) and the dropped agent-instruction protocol (#21), this hook
 *    no longer returns `additionalContext` / per-turn reminders. Agents
 *    are not told from this hook to call any specific MCP tool; the
 *    canonical V10 tool surface lives in `packages/cli/skills/dkg-node/SKILL.md`.
 * 4. NO NEW CONFIG SURFACE. Reads `.dkg/config.yaml` walking upward
 *    from cwd. See `22_AGENT_ONBOARDING §2.1` for the canonical shape.
 *
 * Cross-reference: the OpenClaw adapter's `ChatTurnWriter` at
 * `packages/adapter-openclaw/src/ChatTurnWriter.ts` writes the same
 * `chat:Turn` shape (predicates + sub-graph) into the same context
 * graph from a different ingestion path. Predicates and sub-graph
 * names below stay byte-aligned with that writer so a turn captured
 * via either surface lands in the same RDF shape.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { addressForTokenFile, notSentNote } from './workspace-token.mjs';
import { mayReceiveFileToken } from './token-address.mjs';
import {
  PRIVACY, findConfigFile, isMap, isThere, readAutoShare, readConfigFile, readPrivacy,
} from './workspace-config.mjs';

// ── Constants ─────────────────────────────────────────────────
const EVENT = process.argv[2] ?? 'unknown';
const LOG_FILE = process.env.DKG_CAPTURE_LOG ?? '/tmp/dkg-capture.log';
const STATE_DIR = path.join(os.homedir(), '.cache', 'dkg-mcp', 'sessions');
const DEFAULT_API = 'http://localhost:9200';

const NS = {
  rdf:     'http://www.w3.org/1999/02/22-rdf-syntax-ns#',
  rdfs:    'http://www.w3.org/2000/01/rdf-schema#',
  schema:  'http://schema.org/',
  dcterms: 'http://purl.org/dc/terms/',
  xsd:     'http://www.w3.org/2001/XMLSchema#',
  prov:    'http://www.w3.org/ns/prov#',
  chat:    'http://dkg.io/ontology/chat/',
  agent:   'http://dkg.io/ontology/agent/',
};
const T = {
  Session: NS.chat + 'Session',
  Turn:    NS.chat + 'Turn',
};
const P = {
  type:      NS.rdf + 'type',
  label:     NS.rdfs + 'label',
  name:      NS.schema + 'name',
  created:   NS.dcterms + 'created',
  modified:  NS.dcterms + 'modified',
  attributed: NS.prov + 'wasAttributedTo',
  inSession: NS.chat + 'inSession',
  turnIndex: NS.chat + 'turnIndex',
  userPrompt: NS.chat + 'userPrompt',
  assistantResponse: NS.chat + 'assistantResponse',
  speakerTool: NS.chat + 'speakerTool',
  privacy:   NS.chat + 'privacy',
  contentHash: NS.chat + 'contentHash',
  rawPayload: NS.chat + 'rawPayload',
  // Optional metadata predicates — best-effort enrichment from tool payload.
  model:         NS.chat + 'model',
  composerMode:  NS.chat + 'composerMode',
  generationId:  NS.chat + 'generationId',
  toolVersion:   NS.chat + 'toolVersion',
  transcriptPath: NS.chat + 'transcriptPath',
};

// Cap any single literal to keep assertions reasonable; coding-agent
// responses can balloon to tens of KB, which isn't useful for search.
const LITERAL_CAP = 20_000;

// ── Logging ───────────────────────────────────────────────────
function log(msg) {
  try {
    fs.appendFileSync(
      LOG_FILE,
      // A user name and password in an address (the node's, or one in an error) are left out.
      `${new Date().toISOString()} [${EVENT}] ${msg.replace(/(https?:\/\/)\S*@/gi, '$1')}\n`,
    );
  } catch {
    // Cannot log → give up silently; the hook must stay non-blocking.
  }
}

// ── Config loader ─────────────────────────────────────────────
export function loadConfig() {
  const envApi = process.env.DKG_API ?? process.env.DEVNET_API;
  const envToken = process.env.DKG_TOKEN ?? process.env.DEVNET_TOKEN;
  const envProject = process.env.DKG_PROJECT;
  const envAgent = process.env.DKG_AGENT_URI;

  const cwd = process.env.DKG_WORKSPACE ?? process.cwd();
  const cfgPath = findConfigFile(cwd);
  let fromFile = {};
  let privacy = 'team';
  let problem = null;
  if (cfgPath) {
    try {
      fromFile = readConfigFile(cfgPath);
      const value = fromFile.capture?.privacy ?? fromFile.capture?.defaultPrivacy;
      privacy = readPrivacy(value);
      if (!privacy) problem = `capture.privacy in ${cfgPath} is none of ${PRIVACY.join(', ')}`;
    } catch (err) {
      privacy = null;
      problem = `could not read ${cfgPath}: ${err?.message ?? err}`;
    }
  }

  const nodeApi = fromFile.node?.api;
  const api = nodeApi ?? envApi ?? DEFAULT_API;
  let namedApi = nodeApi;
  let token = envToken ?? fromFile.node?.token ?? '';
  let tokenSource = envToken === undefined && token ? cfgPath : null;
  if (!token && fromFile.node?.tokenFile && cfgPath) {
    try {
      // Expand a leading `~/` (or bare `~`) before deciding absolute-vs-relative.
      // Without this the very common `~/.dkg/auth.token` config silently
      // resolves to `<workspace>/.dkg/~/.dkg/auth.token` (gibberish), token
      // stays empty, every write 401s. Same in packages/mcp-dkg/src/config.ts.
      const tokenFileExpanded = fromFile.node.tokenFile === '~'
        ? os.homedir()
        : (fromFile.node.tokenFile.startsWith('~/')
            ? path.join(os.homedir(), fromFile.node.tokenFile.slice(2))
            : fromFile.node.tokenFile);
      const abs = path.isAbsolute(tokenFileExpanded)
        ? tokenFileExpanded
        : path.resolve(path.dirname(cfgPath), tokenFileExpanded);
      const raw = fs.readFileSync(abs, 'utf-8');
      const line = raw.split('\n').find((l) => l.trim() && !l.startsWith('#'));
      token = (line ?? '').trim();
      tokenSource = abs;
      namedApi = addressForTokenFile(abs, cfgPath, nodeApi);
    } catch (err) {
      log(`the file named by node.tokenFile could not be read (${err?.code ?? 'not a path'})`);
    }
  }
  if (tokenSource && token && !mayReceiveFileToken(api, namedApi)) {
    log(notSentNote(tokenSource, api, nodeApi && path.dirname(cfgPath)));
    token = process.env.DKG_AUTH ?? '';
  }

  return {
    api,
    token,
    project: fromFile.contextGraph ?? fromFile.project ?? envProject ?? null,
    agent: fromFile.agent?.uri ?? envAgent ?? null,
    subGraph: fromFile.capture?.subGraph ?? 'chat',
    assertion: fromFile.capture?.assertion ?? 'chat-log',
    privacy,
    problem, // why `privacy` is null, for the log
    // Off in either place is off: the generated file has a top-level `true`.
    autoShare: readAutoShare(fromFile.autoShare) && readAutoShare(fromFile.capture?.autoShare),
    // `tool` intentionally prefers DKG_CAPTURE_TOOL when the per-tool
    // hook script exports it — each tool's hook command line wires
    // `cursor` or `claude-code` explicitly, and that runtime signal
    // must win over any static config.yaml value.
    tool: process.env.DKG_CAPTURE_TOOL ?? fromFile.capture?.tool ?? 'cursor',
    sourcePath: cfgPath,
  };
}

// ── Session state ─────────────────────────────────────────────
function sessionStatePath(sessionKey) {
  return path.join(STATE_DIR, `${sessionKey}.json`);
}

function newSessionState(sessionKey) {
  return {
    sessionKey,
    sessionUri: sessionUri(sessionKey),
    startedAt: new Date().toISOString(),
    turnIndex: 0,
    pendingPrompt: null,
  };
}

function loadSessionState(sessionKey) {
  const file = sessionStatePath(sessionKey);
  if (!isThere(file)) return null;
  const raw = fs.readFileSync(file, 'utf-8');
  try {
    const state = JSON.parse(raw);
    if (isMap(state) && Array.isArray(state.unshared ?? [])) return state;
  } catch { /* handled below */ }
  return recoverSessionState(sessionKey, file, raw);
}

/**
 * Start again from a state file that cannot be parsed. The file is kept beside
 * the new one. What can still be read is taken over: the turns waiting to be
 * shared (each is asked about before it is shared), a private setting and the
 * highest turn number, so that no later turn is written into an earlier turn's Knowledge Asset. When
 * no number is left, the clock gives one no earlier turn can have.
 */
function recoverSessionState(sessionKey, file, raw) {
  const kept = `${file}.broken-${Date.now()}`;
  fs.renameSync(file, kept);
  const list = raw.includes('"unshared"') ? raw.slice(raw.indexOf('"unshared"')) : '';
  const unshared = [...list.matchAll(/"([\w.-]+-turn-\d+)"/g)].map((match) => match[1]);
  const numbers = [...raw.matchAll(/[tT]urnIndex"\s*:\s*(\d+)\s*[,}]/g)].map((match) => Number(match[1]));
  numbers.push(...unshared.map(turnNumber));
  const turnIndex = numbers.length ? Math.max(...numbers) : Math.floor(Date.now() / 1000);
  const state = { ...newSessionState(sessionKey), turnIndex, ...(unshared.length ? { unshared } : {}) };
  if (/"private"\s*:\s*true/.test(raw)) state.private = true;
  saveSessionState(sessionKey, state);
  log(`state of session ${sessionKey} could not be parsed; kept as ${kept}. Going on after turn #${turnIndex}, ` +
    `still waiting to be shared: ${unshared.join(', ') || 'none that could be read'}`);
  return state;
}

/** Written beside the file and then moved over it, so no reader sees half a file. */
function saveSessionState(sessionKey, state) {
  fs.mkdirSync(STATE_DIR, { recursive: true });
  const file = sessionStatePath(sessionKey);
  const next = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(next, JSON.stringify(state, null, 2));
  fs.renameSync(next, file);
}

/**
 * Change the state as it is on disk now. Another hook of the same session may
 * have written to it since this one read it, so an older copy is never saved.
 */
function updateSessionState(sessionKey, change) {
  const state = loadSessionState(sessionKey) ?? newSessionState(sessionKey);
  change(state);
  saveSessionState(sessionKey, state);
}

// ── stdin / payload parsing ───────────────────────────────────
async function readStdinJson() {
  // Non-blocking drain of stdin. If stdin is a TTY (e.g. when debugging
  // by running the script by hand), fall back to an empty object.
  if (process.stdin.isTTY) return {};
  try {
    const chunks = [];
    for await (const c of process.stdin) chunks.push(c);
    const text = Buffer.concat(chunks).toString('utf-8').trim();
    if (!text) return {};
    try { return JSON.parse(text); }
    catch { return { rawPayload: text }; }
  } catch (err) {
    log(`stdin read failed: ${err?.message ?? err}`);
    return {};
  }
}

// Generic deep-search for the first matching key. Used to pluck prompt
// text / response text / conversation id from whatever shape Cursor uses
// without us having to know it exactly up front.
export function pick(obj, candidates, depth = 0) {
  if (depth > 4 || obj == null || typeof obj !== 'object') return undefined;
  for (const c of candidates) {
    if (Object.prototype.hasOwnProperty.call(obj, c)) {
      const v = obj[c];
      if (typeof v === 'string' && v.trim()) return v;
      if (typeof v === 'number' || typeof v === 'boolean') return String(v);
    }
  }
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') {
      const nested = pick(v, candidates, depth + 1);
      if (nested !== undefined) return nested;
    }
  }
  return undefined;
}

export function extractText(payload) {
  // Field names confirmed from Cursor 3.1.15 payloads (2026-04-18):
  //   beforeSubmitPrompt → { prompt, conversation_id, … }
  //   afterAgentResponse → { text, conversation_id, model, … }
  // We keep snake_case and camelCase variants in the list so the hook
  // also works with Claude Code / Aider / future tools without edits.
  const t = pick(payload, [
    // User prompts
    'prompt', 'userPrompt', 'user_prompt', 'request', 'input',
    // Assistant responses (Cursor uses `text`; Claude Code's Stop event
    // uses `last_assistant_message`; others vary)
    'text', 'response', 'reply', 'completion', 'output', 'answer',
    'last_assistant_message', 'lastAssistantMessage',
    // Generic envelopes some frameworks wrap in
    'message', 'content',
  ]);
  return t ?? '';
}

export function extractSessionKey(payload) {
  const id = pick(payload, [
    // Cursor 3.1.15 uses snake_case at top level
    'conversation_id', 'session_id', 'thread_id', 'chat_id',
    // camelCase + short aliases for other frameworks
    'conversationId', 'sessionId', 'threadId', 'chatId', 'convId', 'id',
  ]);
  if (id) return sanitiseSlug(id);
  // No id from the tool? Synthesize a unique, per-invocation key and
  // persist it in a small index file so repeated events from the same
  // shell process share the same session.
  return sanitiseSlug(anonSessionKey());
}

// Generate a fresh anon-session suffix. Uses `crypto.randomBytes`
// (CSPRNG) rather than `Math.random` so the session key is hard to
// predict — the anon-session id is used as both a filesystem path
// segment and a chat:Session URI fragment, so weak entropy is a
// (minor) attack surface for anyone with read access to the user's
// state dir or graph. CodeQL flagged the pre-existing `Math.random`
// path as reachable from inject-session-context.mjs via the
// `extractSessionKey` re-export added in PR #589 round 3; this is
// the fix at the source.
function freshAnonKey() {
  return `anon-${Date.now().toString(36)}-${crypto.randomBytes(6).toString('hex')}`;
}

function anonSessionKey() {
  try {
    const stateDir = path.join(os.homedir(), '.dkg', 'hook-state');
    fs.mkdirSync(stateDir, { recursive: true });
    const idxFile = path.join(stateDir, `anon-session-${process.ppid || process.pid}.txt`);
    if (fs.existsSync(idxFile)) {
      const buf = fs.readFileSync(idxFile, 'utf-8').trim();
      if (buf) return buf;
    }
    const fresh = freshAnonKey();
    fs.writeFileSync(idxFile, fresh, 'utf-8');
    return fresh;
  } catch {
    return freshAnonKey();
  }
}

/** Pull optional metadata Cursor sends that enriches a Session/Turn
 *  without being strictly required. Missing values return undefined so
 *  we can skip emitting the predicate rather than write empty strings. */
function extractMeta(payload) {
  return {
    model: pick(payload, ['model', 'modelId', 'model_id']),
    mode: pick(payload, ['composer_mode', 'mode']),
    generationId: pick(payload, ['generation_id', 'generationId']),
    toolVersion: pick(payload, ['cursor_version', 'client_version', 'tool_version']),
    transcriptPath: pick(payload, ['transcript_path', 'transcriptPath']),
  };
}

export function sanitiseSlug(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, '-').slice(0, 80);
}

// ── RDF helpers ───────────────────────────────────────────────
const LIT = (v, datatype) => {
  const capped = typeof v === 'string' && v.length > LITERAL_CAP
    ? v.slice(0, LITERAL_CAP) + `…[truncated ${v.length - LITERAL_CAP} chars]`
    : String(v);
  const esc = capped
    .replace(/\\/g, '\\\\')
    .replace(/"/g, '\\"')
    .replace(/\n/g, '\\n')
    .replace(/\r/g, '\\r')
    .replace(/\t/g, '\\t');
  if (datatype) return `"${esc}"^^<${datatype}>`;
  return `"${esc}"`;
};
const URI = (u) => u; // daemon's /write expects bare URIs in subject/predicate

const sessionUri = (slug) => `urn:dkg:chat:session:${encodeURIComponent(slug)}`;
const turnUri = (slug, idx) => `urn:dkg:chat:session:${encodeURIComponent(slug)}#turn:${idx}`;

// ── Daemon calls ──────────────────────────────────────────────
async function postJson(api, route, token, body) {
  const res = await fetch(`${api}${route}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) {
    const error = new Error(`${route} → ${res.status}: ${text.slice(0, 300)}`);
    error.status = res.status;
    throw error;
  }
  return text ? JSON.parse(text) : {};
}

/**
 * Low-level write. Each turn gets its own named assertion graph so a
 * write for turn N cannot overwrite the one for turn N-1, and each
 * turn can be promoted/discarded independently.
 */
async function writeTriples(cfg, triples, assertionName = cfg.assertion) {
  return postJson(cfg.api, `/api/knowledge-assets/${encodeURIComponent(assertionName)}/wm/write`, cfg.token, {
    contextGraphId: cfg.project,
    subGraphName: cfg.subGraph,
    quads: triples,
  });
}

export async function shareAssertionAtomically(cfg, assertionName = cfg.assertion) {
  return postJson(cfg.api, `/api/knowledge-assets/${encodeURIComponent(assertionName)}/swm/share`, cfg.token, {
    contextGraphId: cfg.project,
    subGraphName: cfg.subGraph,
  });
}

/** Names over 80 characters are shortened in the middle: they stay unique and end in the turn's number. */
function perTurnAssertionName(cfg, sessionKey, turnIdx) {
  const base = `${cfg.assertion ?? 'chat-log'}-${sessionKey}`;
  const end = `-turn-${turnIdx}`;
  if (base.length + end.length <= 80) return sanitiseSlug(base + end);
  const hash = crypto.createHash('sha256').update(base).digest('hex').slice(0, 12);
  return `${sanitiseSlug(base).slice(0, 67 - end.length)}-${hash}${end}`;
}

const turnNumber = (assertionName) => Number(/-turn-(\d+)$/.exec(assertionName)?.[1]);

/**
 * The two questions asked before a turn is shared: which privacy flags does the
 * session carry, in the caller's own drafts, shared memory or published data?
 * The second one reads the drafts by their place in the store: the first leaves
 * out a draft that the project's records do not name. Both also ask for the turn
 * itself, which is in the drafts then: an answer that has it has read them.
 */
export function privacyQuestions(session, turn) {
  const sparql = `SELECT DISTINCT ?turnSession ?flag WHERE {
      GRAPH ?g {
        { <${turn}> <${P.inSession}> ?turnSession } UNION { <${session}> <${P.privacy}> ?flag }
      }
    }`;
  return [
    { sparql, includeSharedMemory: true, includeContextGraphPartitions: true },
    { sparql, view: 'working-memory' },
  ];
}

/**
 * What the answers (the rows of each) say about sharing the turn. No rows never
 * mean "not private": a node answers that way both when there are none and when
 * it has not confirmed the caller's access to shared memory yet.
 */
export function sharingSetting(answers) {
  const flags = answers.flatMap((rows) => rows ?? []).filter((row) => row.flag)
    .map((row) => String(row.flag).replace(/^"([^"]*)".*$/, '$1').trim().toLowerCase());
  // A session can carry several flags, in no particular order: one "private" is enough.
  if (flags.includes('private')) return { setting: 'private' };
  if (!answers.every(Array.isArray)) return { setting: 'unknown', reason: 'no bindings in the answer' };
  if (!answers.every((rows) => rows.some((row) => row.turnSession))) return { setting: 'unknown', reason: 'the node did not return the turn' };
  if (!flags.length) return { setting: 'unknown', reason: 'the node returned no privacy flag' };
  if (!flags.every((flag) => PRIVACY.includes(flag))) return { setting: 'unknown', reason: 'the flag has an unknown value' };
  return { setting: 'share' };
}

/**
 * Read whether one turn may be shared now.
 *
 *   'private' — a flag in either answer says so. It can come from this hook or
 *               from the operator (a direct write or the node UI).
 *   'share'   — both answers have the turn, and every flag is `team` or `public`.
 *   'unknown' — anything else, a failed question included. The turn waits.
 *
 * Asked for every turn, never cached, so a flag set in mid-session counts.
 */
async function readSharingSetting(cfg, state, assertionName) {
  if (!cfg.privacy) return { setting: 'unknown', reason: cfg.problem };
  const questions = privacyQuestions(state.sessionUri, turnUri(state.sessionKey, turnNumber(assertionName)));
  const answers = await Promise.allSettled(questions.map((question) =>
    postJson(cfg.api, '/api/query', cfg.token, { contextGraphId: cfg.project, subGraphName: cfg.subGraph, ...question })));
  const result = sharingSetting(answers.map(({ value }) => value?.result?.bindings));
  const failed = answers.find(({ status }) => status === 'rejected');
  return failed && result.setting === 'unknown' ? { ...result, reason: failed.reason?.message ?? String(failed.reason) } : result;
}

/** The turn itself cannot be shared. Every other refusal (access, a conflict, a busy node) may pass. */
const REFUSED_FOR_GOOD = [400, 404, 410, 413, 422];

const waitingTurns = (sessionKey) => loadSessionState(sessionKey)?.unshared ?? [];

/** Take one turn off the list as it is on disk now, or move it to its end. */
function takeOffList(sessionKey, name, { tryAgain = false } = {}) {
  updateSessionState(sessionKey, (state) => {
    if (!state.unshared?.includes(name)) return;
    state.unshared = state.unshared.filter((other) => other !== name);
    if (tryAgain) state.unshared.push(name);
    if (!state.unshared.length) delete state.unshared;
  });
}

/**
 * Share the turns of this session that wait in working memory: the one just
 * written, then those held back earlier. The list lives in the session's state
 * file, so a turn stays on it until it is shared, the node refuses it for good
 * or the session turns out to be private. The first turn that has to wait ends
 * the round and goes to the end of the list, so it cannot hold up the others.
 */
async function shareWaitingTurns(cfg, state, newest) {
  const { sessionKey } = state;
  for (const name of [newest, ...waitingTurns(sessionKey).filter((other) => other !== newest)]) {
    const { setting, reason } = await readSharingSetting(cfg, state, name);
    if (setting === 'private') {
      // Noted here, too: the flag's own share may expire before the session ends.
      updateSessionState(sessionKey, (current) => {
        current.private = true;
        delete current.unshared;
      });
      log(`auto-share skipped: session ${sessionKey} is private`);
      return;
    }
    if (setting === 'unknown') {
      takeOffList(sessionKey, name, { tryAgain: true });
      log(`share held: could not read the privacy setting of session ${sessionKey} (${reason}); ` +
        `${waitingTurns(sessionKey).length} turn(s) stay in working memory until a later turn can read it`);
      return;
    }
    // Another hook may have shared this turn or found the session private meanwhile.
    if (!waitingTurns(sessionKey).includes(name)) continue;
    try {
      // Each assertion contains the complete turn and session payload, so share
      // that Knowledge Asset atomically; entity arrays are a retired subset mode.
      await shareAssertionAtomically(cfg, name);
      takeOffList(sessionKey, name);
    } catch (e) {
      const tryAgain = !REFUSED_FOR_GOOD.includes(e.status);
      takeOffList(sessionKey, name, { tryAgain });
      log(`share turn: ${name} was not shared and stays in working memory; ` +
        `${tryAgain ? 'it is tried again after a later turn' : 'the node refused it for good'}: ${e.message}`);
      if (tryAgain) return;
    }
  }
}

// ── Ensure sub-graph exists (no-op if already registered) ─────
async function ensureSubGraph(cfg, name) {
  const target = name ?? cfg.subGraph;
  try {
    await postJson(cfg.api, `/api/sub-graph/create`, cfg.token, {
      contextGraphId: cfg.project,
      subGraphName: target,
    });
  } catch (err) {
    // Already-exists is the 99% case; anything else we log + move on.
    const m = String(err?.message ?? err);
    if (!m.includes('already exists')) log(`ensureSubGraph(${target}): ${m}`);
  }
}

// ── Triple builders ───────────────────────────────────────────
function sessionTriples(cfg, state, payload) {
  const triples = [
    { subject: state.sessionUri, predicate: P.type, object: URI(T.Session) },
    { subject: state.sessionUri, predicate: P.name, object: LIT(`${cfg.tool} session ${state.sessionKey}`) },
    { subject: state.sessionUri, predicate: P.created, object: LIT(state.startedAt, NS.xsd + 'dateTime') },
    { subject: state.sessionUri, predicate: P.speakerTool, object: LIT(cfg.tool) },
  ];
  if (cfg.agent) triples.push({ subject: state.sessionUri, predicate: P.attributed, object: URI(cfg.agent) });
  const meta = extractMeta(payload);
  if (meta.model)       triples.push({ subject: state.sessionUri, predicate: P.model,       object: LIT(meta.model) });
  if (meta.toolVersion) triples.push({ subject: state.sessionUri, predicate: P.toolVersion, object: LIT(meta.toolVersion) });
  return triples;
}

// ── Event handlers ────────────────────────────────────────────

async function handleBeforeSubmitPrompt(payload) {
  const sessionKey = extractSessionKey(payload);
  const state = loadSessionState(sessionKey) ?? newSessionState(sessionKey);
  state.pendingPrompt = extractText(payload) ?? '';
  state.pendingPromptAt = new Date().toISOString();
  // Reserve a UNIQUE turn slot for this prompt. `maxAssignedTurnIndex`
  // is monotonic — it advances on every beforeSubmitPrompt and is
  // never rolled back, even when a previous afterAgentResponse write
  // fails. That's the contract `inject-session-context.mjs` relies on
  // to predict a turn URI that capture-chat will write to exactly
  // once: if turn N+1's write fails, the slot is ABANDONED (graph
  // gap) and the next prompt is assigned slot N+2, so annotations
  // emitted against #turn:N+1 can never be silently re-attributed to
  // a later, content-different turn. See Codex PR #589 finding 1.
  //
  // Back-compat: older state files lack `maxAssignedTurnIndex`; the
  // Math.max() seed keeps numbering monotonic across the upgrade.
  state.maxAssignedTurnIndex = Math.max(
    state.maxAssignedTurnIndex ?? 0,
    state.turnIndex ?? 0,
  ) + 1;
  state.pendingTurnIndex = state.maxAssignedTurnIndex;
  saveSessionState(sessionKey, state);
  log(`queued prompt (${state.pendingPrompt.length} chars) for session ${sessionKey} as turn #${state.pendingTurnIndex}`);
}

async function handleAfterAgentResponse(cfg, payload) {
  const sessionKey = extractSessionKey(payload);
  const state = loadSessionState(sessionKey) ?? newSessionState(sessionKey);
  // Consume the slot reserved by handleBeforeSubmitPrompt. This is
  // unique per prompt by construction (see the comment there). Older
  // state files written before the maxAssignedTurnIndex contract was
  // introduced won't have `pendingTurnIndex`; fall back to the legacy
  // turnIndex+1 calc so an in-flight upgrade doesn't lose a turn.
  // We DON'T advance turnIndex yet — only after writeTriples()
  // succeeds — so reads of state.turnIndex elsewhere still reflect
  // "last successfully committed turn".
  const idx = state.pendingTurnIndex ?? (state.turnIndex + 1);
  const turn = turnUri(sessionKey, idx);
  const now = new Date().toISOString();
  const userText = state.pendingPrompt ?? '';
  const asstText = extractText(payload) ?? '';
  const meta = extractMeta(payload);
  const hash = crypto.createHash('sha256').update(userText + '\0' + asstText).digest('hex').slice(0, 32);

  // A private setting counts at once for every turn not shared yet, and for the
  // rest of the session, also when a call to the node fails below.
  if (cfg.privacy === 'private' && !state.private) {
    updateSessionState(sessionKey, (current) => {
      current.private = true;
      delete current.unshared;
    });
  }
  if (state.private) cfg = { ...cfg, privacy: 'private' };

  if (!cfg.project) {
    log(`turn #${idx} was not stored: no project is known${cfg.problem ? ` (${cfg.problem})` : ''}`);
    return;
  }
  await ensureSubGraph(cfg);

  // Bootstrap: the V9 `sessionStart` hook is retired, so the first turn
  // that is stored also emits the Session triples, so the UI / MCP always
  // sees a proper `chat:Session` entity pointing to its `chat:Turn`s. It is
  // written once the privacy setting is known.
  const bootstrapSession = !state.sessionWritten && cfg.privacy !== null;
  const triples = [
    { subject: turn, predicate: P.type, object: URI(T.Turn) },
    { subject: turn, predicate: P.inSession, object: URI(state.sessionUri) },
    { subject: turn, predicate: P.turnIndex, object: LIT(idx, NS.xsd + 'integer') },
    { subject: turn, predicate: P.created, object: LIT(now, NS.xsd + 'dateTime') },
    { subject: turn, predicate: P.contentHash, object: LIT(hash) },
    { subject: turn, predicate: P.speakerTool, object: LIT(cfg.tool) },
  ];
  if (userText) triples.push({ subject: turn, predicate: P.userPrompt, object: LIT(userText) });
  if (asstText) triples.push({ subject: turn, predicate: P.assistantResponse, object: LIT(asstText) });
  if (cfg.agent) triples.push({ subject: turn, predicate: P.attributed, object: URI(cfg.agent) });
  if (meta.model)          triples.push({ subject: turn, predicate: P.model,          object: LIT(meta.model) });
  if (meta.mode)           triples.push({ subject: turn, predicate: P.composerMode,   object: LIT(meta.mode) });
  if (meta.generationId)   triples.push({ subject: turn, predicate: P.generationId,   object: LIT(meta.generationId) });
  if (meta.toolVersion)    triples.push({ subject: turn, predicate: P.toolVersion,    object: LIT(meta.toolVersion) });
  if (meta.transcriptPath) triples.push({ subject: turn, predicate: P.transcriptPath, object: LIT(meta.transcriptPath) });
  // When nothing could be extracted (unfamiliar payload shape) stash
  // the raw JSON so we can post-hoc reconstruct turns once we see real
  // data.
  if (!userText && !asstText) {
    try {
      triples.push({ subject: turn, predicate: P.rawPayload, object: LIT(JSON.stringify(payload)) });
    } catch {
      /* payload wasn't JSON-serialisable; give up */
    }
  }

  // Also keep session `modified` fresh so timelines sort correctly.
  triples.push({ subject: state.sessionUri, predicate: P.modified, object: LIT(now, NS.xsd + 'dateTime') });
  if (bootstrapSession) triples.push(...sessionTriples(cfg, state, payload));
  if (cfg.privacy) {
    // Every turn carries the session's flag: an earlier share or draft that has
    // it can be gone by now, and without any flag no turn is shared.
    triples.push({ subject: state.sessionUri, predicate: P.privacy, object: LIT(cfg.privacy) });
  }

  let writeOk = false;
  const turnAssertion = perTurnAssertionName(cfg, sessionKey, idx);
  try {
    await writeTriples(cfg, triples, turnAssertion);
    writeOk = true;
    log(`wrote turn #${idx} for session ${sessionKey}${bootstrapSession ? ' (bootstrapped session)' : ''}`);
  } catch (err) {
    // Slot idx is ABANDONED — `maxAssignedTurnIndex` was already
    // advanced past it in handleBeforeSubmitPrompt, so the NEXT
    // beforeSubmitPrompt reserves a strictly greater
    // pendingTurnIndex and #turn:${idx} can never be re-used for a
    // different prompt. Annotations the agent emitted against
    // #turn:${idx} during the failed exchange become dangling
    // references (a chat:Turn that was never persisted), which graph
    // consumers can recover; the prior "retry the same slot with the
    // next prompt" behaviour silently misattributed those
    // annotations to whichever turn next wrote to the slot. See
    // Codex PR #589 finding 1. We deliberately do NOT clear
    // pendingPrompt / pendingTurnIndex here so post-mortem logs and
    // future "show me uncommitted turns" tooling can still see what
    // was lost.
    log(`turn write failed (turn #${idx} abandoned; slot will not be reused): ${err?.message ?? err}`);
  }

  // Saved before the node is asked about sharing: if the hook is stopped while
  // it waits, the turn is still on the list.
  updateSessionState(sessionKey, (current) => {
    current.lastEventAt = now;
    if (!writeOk) return;
    current.turnIndex = Math.max(current.turnIndex ?? 0, idx);
    // The next prompt may be waiting already; its text and number stay.
    if ((current.pendingTurnIndex ?? idx) === idx) {
      current.pendingPrompt = null;
      current.pendingTurnIndex = null;
    }
    if (bootstrapSession) current.sessionWritten = true;
    // With auto-share off or a private setting nothing waits, including turns held back before.
    if (cfg.autoShare && !current.private) {
      current.unshared = [...new Set([...(current.unshared ?? []), turnAssertion])];
    } else delete current.unshared;
  });
  if (writeOk && cfg.privacy === 'private') log(`auto-share skipped: session ${sessionKey} is private`);
  else if (writeOk && cfg.autoShare) await shareWaitingTurns(cfg, state, turnAssertion);
  return writeOk;
}

// ── Main dispatch ─────────────────────────────────────────────
//
// Self-execute only when invoked directly (avoids running the IIFE
// when the module is imported by a test).
const isMainModule = (() => {
  try {
    if (!process.argv[1]) return false;
    return fileURLToPath(import.meta.url) === path.resolve(process.argv[1]);
  } catch {
    return false;
  }
})();

if (isMainModule) (async () => {
  const payload = await readStdinJson();
  const cfg = EVENT === 'beforeSubmitPrompt' || EVENT === 'UserPromptSubmit' ? null : loadConfig();
  if (cfg) log(`cfg: api=${cfg.api} project=${cfg.project} agent=${cfg.agent} token=${cfg.token ? '[set]' : '[empty]'} autoShare=${cfg.autoShare}${cfg.problem ? `; ${cfg.problem}` : ''}`);
  try {
    switch (EVENT) {
      // Cursor native events + Claude Code equivalents:
      //   beforeSubmitPrompt  ≡ UserPromptSubmit   (prompt stashed for turn)
      //   afterAgentResponse  ≡ Stop               (assistant finished responding)
      //
      // The V9 `sessionStart` / `sessionEnd` events are retired —
      // see the file-header docblock for rationale. Hook configs
      // referencing them are no-ops.
      case 'beforeSubmitPrompt':
      case 'UserPromptSubmit':
        await handleBeforeSubmitPrompt(payload);
        break;
      case 'afterAgentResponse':
      case 'Stop':
        await handleAfterAgentResponse(cfg, payload);
        break;
      default:
        log(`unknown or retired event: ${EVENT}`);
    }
  } catch (err) {
    log(`handler error: ${err?.stack ?? err?.message ?? err}`);
  }
  // Emit empty `{}` per fail-open contract — no `additionalContext`
  // injection in V10 (the V9 prompt-injection sub-system is retired).
  process.stdout.write('{}\n');
  process.exit(0);
})();
