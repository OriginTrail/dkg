/**
 * A token kept in a file goes to this computer or to the address its own source
 * names, never to another one that the environment or a command selects.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createServer } from 'node:http';
import { describeConfig, loadConfig, resolveCredential } from '../src/config.js';
import { DkgClient } from '../src/client.js';
import { registerHealthTools } from '../src/tools/health.js';
import { isThisComputer, mayReceiveFileToken } from '../src/token-address.js';
// @ts-expect-error - the hooks are plain .mjs
import { mayReceiveFileToken as hookMayReceiveFileToken } from '../hooks/token-address.mjs';
import { FakeClient, FakeServer } from './harness.js';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  // Two addresses that this computer has in these tests, and a link-local one.
  const networkInterfaces = () => ({ en0: [
    { family: 'IPv4', address: '192.0.2.44' }, { family: 'IPv6', address: '2001:db8::44', scopeid: 0 },
    { family: 'IPv6', address: 'fe80::44', scopeid: 4 },
  ] });
  const stubs = { homedir: () => fixture.home, networkInterfaces };
  return { ...actual, ...stubs, default: { ...actual, ...stubs } };
});

const SECRET = 'file-secret';
const REMOTE = 'https://node.example';
let root: string;
let workspace: string;
function write(file: string, contents: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
}
/** A node home with config.json and auth.token, selected through DKG_HOME. */
function nodeHome(extra: Record<string, unknown> = {}): string {
  const home = path.join(root, 'node-home');
  write(path.join(home, 'config.json'), JSON.stringify({ apiPort: 9300, contextGraphs: ['local-graph'], ...extra }));
  write(path.join(home, 'auth.token'), `${SECRET}\n`);
  vi.stubEnv('DKG_HOME', home);
  return home;
}
/** A workspace config.yaml whose token is in a file beside it. */
function workspaceYaml(node = '  tokenFile: local-token\n'): string {
  write(path.join(workspace, '.dkg/config.yaml'), `node:\n${node}`);
  write(path.join(workspace, '.dkg/local-token'), SECRET);
  return path.join(workspace, '.dkg/local-token');
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-file-token-'));
  fixture.home = path.join(root, 'user');
  workspace = path.join(root, 'workspace');
  fs.mkdirSync(workspace, { recursive: true });
  for (const key of ['DKG_HOME', 'DKG_API', 'DEVNET_API', 'DKG_TOKEN', 'DEVNET_TOKEN', 'DKG_AUTH', 'DKG_PROJECT', 'DKG_AGENT_URI', 'DKG_WORKSPACE']) vi.stubEnv(key, undefined);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  fs.rmSync(root, { recursive: true, force: true });
});

const LOCAL = [
  'http://localhost:9400', 'https://localhost', 'http://LOCALHOST:9300', 'http://127.0.0.1:1',
  'http://127.8.9.10:9300', 'http://127.1:9300', 'http://[::1]:9400', 'http://user@localhost:9300',
  'http://0.0.0.0:9300', 'http://[::]:9300', 'http://192.0.2.44:9400', 'https://192.0.2.44', 'http://[2001:db8::44]:9300',
];
const OTHER = [
  REMOTE, 'http://192.168.1.10:9300', 'http://192.0.2.45:9300', 'http://localhost.example.com:9300',
  'http://127.0.0.1.example.com:9300', 'http://localhost@example.com', 'http://127.0.0.1:9300@example.com',
  'http://example.com/localhost', 'http://example.com?host=localhost', 'http://notlocalhost:9300',
  'http://128.0.0.1:9300', 'http://[::2]:9300', 'http://[2001:db8::45]:9300', 'http://[fe80::44]:9300',
  'http://192.0.2.44.example.com:9300', 'http://192.0.2.44@example.com', 'localhost:9300', 'ftp://localhost', 'not-a-url', '',
];

