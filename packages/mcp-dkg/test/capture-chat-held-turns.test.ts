/**
 * The capture hook shares a turn once the session's privacy setting is known.
 * Runs the hook the way an editor does (one process per event) against a small
 * stand-in for the node's HTTP API.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const HOOK = fileURLToPath(new URL('../hooks/capture-chat.mjs', import.meta.url));

const CHAT = 'http://dkg.io/ontology/chat/';
const SESSION = 'urn:dkg:chat:session:s1';

type Triple = { subject: string; predicate: string; object: string };
/** What the node does with the next question or share instead of its usual answer. */
type Reply = { status: number; body: unknown } | 'silent';
const stillLoading: Reply = { status: 503, body: { error: 'still loading', retryable: true } };
/** A caller whose access is not confirmed yet gets an ordinary answer without rows. */
const notConfirmed: Reply = { status: 200, body: { result: { type: 'bindings', bindings: [] } } };

let root: string;
let server: http.Server;
let api: string;
let drafts: Map<string, Triple[]>;
/** Drafts that the project's records do not name. */
let unlisted: Set<string>;
let sharedMemory: Triple[];
let writeReplies: Reply[];
let questions: Reply[];
/** The same for the question that reads only the drafts (`view: 'working-memory'`). */
let draftQuestions: Reply[];
let shareReplies: Reply[];
let asked: number;
let shared: string[];
/** Called while a question is open, before it is answered. */
let onQuestion: (() => void | Promise<void>) | undefined;
let project: string | undefined;

/**
 * Answers a question from what was written and shared: drafts only for the
 * working-memory view, or for a GRAPH variable with `includeContextGraphPartitions`
 * when the project's records name them, as the query engine does.
 */
function answer(body: Record<string, unknown>): Reply {
  if (body.contextGraphId !== 'team-cg' || body.subGraphName !== 'chat') return notConfirmed;
  const sparql = String(body.sparql);
  const seen = body.includeSharedMemory === true ? [...sharedMemory] : [];
  const inView = body.view === 'working-memory';
  if (inView || (body.includeContextGraphPartitions === true && /GRAPH \?\w+/.test(sparql))) {
    seen.push(...[...drafts].filter(([asset]) => inView || !unlisted.has(asset)).flatMap(([, triples]) => triples));
  }
  // Every pattern has the form `<subject> <predicate> ?name`.
  const bindings = [...sparql.matchAll(/<([^>]+)> <([^>]+)> \?(\w+)/g)].flatMap(([, subject, predicate, name]) => seen
    .filter((triple) => triple.subject === subject && triple.predicate === predicate)
    .map((triple) => ({ [name]: triple.object })));
  return { status: 200, body: { result: { type: 'bindings', bindings } } };
}

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-capture-held-'));
  fs.mkdirSync(path.join(root, '.dkg'));
  drafts = new Map();
  unlisted = new Set();
  sharedMemory = [];
  writeReplies = [];
  questions = [];
  draftQuestions = [];
  shareReplies = [];
  onQuestion = undefined;
  project = 'team-cg';
  asked = 0;
  shared = [];
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', async () => {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
      const asset = decodeURIComponent(req.url?.split('/').at(-3) ?? '');
      let reply: Reply = { status: 200, body: {} };
      if (req.url === '/api/query' && body.view === 'working-memory') {
        reply = draftQuestions.shift() ?? answer(body);
      } else if (req.url === '/api/query') {
        asked += 1;
        await onQuestion?.();
        reply = questions.shift() ?? answer(body);
      } else if (req.url?.endsWith('/wm/write')) {
        reply = writeReplies.shift() ?? reply;
        if (reply !== 'silent' && reply.status === 200) drafts.set(asset, [...(drafts.get(asset) ?? []), ...body.quads]);
      } else if (req.url?.endsWith('/swm/share')) {
        reply = shareReplies.shift() ?? { status: 200, body: { swmShared: true } };
        if (reply !== 'silent' && reply.status === 200) {
          shared.push(asset);
          sharedMemory.push(...(drafts.get(asset) ?? []));
          drafts.delete(asset);
        }
      }
      if (reply === 'silent') return;
      res.writeHead(reply.status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(reply.body));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  api = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  workspace();
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  fs.rmSync(root, { recursive: true, force: true });
});

const configFile = () => path.join(root, '.dkg', 'config.yaml');
const configure = (...lines: string[]) => fs.writeFileSync(configFile(), ['contextGraph: team-cg', ...lines, ''].join('\n'));

function workspace(settings: { autoShare?: boolean; privacy?: string } = {}) {
  configure(`autoShare: ${settings.autoShare ?? true}`, 'capture:', `  privacy: ${settings.privacy ?? 'team'}`);
}

