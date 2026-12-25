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

/** What the node does with the next privacy question or share. */
type Reply = { status: number; body: unknown } | 'silent';
const flags = (...values: string[]): Reply =>
  ({ status: 200, body: { result: { bindings: values.map((value) => ({ p: `"${value}"` })) } } });
const notMarked = flags('team');
const stillLoading: Reply = { status: 503, body: { error: 'still loading', retryable: true } };
const accepted: Reply = { status: 200, body: { swmShared: true } };

let root: string;
let server: http.Server;
let api: string;
let questions: Reply[];
let shareReplies: Reply[];
let asked: number;
let shared: string[];

beforeEach(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'dkg-capture-held-'));
  fs.mkdirSync(path.join(root, '.dkg'));
  questions = [];
  shareReplies = [];
  asked = 0;
  shared = [];
  server = http.createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      let reply: Reply = { status: 200, body: {} };
      if (req.url === '/api/query') {
        asked += 1;
        reply = questions.shift() ?? notMarked;
      } else if (req.url?.endsWith('/swm/share')) {
        reply = shareReplies.shift() ?? accepted;
        if (reply !== 'silent' && reply.status === 200) shared.push(req.url.split('/').at(-3)!);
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

function workspace(settings: { autoShare?: boolean; privacy?: string } = {}) {
  fs.writeFileSync(path.join(root, '.dkg', 'config.yaml'), [
    'contextGraph: team-cg',
    `autoShare: ${settings.autoShare ?? true}`,
    'capture:',
    `  privacy: ${settings.privacy ?? 'team'}`,
    '',
  ].join('\n'));
}

function startHook(event: string, payload: Record<string, unknown>): ChildProcess {
  const child = spawn(process.execPath, [HOOK, event], {
    env: {
      PATH: process.env.PATH,
      HOME: root,
      USERPROFILE: root,
      DKG_WORKSPACE: root,
      DKG_API: api,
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
const state = () => JSON.parse(fs.readFileSync(path.join(root, '.cache', 'dkg-mcp', 'sessions', 's1.json'), 'utf8'));

describe('capture-chat: a turn is shared once the privacy setting is known', () => {
  it('holds a turn while the node is loading and shares it after a later turn', async () => {
    questions = [stillLoading];
    await turn(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toEqual([name(1)]);
    expect(hookLog()).toContain('share held: could not read the privacy setting of session s1');
    expect(hookLog()).not.toContain('is private');

    await turn(2);
    expect(shared).toEqual([name(1), name(2)]);
    expect(state().unshared).toBeUndefined();
  });

  it('never shares a held turn when the session turns out to be private', async () => {
    questions = [stillLoading, flags('private')];
    await turn(1);
    await turn(2);
    expect(shared).toEqual([]);
    expect(state().unshared).toBeUndefined();
    expect(hookLog()).toContain('auto-share skipped: session s1 is private');

    // Marked private is final for those turns, whatever is read later.
    await turn(3);
    expect(shared).toEqual([name(3)]);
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

  it('keeps a turn on the list when the hook is stopped while the question is open', async () => {
    questions = ['silent'];
    await finished(startHook('beforeSubmitPrompt', { prompt: 'question 1' }));
    const hook = startHook('afterAgentResponse', { text: 'answer 1' });
    await vi.waitFor(() => expect(asked).toBe(1), { timeout: 10_000 });
    hook.kill();
    await finished(hook);
    expect(shared).toEqual([]);

    await turn(2);
    expect(shared).toEqual([name(1), name(2)]);
  });

  it('keeps a session private when any of its flags says so', async () => {
    questions = [flags('team', 'private')];
    await turn(1);
    expect(shared).toEqual([]);
    expect(hookLog()).toContain('auto-share skipped: session s1 is private');
  });

  it('shares nothing of a session that is private by the workspace default', async () => {
    // The session's own flag is still in working memory, so the node answers with none.
    workspace({ privacy: 'private' });
    questions = [flags()];
    await turn(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toBeUndefined();

    // A flag the node does hold speaks for the session.
    questions = [flags('team')];
    await turn(2);
    expect(shared).toEqual([name(2)]);
  });

  it('shares a session that is not marked anywhere under the team default', async () => {
    questions = [flags()];
    await turn(1);
    expect(shared).toEqual([name(1)]);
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

  it('keeps a turn whose share may pass next time, without holding up the others', async () => {
    shareReplies = [stillLoading];
    await turn(1);
    expect(shared).toEqual([]);
    expect(state().unshared).toEqual([name(1)]);

    shareReplies = [stillLoading];
    await turn(2);
    expect(state().unshared).toEqual([name(2), name(1)]);

    await turn(3);
    expect(shared).toEqual([name(2), name(1), name(3)]);
  });

  it('drops a turn whose share the node refuses for good', async () => {
    shareReplies = [{ status: 404, body: { error: 'no such knowledge asset' } }];
    await turn(1);
    expect(state().unshared).toBeUndefined();
    expect(hookLog()).toContain('share turn:');
  });
});