describe('which addresses may receive a token from a file', () => {
  it.each(LOCAL)('%s is this computer', (api) => {
    expect(isThisComputer(api)).toBe(true);
    expect(mayReceiveFileToken(api, null)).toBe(true);
    expect(hookMayReceiveFileToken(api, undefined)).toBe(true);
  });

  it.each(OTHER)('%j is not', (api) => {
    expect(isThisComputer(api)).toBe(false);
    expect(mayReceiveFileToken(api, null)).toBe(false);
    expect(mayReceiveFileToken(api, 'http://localhost:9300')).toBe(false);
    expect(hookMayReceiveFileToken(api, 'http://localhost:9300')).toBe(false);
  });

  it.each([
    ['https://node.example', true], ['https://node.example/', true], ['https://NODE.example:443', true],
    ['http://node.example', false], ['https://node.example:8443', false], ['https://other.example', false],
    ['https://node.example.other.example', false],
  ])('%s against a source that names https://node.example', (api, allowed) => {
    expect(mayReceiveFileToken(api, REMOTE)).toBe(allowed);
    expect(hookMayReceiveFileToken(api, REMOTE)).toBe(allowed);
  });
});

describe('a node home selected with DKG_HOME', () => {
  it('sends no token to a remote DKG_API and says which file was left out', async () => {
    const tokenPath = path.join(nodeHome(), 'auth.token');
    vi.stubEnv('DKG_API', REMOTE);
    const config = loadConfig(workspace);
    // Address and default graph stay as before; only the token is held back.
    expect(config).toMatchObject({ api: REMOTE, token: '', defaultProject: 'local-graph', heldBackToken: { file: tokenPath } });
    expect(resolveCredential(workspace).tokenFile).toBeNull();

    const startup = describeConfig(config);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: 'Unauthorized' }, { status: 401 }));
    const refused = await new DkgClient({ config, fetcher }).listProjects().catch((error: Error) => error.message);
    const server = new FakeServer(); const client = new FakeClient();
    client.getStatus = vi.fn(async () => ({ ok: true }));
    registerHealthTools(server.asMcpServer(), client.asDkgClient(), config);
    const status = (await server.call('dkg_status', {})).content[0].text;

    for (const message of [startup, String(refused), status]) {
      expect(message).toContain(`The token in ${tokenPath} is not sent to ${REMOTE}`);
      expect(message).toContain('DKG_TOKEN');
      expect(message).not.toContain(SECRET);
    }
    expect(startup).toContain('token=[empty]');
    expect(status).toContain('missing-token');
    expect(status).not.toContain('token-configured');
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).has('Authorization')).toBe(false);
  });

  it.each(['DKG_TOKEN', 'DEVNET_TOKEN', 'DKG_AUTH'])('sends %s to the remote node', (name) => {
    nodeHome();
    vi.stubEnv('DKG_API', REMOTE);
    vi.stubEnv(name, 'chosen-token');
    const config = loadConfig(workspace);
    expect(config).toMatchObject({ api: REMOTE, token: 'chosen-token' });
    expect(config.heldBackToken).toBeUndefined();
    expect(describeConfig(config)).not.toContain('is not sent');
  });

  it.each([
    'http://localhost:9400', 'http://127.0.0.1:9300', 'http://[::1]:1',
    'http://192.0.2.44:9300', 'http://[2001:db8::44]:9300', 'http://0.0.0.0:9300',
  ])('keeps its token for %s on this computer', (api) => {
    nodeHome();
    vi.stubEnv('DKG_API', api);
    const config = loadConfig(workspace);
    expect(config).toMatchObject({ api, token: SECRET });
    expect(config.heldBackToken).toBeUndefined();
  });

  it.each([
    ['192.168.1.10', 'http://192.168.1.10:9300'],
    ['fd00::5', 'http://[fd00::5]:9300'],
  ])('keeps its token for the address its apiHost %s names', (apiHost, api) => {
    nodeHome({ apiHost });
    vi.stubEnv('DKG_API', api);
    expect(loadConfig(workspace)).toMatchObject({ api, token: SECRET });
  });

  it.each([
    ['192.168.1.10', 'http://192.168.1.10:9400'],
    ['192.168.1.10', 'https://192.168.1.10:9300'],
    ['192.168.1.10', 'http://192.168.1.11:9300'],
    ['0.0.0.0', 'http://192.168.1.10:9300'],
    ['::', 'http://[fd00::5]:9300'],
  ])('with apiHost %s, holds its token back from %s', (apiHost, api) => {
    nodeHome({ apiHost });
    vi.stubEnv('DKG_API', api);
    expect(loadConfig(workspace).token).toBe('');
  });

  it('applies the yaml rule to a config.yaml in the home', () => {
    const home = path.join(root, 'yaml-home');
    write(path.join(home, 'config.yaml'), 'node:\n  tokenFile: auth.token\n');
    write(path.join(home, 'auth.token'), SECRET);
    vi.stubEnv('DKG_HOME', home);
    vi.stubEnv('DKG_API', REMOTE);
    expect(loadConfig(workspace)).toMatchObject({ token: '', heldBackToken: { file: path.join(home, 'auth.token') } });
  });
});