function startHook(event: string, payload: Record<string, unknown>): ChildProcess {
  const child = spawn(process.execPath, [HOOK, event], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      USERPROFILE: root,
      DKG_WORKSPACE: root,
      DKG_API: api,
      ...(project ? { DKG_PROJECT: project } : {}),
      DKG_CAPTURE_LOG: path.join(root, 'hook.log'),
    },
    stdio: ['pipe', 'ignore', 'inherit'],
  });
  child.stdin!.end(JSON.stringify({ conversation_id: 's1', ...payload }));
  return child;
}

const finished = (child: ChildProcess) => new Promise<void>((resolve) => child.on('exit', () => resolve()));

async function turn(number: number) {
  await finished(startHook('beforeSubmitPrompt', { prompt: `question ${number}` }));
  await finished(startHook('afterAgentResponse', { text: `answer ${number}` }));
}

const name = (number: number) => `chat-log-s1-turn-${number}`;
const hookLog = () => fs.readFileSync(path.join(root, 'hook.log'), 'utf8');
const stateDir = () => path.join(root, '.cache', 'dkg-mcp', 'sessions');
const stateFile = () => path.join(stateDir(), 's1.json');
const state = () => JSON.parse(fs.readFileSync(stateFile(), 'utf8'));
const editState = (change: (state: Record<string, any>) => void) => {
  const current = state();
  change(current);
  fs.writeFileSync(stateFile(), JSON.stringify(current));
};
/** The operator sets a flag with a direct write to a draft of their own. */
const flagInDraft = (value: string) =>
  drafts.set('my-flag', [{ subject: SESSION, predicate: `${CHAT}privacy`, object: `"${value}"` }]);
const flagsIn = (asset: string) => (drafts.get(asset) ?? [])
  .filter((triple) => triple.subject === SESSION && triple.predicate === `${CHAT}privacy`).map((triple) => triple.object);

