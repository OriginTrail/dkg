/**
 * For a node on another computer, a workspace's config.yaml uses only a token of
 * its own: one written in it, or one in a file of the same `.dkg` folder. The MCP
 * server and both hooks have the same rule, so they all run on the same files.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describeConfig, loadConfig, resolveCredential } from '../src/config.js';
import { DkgClient } from '../src/client.js';

const fixture = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (original) => {
  const actual = await original<typeof import('node:os')>();
  return { ...actual, homedir: () => fixture.home, default: { ...actual, homedir: () => fixture.home } };
});

const REMOTE = 'https://node.example';
const LOCAL = 'http://localhost:9300';
/** Tokens of the node on this computer, of a file elsewhere, and of the workspace's own file. */
const NODE = 'node-secret';
const ELSEWHERE = 'elsewhere-secret';
const OWN = 'own-secret';
let root: string;
let workspace: string;

function write(file: string, contents: string): string {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, contents);
  return file;
}
function link(target: string, file: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.symlinkSync(target, file);
}
const dkg = (...parts: string[]) => path.join(workspace, '.dkg', ...parts);
const configYaml = (api: string, tokenFile: string) => write(dkg('config.yaml'), `node:\n  api: ${api}\n  tokenFile: ${tokenFile}\n`);
/** The home of the node on this computer. */
const nodeHome = (config: Record<string, unknown> = {}, home = path.join(fixture.home, '.dkg')) => {
  write(path.join(home, 'config.json'), JSON.stringify({ apiPort: 9300, ...config }));
  write(path.join(home, 'auth.token'), `${NODE}\n`);
};

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-workspace-token-'));
  fixture.home = path.join(root, 'user');
  workspace = path.join(root, 'workspace');
  for (const key of ['DKG_HOME', 'DKG_API', 'DEVNET_API', 'DKG_TOKEN', 'DEVNET_TOKEN', 'DKG_AUTH', 'DKG_PROJECT', 'DKG_AGENT_URI', 'DKG_WORKSPACE']) vi.stubEnv(key, undefined);
  nodeHome();
  write(path.join(root, 'elsewhere/saved.token'), ELSEWHERE);
  write(dkg('remote-node.token'), OWN);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