describe('a workspace config.yaml', () => {
  it.each(['DKG_API', 'DEVNET_API'])('without node.api holds its tokenFile back from a remote %s', (name) => {
    const tokenFile = workspaceYaml();
    vi.stubEnv(name, REMOTE);
    const config = loadConfig(workspace);
    expect(config).toMatchObject({ api: REMOTE, token: '', heldBackToken: { file: tokenFile } });
    // join records the file it authenticated with, so a held-back one is not reported as used.
    expect(resolveCredential(workspace).tokenFile).toBeNull();
    expect(describeConfig(config)).toContain(tokenFile);
    expect(describeConfig(config)).not.toContain(SECRET);
  });

  it('holds back a literal node.token and names the config.yaml', () => {
    workspaceYaml(`  token: ${SECRET}\n`);
    vi.stubEnv('DKG_API', REMOTE);
    const config = loadConfig(workspace);
    expect(config).toMatchObject({ token: '', heldBackToken: { file: path.join(workspace, '.dkg/config.yaml') } });
    expect(describeConfig(config)).not.toContain(SECRET);
  });

  it.each(['DKG_TOKEN', 'DEVNET_TOKEN', 'DKG_AUTH'])('does not let the held-back token hide %s', async (name) => {
    const tokenFile = workspaceYaml();
    vi.stubEnv('DKG_API', REMOTE);
    vi.stubEnv(name, 'chosen-token');
    const config = loadConfig(workspace);
    expect(config).toMatchObject({ api: REMOTE, token: 'chosen-token' });
    expect(describeConfig(config)).toContain(`The token in ${tokenFile} is not sent to ${REMOTE}`);
    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: 'Unauthorized' }, { status: 401 }));
    await expect(new DkgClient({ config, fetcher }).listProjects()).rejects.toThrow('The token from the environment is sent instead');
  });

  it('keeps its own token first on this computer, whatever the port', () => {
    workspaceYaml();
    vi.stubEnv('DKG_API', 'http://127.0.0.1:9777');
    vi.stubEnv('DKG_TOKEN', 'environment-token');
    expect(loadConfig(workspace)).toMatchObject({ api: 'http://127.0.0.1:9777', token: SECRET });
  });

  it('sends its token to the remote node.api it names, whatever DKG_API says', () => {
    workspaceYaml(`  api: ${REMOTE}\n  tokenFile: local-token\n`);
    vi.stubEnv('DKG_API', 'https://other.example');
    expect(loadConfig(workspace)).toMatchObject({ api: REMOTE, token: SECRET });
  });

  it.each([
    [`${REMOTE}/`, SECRET], ['http://localhost:9999', SECRET], ['https://other.example', ''],
    ['http://node.example', ''], ['https://node.example:8443', ''],
  ])('for a command that contacts %s, sends %j', (api, token) => {
    workspaceYaml(`  api: ${REMOTE}\n  tokenFile: local-token\n`);
    expect(resolveCredential(workspace, { api }).config.token).toBe(token);
  });

  it('sends the token or token file chosen for a command anywhere', () => {
    workspaceYaml();
    const chosen = path.join(root, 'chosen.token'); write(chosen, 'chosen-from-file');
    for (const [choice, token] of [[{ token: 'chosen-token' }, 'chosen-token'], [{ tokenFile: chosen }, 'chosen-from-file']] as const) {
      const { config } = resolveCredential(workspace, { api: REMOTE, ...choice });
      expect(config.token).toBe(token);
      expect(config.heldBackToken).toBeUndefined();
    }
  });
});

