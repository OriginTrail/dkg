import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { runDisconnect, runReconnect, setupHermesProfile } from '../src/setup.js';

vi.mock('@origintrail-official/dkg-core', async (importOriginal) => ({
  ...await importOriginal<typeof import('@origintrail-official/dkg-core')>(),
  startDaemon: vi.fn(async () => {}), fundWalletsBestEffort: vi.fn(async () => {}), ensureDkgNodeConfig: vi.fn(),
}));

vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(),
  networkInterfaces: () => ({ en0: [{ family: 'IPv4', address: '192.0.2.44' }] }),
}));

const remote = 'http://192.0.2.10:9200';
let root: string;
let home: string;
let node: string;
const dkgJson = () => JSON.parse(readFileSync(join(home, 'dkg.json'), 'utf8'));

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'hermes-token-'));
  home = join(root, 'profile'); node = join(root, 'node');
  mkdirSync(home); mkdirSync(node);
  writeFileSync(join(node, 'auth.token'), 'home-token\n');
  vi.stubEnv('DKG_HOME', node); vi.stubEnv('HERMES_HOME', home);
  vi.stubEnv('DKG_API_TOKEN', ''); vi.stubEnv('DKG_AUTH_TOKEN', '');
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("a local node's token is only used for that node", () => {
  it('records the node home next to this computer or the address the home names', () => {
    setupHermesProfile({ hermesHome: home });
    expect(dkgJson().dkg_home).toBe(node);
    setupHermesProfile({ hermesHome: home, daemonUrl: remote });
    expect(dkgJson()).not.toHaveProperty('dkg_home');
    writeFileSync(join(node, 'config.json'), JSON.stringify({ apiHost: '192.0.2.10' }));
    setupHermesProfile({ hermesHome: home, daemonUrl: remote });
    expect(dkgJson().dkg_home).toBe(node);
  });

  it('records the node home next to an address of this computer, whatever the home names', () => {
    writeFileSync(join(node, 'config.json'), JSON.stringify({ apiHost: '0.0.0.0' }));
    for (const daemonUrl of ['http://192.0.2.44:9200', 'http://0.0.0.0:9200']) {
      setupHermesProfile({ hermesHome: home, daemonUrl });
      expect(dkgJson()).toMatchObject({ daemon_url: daemonUrl, dkg_home: node });
    }
    setupHermesProfile({ hermesHome: home, daemonUrl: remote });
    expect(dkgJson()).not.toHaveProperty('dkg_home');
  });

  it('registers and disconnects at another computer without the home token, and says what to set', async () => {
    const fetchMock = vi.fn(async () => new Response('Unauthorized', { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);
    await runReconnect({ hermesHome: home, daemonUrl: remote, verify: false });
    await runDisconnect({ hermesHome: home });
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [, init] of fetchMock.mock.calls as unknown as [string, RequestInit][]) {
      expect(init.headers).not.toHaveProperty('Authorization');
    }
    for (const skipped of ['registration skipped', 'registry disconnect skipped']) {
      expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(
        new RegExp(`${skipped}.*No token was sent to ${remote}. Set DKG_AUTH_TOKEN`, 's')));
    }
  });
});