describe('capture-chat: a turn is shared once the hook knows that the session is not private', () => {
  it('shares every turn of a team session', async () => {
    await turn(1);
    await turn(2);
    expect(shared).toEqual([name(1), name(2)]);
    expect(state().unshared).toBeUndefined();
  });

  it('holds a turn while the node is loading and shares it after a later turn', async () => {
    questions = [stillLoading];
    await turn(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toEqual([name(1)]);
    expect(hookLog()).toContain('share held: could not read the privacy setting of session s1');
    expect(hookLog()).not.toContain('is private');

    await turn(2);
    expect(shared).toEqual([name(2), name(1)]);
    expect(state().unshared).toBeUndefined();
  });

  it('holds a turn when the node answers without rows, as for access it has not confirmed', async () => {
    questions = [notConfirmed];
    await turn(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toEqual([name(1)]);

    flagInDraft('private');
    await turn(2);
    expect(shared).toEqual([]);
    expect(state().unshared).toBeUndefined();
    expect(hookLog()).toContain('auto-share skipped: session s1 is private');
  });

  it('shares nothing while the question keeps failing', async () => {
    questions = [stillLoading, { status: 500, body: {} }, { status: 200, body: {} }];
    await turn(1);
    await turn(2);
    await turn(3);
    expect(shared).toEqual([]);
    expect(state().unshared).toEqual([name(1), name(2), name(3)]);
    expect(hookLog()).toContain('3 turn(s) stay in working memory');
  });

  it.each([['fails', stillLoading, 'still loading'], ['has no rows', notConfirmed, 'did not return the turn']])(
    'holds a turn when the read of working memory %s', async (_case, reply, reason) => {
      draftQuestions = [reply];
      await turn(1);
      expect(shared).toEqual([]);
      expect(state().unshared).toEqual([name(1)]);
      expect(hookLog()).toContain(reason);
      await turn(2);
      expect(shared).toEqual([name(2), name(1)]);
    });

  it('holds a turn when the answer has a flag but not the turn, so the drafts were not read', async () => {
    questions = [{ status: 200, body: { result: { bindings: [{ flag: '"team"' }] } } }];
    await turn(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toEqual([name(1)]);
  });

  it('keeps a turn on the list when the hook is stopped while the question is open', async () => {
    questions = ['silent'];
    await finished(startHook('beforeSubmitPrompt', { prompt: 'question 1' }));
    const hook = startHook('afterAgentResponse', { text: 'answer 1' });
    await vi.waitFor(() => expect(asked).toBe(1), { timeout: 10_000 });
    hook.kill();
    await finished(hook);
    expect(shared).toEqual([]);

    await turn(2);
    expect(shared).toEqual([name(2), name(1)]);
  });

  it('writes the session with the first turn that can be stored', async () => {
    writeReplies = [stillLoading];
    await turn(1);
    expect(drafts.size).toBe(0);
    await turn(2);
    await turn(3);
    expect(shared).toEqual([name(2), name(3)]);
  });
});

describe('capture-chat: the flag of a long session', () => {
  it('shares later turns after the share with the first flag has expired', async () => {
    await turn(1);
    sharedMemory = [];
    await turn(2);
    expect(shared).toEqual([name(1), name(2)]);
  });

  it('shares later turns after the first draft was thrown away', async () => {
    questions = [stillLoading];
    await turn(1);
    drafts.delete(name(1));
    await turn(2);
    expect(shared).toEqual([name(2)]);
    expect(state().unshared).toEqual([name(1)]);
  });

  it('stays private after the private flag itself is gone', async () => {
    flagInDraft('private');
    await turn(1);
    drafts.clear();
    await turn(2);
    expect(shared).toEqual([]);
    expect(flagsIn(name(2))).toEqual(['"private"']);
  });
});

describe('capture-chat: a private session', () => {
  it.each(['private', '"private"@en', '"private"^^<http://www.w3.org/2001/XMLSchema#string>'])(
    'counts a flag that is only in a draft (%s)', async (value) => {
      await turn(1);
      drafts.set('my-flag', [{ subject: SESSION, predicate: `${CHAT}privacy`, object: value.includes('"') ? value : `"${value}"` }]);
      await turn(2);
      expect(shared).toEqual([name(1)]);
      expect(state().unshared).toBeUndefined();
      expect(hookLog()).toContain('auto-share skipped: session s1 is private');
    });

  it('counts a flag that only the working-memory view returns', async () => {
    unlisted.add('my-flag');
    flagInDraft('private');
    await turn(1);
    expect(shared).toEqual([]);
    expect(state()).toMatchObject({ private: true });
  });

  it('counts a private flag from one answer when the other question fails', async () => {
    flagInDraft('private');
    questions = [stillLoading];
    await turn(1);
    expect(state()).toMatchObject({ private: true });
    editState((current) => { delete current.private; });
    draftQuestions = [stillLoading];
    await turn(2);
    expect(state()).toMatchObject({ private: true });
    expect(shared).toEqual([]);
  });

  it('holds a turn when the flag has a value the hook does not know', async () => {
    flagInDraft('friends');
    await turn(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toEqual([name(1)]);
  });

  it('stays private when the setting is private for the first turn and team later', async () => {
    workspace({ privacy: 'private' });
    await turn(1);
    expect(flagsIn(name(1))).toEqual(['"private"']);
    workspace();
    await turn(2);
    // The flag in the graph is enough, without the hook's own note of it.
    editState((current) => { delete current.private; });
    await turn(3);
    expect(shared).toEqual([]);
    expect(state().unshared).toBeUndefined();
  });

  it('counts a private setting from the turn it is set on, held turns included', async () => {
    await turn(1);
    questions = [stillLoading];
    await turn(2);
    expect(state().unshared).toEqual([name(2)]);

    workspace({ privacy: 'private' });
    await turn(3);
    expect(flagsIn(name(3))).toEqual(['"private"']);
    workspace();
    await turn(4);
    expect(shared).toEqual([name(1)]);
    expect(state().unshared).toBeUndefined();
  });

  it('counts a private setting even when that turn cannot be stored', async () => {
    questions = [stillLoading];
    await turn(1);
    workspace({ privacy: 'private' });
    writeReplies = [stillLoading];
    await turn(2);
    workspace();
    await turn(3);
    expect(shared).toEqual([]);
  });

  it('asks again before each held turn', async () => {
    questions = [stillLoading, stillLoading];
    await turn(1);
    await turn(2);
    asked = 0;
    onQuestion = () => { if (asked === 2) flagInDraft('private'); };
    await turn(3);
    expect(shared).toEqual([name(3)]);
    expect(asked).toBe(2);
    expect(state().unshared).toBeUndefined();
  });
});

describe('capture-chat: the workspace settings', () => {
  it.each([
    ['capture.defaultPrivacy', ['capture:', '  defaultPrivacy: private']],
    ['an inline capture', ['capture: { privacy: private }']],
    ['a capital letter', ['capture:', '  privacy: Private']],
    ['capture.autoShare', ['capture:', '  autoShare: false']],
    ['capture.autoShare under a top-level true', ['autoShare: true', 'capture:', '  autoShare: false']],
    ['a top-level false over capture.autoShare', ['autoShare: false', 'capture:', '  autoShare: true']],
    ['autoShare as text', ['autoShare: "false"']],
    ['autoShare: no', ['autoShare: no']],
  ])('honours %s', async (_label, lines) => {
    configure(...lines);
    await turn(1);
    expect([...drafts.keys()]).toEqual([name(1)]);
    expect(shared).toEqual([]);
    expect(state().unshared).toBeUndefined();
  });

  it.each([
    ['broken YAML', () => fs.writeFileSync(configFile(), 'contextGraph: team-cg\ncapture: { privacy: private')],
    ['a list', () => fs.writeFileSync(configFile(), '- private\n')],
    ['a capture that is no list of settings', () => configure('capture: private')],
    ['an unknown value', () => configure('capture:', '  privacy: friends')],
    ['a folder in its place', () => { fs.rmSync(configFile()); fs.mkdirSync(configFile()); }],
  ])('holds turns with %s and shares them once the settings can be read', async (_label, spoil) => {
    spoil();
    await turn(1);
    expect(asked).toBe(0);
    expect(shared).toEqual([]);
    expect(state().unshared).toEqual([name(1)]);
    expect(flagsIn(name(1))).toEqual([]);
    expect(hookLog()).toMatch(/share held: .*config\.yaml/);

    fs.rmSync(configFile(), { recursive: true });
    workspace();
    await turn(2);
    expect(shared).toEqual([name(2), name(1)]);
  });

  it('says that a turn was not stored when the settings cannot be read and no project is known', async () => {
    fs.writeFileSync(configFile(), 'contextGraph: team-cg\nnode: { token: my-secret');
    project = undefined;
    await turn(1);
    expect(drafts.size).toBe(0);
    expect(hookLog()).toMatch(/turn #1 was not stored: no project is known \(could not read .*config\.yaml/);
    expect(hookLog()).not.toContain('share held');
    // The log names the line, never what the file says there.
    expect(hookLog()).toContain('not valid YAML (line 2)');
    expect(hookLog()).not.toContain('my-secret');
  });

  it('names the settings problem when the turn cannot be stored either', async () => {
    fs.writeFileSync(configFile(), '- private\n');
    writeReplies = [{ status: 401, body: { error: 'Unauthorized' } }];
    await turn(1);
    expect(hookLog()).toContain('turn write failed');
    expect(hookLog()).toMatch(/could not read .*config\.yaml: not a list of settings/);
  });

  it.each(['my-secret-token', '/no/such/my-secret-token', '[my-secret-token]'])(
    'names the setting, not its value, when the token file cannot be read (%s)', async (value) => {
      configure('node:', `  tokenFile: ${value}`);
      await turn(1);
      expect(hookLog()).toContain('the file named by node.tokenFile could not be read');
      expect(hookLog()).not.toContain('my-secret');
    });

  it('leaves a user name and password in the API address out of the log', async () => {
    const { host } = new URL(api);
    api = `http://me:my-s@cret@${host}`;
    await turn(1);
    expect(hookLog()).toContain(`api=http://${host} `);
    // The error of the failed call names the address, too.
    expect(hookLog()).toMatch(/turn write failed.*http/);
    expect(hookLog()).not.toMatch(/me:|my-s|cret/);
  });

  it('asks nothing and holds nothing with autoShare off', async () => {
    questions = [stillLoading];
    await turn(1);
    workspace({ autoShare: false });
    await turn(2);
    expect(asked).toBe(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toBeUndefined();
  });
});

describe('capture-chat: two hooks of one session at once', () => {
  it('keeps what another hook wrote while this one waited for the node', async () => {
    await turn(1);
    await finished(startHook('beforeSubmitPrompt', { prompt: 'question 2' }));
    // While turn 2 is being answered for, another hook holds a turn and the next prompt arrives.
    onQuestion = () => {
      onQuestion = undefined;
      editState((current) => Object.assign(current, {
        unshared: [...(current.unshared ?? []), name(9)], pendingPrompt: 'question 10', pendingTurnIndex: 10, maxAssignedTurnIndex: 10,
      }));
    };
    await finished(startHook('afterAgentResponse', { text: 'answer 2' }));
    expect(shared).toEqual([name(1), name(2)]);
    expect(state()).toMatchObject({ unshared: [name(9)], pendingPrompt: 'question 10', pendingTurnIndex: 10 });
  });

  it('shares a turn that is held while an earlier hook is still sharing', async () => {
    questions = [stillLoading, stillLoading, stillLoading];
    for (const number of [1, 2, 3]) await turn(number);
    // The hook of turn 4 is about to share the held turns when turn 5 is captured and held.
    onQuestion = async () => {
      onQuestion = undefined;
      questions = [stillLoading];
      await turn(5);
    };
    await turn(4);
    expect(state().unshared).toEqual([name(5)]);
    await turn(6);
    expect([...shared].sort()).toEqual([1, 2, 3, 4, 5, 6].map(name));
    expect(state().unshared).toBeUndefined();
  });

  it('keeps a prompt that arrives while the turn before it is stored', async () => {
    await finished(startHook('beforeSubmitPrompt', { prompt: 'question 1' }));
    writeReplies = ['silent'];
    const first = startHook('afterAgentResponse', { text: 'answer 1' });
    await vi.waitFor(() => expect(writeReplies).toEqual([]), { timeout: 10_000 });
    await finished(startHook('beforeSubmitPrompt', { prompt: 'question 2' }));
    server.closeAllConnections();
    await finished(first);
    expect(state()).toMatchObject({ pendingPrompt: 'question 2', pendingTurnIndex: 2 });
  });

  it('does not share or list a turn again that another hook took off the list', async () => {
    onQuestion = () => { onQuestion = undefined; editState((current) => { delete current.unshared; }); };
    await turn(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toBeUndefined();
  });
});

describe('capture-chat: a state file that cannot be parsed', () => {
  it('is kept, and its held turns and turn numbers go on', async () => {
    questions = [stillLoading];
    await turn(1);
    const broken = `${fs.readFileSync(stateFile(), 'utf8').trimEnd().slice(0, -1)}, "lastEv`;
    fs.writeFileSync(stateFile(), broken);
    await turn(2);
    expect(shared).toEqual([name(2), name(1)]);
    const kept = fs.readdirSync(stateDir()).filter((file) => file.includes('.broken-'));
    expect(kept).toHaveLength(1);
    expect(fs.readFileSync(path.join(stateDir(), kept[0]), 'utf8')).toBe(broken);
    expect(hookLog()).toContain(`still waiting to be shared: ${name(1)}`);
  });

  it('keeps a session private that a private setting made so', async () => {
    workspace({ privacy: 'private' });
    writeReplies = [stillLoading];
    await turn(1);
    fs.writeFileSync(stateFile(), fs.readFileSync(stateFile(), 'utf8').slice(0, -1));
    workspace();
    await turn(2);
    expect(shared).toEqual([]);
    expect(flagsIn(name(2))).toEqual(['"private"']);
  });

  it('gives an empty file no turn number that was used before', async () => {
    await turn(1);
    fs.writeFileSync(stateFile(), '');
    await turn(2);
    expect(shared[0]).toBe(name(1));
    expect(Number(/-turn-(\d+)$/.exec(shared[1])![1])).toBeGreaterThan(1_000_000);
    expect(hookLog()).toContain('none that could be read');
  });

  it('leaves no temporary file behind', async () => {
    await turn(1);
    expect(fs.readdirSync(stateDir())).toEqual(['s1.json']);
  });
});

describe('capture-chat: a share the node refuses', () => {
  it.each([401, 403, 409, 429, 503])('tries again after a later turn (%d), without holding up the others', async (status) => {
    const refused: Reply = { status, body: { error: 'not now' } };
    shareReplies = [refused];
    await turn(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toEqual([name(1)]);
    expect(hookLog()).toContain(`${name(1)} was not shared and stays in working memory; it is tried again after a later turn`);

    shareReplies = [{ status: 200, body: {} }, refused];
    await turn(2);
    expect(shared).toEqual([name(2)]);
    expect(state().unshared).toEqual([name(1)]);

    await turn(3);
    expect(shared).toEqual([name(2), name(3), name(1)]);
    expect(state().unshared).toBeUndefined();
  });

  it.each([400, 404, 413])('drops a turn the node refuses for good (%d)', async (status) => {
    shareReplies = [{ status, body: { error: 'no such knowledge asset' } }];
    await turn(1);
    expect(state().unshared).toBeUndefined();
    expect(hookLog()).toContain('the node refused it for good');
  });
});

it('gives each turn of a session with a long id a Knowledge Asset of its own', async () => {
  const id = 'long-'.repeat(20);
  for (const number of [1, 2]) {
    await finished(startHook('beforeSubmitPrompt', { conversation_id: id, prompt: `question ${number}` }));
    await finished(startHook('afterAgentResponse', { conversation_id: id, text: `answer ${number}` }));
  }
  expect(new Set(shared).size).toBe(2);
  expect(shared.map((asset) => asset.length)).toEqual([80, 80]);
  expect(shared.map((asset) => asset.slice(-7))).toEqual(['-turn-1', '-turn-2']);
});