describe('over HTTP', () => {
  it('receives an Authorization header on this computer and none under another name', async () => {
    const seen: Array<string | undefined> = [];
    const server = createServer((request, response) => {
      seen.push(request.headers.authorization);
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ contextGraphs: [] }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const bound = server.address();
      if (!bound || typeof bound === 'string') throw new Error('HTTP server did not bind');
      // node.example resolves to the same server, so only the client decides what it gets.
      const fetcher: typeof fetch = (input, init) => fetch(String(input).replace('node.example', '127.0.0.1'), init);
      nodeHome();
      for (const host of ['127.0.0.1', 'node.example']) {
        vi.stubEnv('DKG_API', `http://${host}:${bound.port}`);
        await new DkgClient({ config: loadConfig(workspace), fetcher }).listProjects();
      }
      vi.stubEnv('DKG_TOKEN', 'chosen-token');
      await new DkgClient({ config: loadConfig(workspace), fetcher }).listProjects();
      expect(seen).toEqual([`Bearer ${SECRET}`, undefined, 'Bearer chosen-token']);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
  });
});

describe.each([
  ['capture-chat', () => import('../hooks/capture-chat.mjs'), 'loadConfig', 'DKG_CAPTURE_LOG'],
  ['inject-inbox', () => import('../hooks/inject-inbox.mjs'), 'loadDaemonConfig', 'DKG_INBOX_LOG'],
])('the %s hook', (_name, importHook, loader, logVariable) => {
  let log: string;
  async function load(): Promise<{ api: string; token: string }> {
    log = path.join(root, 'hook.log');
    vi.stubEnv(logVariable, log);
    vi.stubEnv('DKG_WORKSPACE', workspace);
    vi.resetModules();
    const hook = await importHook();
    return hook[loader]();
  }

  it.each([
    ['tokenFile', '  tokenFile: local-token\n'],
    ['node.token', `  token: ${SECRET}\n`],
  ])('holds a workspace %s back from a remote DKG_API', async (_label, node) => {
    workspaceYaml(node);
    vi.stubEnv('DKG_API', REMOTE);
    expect(await load()).toMatchObject({ api: REMOTE, token: '' });
    expect(fs.readFileSync(log, 'utf8')).toContain(`is not sent to ${REMOTE}`);
    expect(fs.readFileSync(log, 'utf8')).not.toContain(SECRET);
    for (const name of ['DKG_AUTH', 'DKG_TOKEN']) {
      vi.stubEnv(name, `from-${name}`);
      expect((await load()).token).toBe(`from-${name}`);
    }
  });

  it('keeps the workspace token for this computer and for the node.api the file names', async () => {
    workspaceYaml();
    vi.stubEnv('DKG_API', 'http://127.0.0.1:9777');
    expect((await load()).token).toBe(SECRET);
    workspaceYaml(`  api: ${REMOTE}\n  tokenFile: local-token\n`);
    expect(await load()).toMatchObject({ api: REMOTE, token: SECRET });
    workspaceYaml(`  api: ${REMOTE}\n  token: ${SECRET}\n`);
    expect(await load()).toMatchObject({ api: REMOTE, token: SECRET });
  });
});

describe('the inject-inbox hook with DKG_HOME', () => {
  async function load(): Promise<{ api: string; token: string }> {
    vi.stubEnv('DKG_INBOX_LOG', path.join(root, 'hook.log'));
    const hook = await import('../hooks/inject-inbox.mjs');
    return hook.loadDaemonConfig();
  }

  it('holds the home token back from a remote DKG_API only', async () => {
    nodeHome({ apiHost: '192.168.1.10' });
    expect((await load()).token).toBe(SECRET);
    for (const [api, token] of [['http://localhost:9400', SECRET], ['http://192.168.1.10:9300', SECRET], [REMOTE, '']]) {
      vi.stubEnv('DKG_API', api);
      expect(await load()).toMatchObject({ api, token });
    }
    vi.stubEnv('DKG_TOKEN', 'chosen-token');
    expect((await load()).token).toBe('chosen-token');
  });
});