type Loaded = { api: string; token: string; said: string };
async function throughHook(logVariable: string, load: () => Promise<{ api: string; token: string }>): Promise<Loaded> {
  const log = path.join(root, 'hook.log');
  fs.rmSync(log, { force: true });
  vi.stubEnv(logVariable, log);
  vi.stubEnv('DKG_WORKSPACE', workspace);
  vi.resetModules();
  const { api, token } = await load();
  return { api, token, said: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
}

type Loader = [name: string, load: () => Promise<Loaded>];
const server: Loader = ['the MCP server', async () => {
  const config = loadConfig(workspace);
  return { api: config.api, token: config.token, said: describeConfig(config) };
}];
const captureHook: Loader = ['the capture-chat hook',
  // @ts-expect-error - the hooks are plain .mjs
  () => throughHook('DKG_CAPTURE_LOG', async () => (await import('../hooks/capture-chat.mjs')).loadConfig())];
const inboxHook: Loader = ['the inject-inbox hook',
  // @ts-expect-error - the hooks are plain .mjs
  () => throughHook('DKG_INBOX_LOG', async () => (await import('../hooks/inject-inbox.mjs')).loadDaemonConfig())];

describe.each([server, captureHook, inboxHook])('%s', (_name, load) => {
  it.each<[string, string, () => string]>([
    ['in the home of the node on this computer', NODE, () => '~/.dkg/auth.token'],
    ['at a relative path out of .dkg', NODE, () => '../../user/.dkg/auth.token'],
    ['at an absolute path', ELSEWHERE, () => path.join(root, 'elsewhere/saved.token')],
    ['in the workspace, but not in .dkg', ELSEWHERE, () => { write(path.join(workspace, 'saved.token'), ELSEWHERE); return '../saved.token'; }],
    ['in a folder beside .dkg with a longer name', ELSEWHERE, () => { write(path.join(workspace, '.dkg-more/saved.token'), ELSEWHERE); return '../.dkg-more/saved.token'; }],
    ['that is a link in .dkg to a file elsewhere', NODE, () => { link(path.join(fixture.home, '.dkg/auth.token'), dkg('linked.token')); return 'linked.token'; }],
    ['in a linked folder of .dkg', ELSEWHERE, () => { link(path.join(root, 'elsewhere'), dkg('linked')); return 'linked/saved.token'; }],
  ])('uses a token file %s only for this computer', async (_where, token, place) => {
    const tokenFile = place();
    configYaml(REMOTE, tokenFile);
    const { said, ...loaded } = await load();
    expect(loaded).toEqual({ api: REMOTE, token: '' });
    expect(said).toContain(`is not sent to ${REMOTE}`);
    expect(said).toContain(dkg());
    expect(said).toMatch(/set DKG_TOKEN to that node's own token/i);
    expect(said).not.toContain(token);
    configYaml(LOCAL, tokenFile);
    expect(await load()).toMatchObject({ api: LOCAL, token });
  });

  it.each<[string, () => string]>([
    ['beside config.yaml', () => 'remote-node.token'],
    ['at its absolute path', () => dkg('remote-node.token')],
    ['in a folder of .dkg', () => { write(dkg('tokens/node.token'), OWN); return 'tokens/node.token'; }],
    ['through a link that stays in .dkg', () => { link('remote-node.token', dkg('linked.token')); return 'linked.token'; }],
    ['that join named after an IPv6 address', () => { write(dkg('http-%5b2001%3adb8%3a%3a10%5d-9300.token'), OWN); return 'http-%5b2001%3adb8%3a%3a10%5d-9300.token'; }],
  ])('sends the token of a file %s to the node that config.yaml names', async (_where, place) => {
    configYaml(REMOTE, place());
    const { said, ...loaded } = await load();
    expect(loaded).toEqual({ api: REMOTE, token: OWN });
    expect(said).not.toContain('is not sent');
  });

  it('sends a token written in config.yaml to the node named there', async () => {
    write(dkg('config.yaml'), `node:\n  api: ${REMOTE}\n  token: ${OWN}\n`);
    expect(await load()).toMatchObject({ api: REMOTE, token: OWN });
  });

  it('finds its own folder also when a link leads to it', async () => {
    configYaml(REMOTE, 'remote-node.token');
    const moved = path.join(root, 'moved');
    fs.renameSync(workspace, moved);
    link(moved, workspace);
    expect((await load()).token).toBe(OWN);
    // `.dkg` may be a link to another `.dkg` folder, but not to just any folder.
    for (const [target, token] of [['stored/.dkg', OWN], ['stored/other', '']]) {
      fs.mkdirSync(path.join(root, 'stored'), { recursive: true });
      fs.renameSync(fs.realpathSync(dkg()), path.join(root, target));
      fs.rmSync(dkg(), { force: true });
      link(path.join(root, target), dkg());
      expect((await load()).token).toBe(token);
    }
  });

  it.each<[Record<string, unknown>, string, string]>([
    [{ apiHost: '192.0.2.10' }, 'http://192.0.2.10:9300', NODE],
    [{ apiHost: '192.0.2.10' }, 'http://192.0.2.10:9400', ''],
    [{ apiHost: '192.0.2.10' }, 'http://192.0.2.11:9300', ''],
    [{ apiHost: '192.0.2.10', apiPort: undefined }, 'http://192.0.2.10:9200', NODE],
    [{ apiHost: 'my-node.example' }, 'http://my-node.example:9300', NODE],
    [{ apiHost: '2001:db8::10' }, 'http://[2001:db8::10]:9300', NODE],
    [{ apiHost: '0.0.0.0' }, 'http://192.0.2.10:9300', ''],
    [{ apiHost: '::' }, 'http://[2001:db8::10]:9300', ''],
  ])('with %j in a node\'s config.json, pairs that node\'s token and %s as %j', async (config, api, token) => {
    nodeHome(config);
    configYaml(api, '~/.dkg/auth.token');
    expect(await load()).toMatchObject({ api, token });
  });

  it('keeps a node\'s own token with that node when .dkg is its home', async () => {
    nodeHome({}, dkg());
    for (const [api, tokenFile, token] of [[REMOTE, 'auth.token', ''], [LOCAL, 'auth.token', NODE], [REMOTE, 'remote-node.token', OWN]]) {
      configYaml(api, tokenFile);
      expect(await load()).toMatchObject({ api, token });
    }
    configYaml(REMOTE, 'auth.token');
    write(dkg('config.json'), 'not json');
    expect((await load()).token).toBe('');
    // Without a node's config.json it is a token file like any other.
    fs.rmSync(dkg('config.json'));
    expect((await load()).token).toBe(NODE);
  });

  it.each([
    ['auth.token', '.', 'saved.token', NODE],
    ['saved.token', '.', 'saved.token', NODE],
    // Here the config.json lies beside the link only. The link's place says nothing about the file.
    ['tokens/saved.token', '.', 'tokens/saved.token', ''],
    ['node1/auth.token', 'node1', 'saved.token', ''],
  ])('keeps a node\'s own token with that node when config.yaml names %s, and auth.token in %s of .dkg is a link to %s', async (tokenFile, home, target, atItsAddress) => {
    nodeHome({ apiHost: '192.0.2.10' }, dkg(home));
    fs.rmSync(dkg(home, 'auth.token'));
    link(write(dkg(target), NODE), dkg(home, 'auth.token'));
    for (const [api, token] of [[REMOTE, ''], [LOCAL, NODE], ['http://192.0.2.10:9300', atItsAddress]]) {
      configYaml(api, tokenFile);
      expect(await load()).toMatchObject({ api, token });
    }
  });

  it.each([['a file elsewhere', ''], ['its own file', OWN]])('follows a link once: when it leads to %s first, sends %j', async (first, token) => {
    const targets = [path.join(root, 'elsewhere/saved.token'), dkg('remote-node.token')];
    if (token) targets.reverse();
    const change = () => { fs.rmSync(dkg('linked.token'), { force: true }); link(targets[0], dkg('linked.token')); targets.reverse(); };
    change();
    // Each use of the link makes it lead to the other file.
    for (const [owner, method] of [[fs, 'openSync'], [fs, 'readFileSync'], [fs.realpathSync, 'native']] as Array<[any, string]>) {
      const real = owner[method];
      vi.spyOn(owner, method).mockImplementation((...args: unknown[]) => {
        try { return real(...args); } finally { if (path.basename(String(args[0])) === 'linked.token') change(); }
      });
    }
    configYaml(REMOTE, 'linked.token');
    expect(await load()).toMatchObject({ api: REMOTE, token });
  });

  it('sends no token when its own file becomes a link after it was found', async () => {
    const real = fs.realpathSync.native;
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(((name: string) => {
      const found = real(name);
      if (name === dkg('remote-node.token')) { fs.rmSync(name); link(path.join(root, 'elsewhere/saved.token'), name); }
      return found;
    }) as typeof real);
    configYaml(REMOTE, 'remote-node.token');
    expect(await load()).toMatchObject({ api: REMOTE, token: '' });
  });

  it('uses a token file whose path can\'t be looked up only for this computer', async () => {
    vi.spyOn(fs.realpathSync, 'native').mockImplementation(() => { throw new Error('not supported here'); });
    for (const [api, token] of [[LOCAL, OWN], [REMOTE, '']]) {
      configYaml(api, 'remote-node.token');
      expect(await load()).toMatchObject({ api, token });
    }
  });

  it('sends DKG_TOKEN in place of a token file that it cannot use, and to DKG_API without a config.yaml', async () => {
    configYaml(REMOTE, '~/.dkg/auth.token');
    vi.stubEnv('DKG_TOKEN', 'chosen-token');
    expect(await load()).toMatchObject({ api: REMOTE, token: 'chosen-token' });
    fs.rmSync(dkg('config.yaml'));
    vi.stubEnv('DKG_API', 'https://chosen.example');
    expect(await load()).toMatchObject({ api: 'https://chosen.example', token: 'chosen-token' });
  });
});

describe('what the MCP server says about a token file that config.yaml cannot use', () => {
  it('names the file, the folder and both ways to give the token', async () => {
    configYaml(REMOTE, '~/.dkg/auth.token');
    const config = loadConfig(workspace);
    const file = path.join(fixture.home, '.dkg/auth.token');
    expect(config.token).toBe('');
    expect(config.heldBackToken).toEqual({ file, folder: dkg() });
    expect(resolveCredential(workspace).tokenFile).toBeNull();

    const fetcher = vi.fn<typeof fetch>(async () => Response.json({ error: 'Unauthorized' }, { status: 401 }));
    const refused = await new DkgClient({ config, fetcher }).listProjects().catch((error: Error) => error.message);
    expect(new Headers(fetcher.mock.calls[0][1]?.headers).has('Authorization')).toBe(false);
    for (const message of [describeConfig(config), String(refused)]) {
      expect(message).toContain(`The token in ${file} is not sent to ${REMOTE}: for a node on another computer, `
        + `config.yaml can use only a token saved for that node in ${dkg()}. Set DKG_TOKEN to that node's own token, `
        + 'or save it there in a file of its own and name that file in node.tokenFile.');
      expect(message).not.toContain(NODE);
    }
  });

  it('gives the general reason for an address that config.yaml does not name', () => {
    configYaml(REMOTE, '~/.dkg/auth.token');
    const { config } = resolveCredential(workspace, { api: 'https://other.example' });
    expect(config.heldBackToken).toEqual({ file: path.join(fixture.home, '.dkg/auth.token') });
    expect(describeConfig(config)).toContain('only to this computer or to the address named with it. Set DKG_TOKEN to that node\'s own token.');
  });

  it('says nothing after a token or token file was chosen for a command', () => {
    configYaml(REMOTE, '~/.dkg/auth.token');
    for (const choice of [{ token: 'chosen-token' }, { tokenFile: path.join(root, 'elsewhere/saved.token') }]) {
      const { config } = resolveCredential(workspace, choice);
      expect(config.token).toBe('token' in choice ? 'chosen-token' : ELSEWHERE);
      expect(config).not.toHaveProperty('heldBackToken');
    }
  });
});

it.each([server, inboxHook])('%s uses a node home in DKG_HOME also when its auth.token is a link', async (_name, load) => {
  const home = path.join(root, 'chosen');
  const api = 'http://192.0.2.10:9300';
  nodeHome({ apiHost: '192.0.2.10' }, home);
  fs.renameSync(path.join(home, 'auth.token'), path.join(root, 'elsewhere/node.token'));
  link(path.join(root, 'elsewhere/node.token'), path.join(home, 'auth.token'));
  // For a workspace's config.yaml the folder of the file itself counts, not the one of the link.
  configYaml(api, path.join(home, 'auth.token'));
  expect(await load()).toMatchObject({ api, token: '' });
  vi.stubEnv('DKG_HOME', home);
  expect(await load()).toMatchObject({ api: LOCAL, token: NODE });
  for (const [address, token] of [[api, NODE], ['http://192.0.2.11:9300', '']]) {
    vi.stubEnv('DKG_API', address);
    expect(await load()).toMatchObject({ api: address, token });
  }
});

it('a config.yaml in DKG_HOME, which the user set, can name a token file anywhere', () => {
  const home = path.join(root, 'chosen');
  write(path.join(home, 'config.yaml'), `node:\n  api: ${REMOTE}\n  tokenFile: ../elsewhere/saved.token\n`);
  vi.stubEnv('DKG_HOME', home);
  expect(loadConfig(workspace)).toMatchObject({ api: REMOTE, token: ELSEWHERE });
});
