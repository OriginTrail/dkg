/**
 * A node whose download of the pinned Oxigraph fails goes on with the release
 * pinned before, from its cache, and with nothing else. Real files, real
 * checksums and, for the managed start, a real stand-in process whose own
 * checksum takes the place of the former release's. The downloads fail on purpose.
 */
import { createHash } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  FORMER_OXIGRAPH_CHECKSUMS,
  FORMER_OXIGRAPH_VERSION,
  OXIGRAPH_ASSETS,
  OXIGRAPH_VERSION,
  oxigraphFileName,
  resolveOxigraphBinary,
  type OxigraphBinaryIo,
  type ResolveOxigraphBinaryOptions,
} from '../src/daemon/oxigraph-binary.js';
import { MANAGED_OXIGRAPH_BACKEND, startManagedOxigraph } from '../src/daemon/oxigraph-managed.js';
import {
  OXIGRAPH_OWNER_RECORD, OXIGRAPH_OWNER_RECORD_SCHEMA, readOxigraphOwnerRecord,
} from '../src/daemon/oxigraph-owner-record.js';
import { createOxigraphStandinFixture, freePort, type OxigraphStandinFixture } from './fixtures/oxigraph-server-real-fixture.js';

const HOST = `${process.platform}-${process.arch}`;
const checksums = FORMER_OXIGRAPH_CHECKSUMS as Record<string, string>;
const sha256 = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');
const PINNED_BYTES = new Uint8Array([1, 2, 3, 4]);

let dataDir: string;
let cacheDir: string;
let standin: OxigraphStandinFixture;
const realChecksum = checksums[HOST]!;

beforeEach(async () => {
  standin = await createOxigraphStandinFixture();
  checksums[HOST] = sha256(await readFile(standin.binaryPath));
  dataDir = await mkdtemp(join(tmpdir(), 'oxi-former-'));
  cacheDir = join(dataDir, 'oxigraph');
  await mkdir(cacheDir);
});

afterEach(async () => {
  checksums[HOST] = realChecksum;
  await standin.cleanup();
  await rm(dataDir, { recursive: true, force: true });
});

const cached = (version: string): string => join(cacheDir, oxigraphFileName(version));

/** The node that updates: the release it ran so far is in its cache. */
async function cacheFormerRelease(version = FORMER_OXIGRAPH_VERSION): Promise<void> {
  await copyFile(standin.binaryPath, cached(version));
  await chmod(cached(version), 0o755);
}

const missing: OxigraphBinaryIo['fetch'] = async () => new Response(null, { status: 404 });
const failingDownloads: [string, OxigraphBinaryIo['fetch'], RegExp][] = [
  ['the release page answers with an error', missing, /HTTP 404/],
  ['nothing answers', async () => { throw new TypeError('fetch failed'); }, /fetch failed/],
  ['something else arrives', async () => new Response('a sign-in page'), /checksum mismatch/],
];

describe('resolveOxigraphBinary when the pinned release cannot be downloaded', () => {
  function resolve(fetch: OxigraphBinaryIo['fetch'], more: Partial<ResolveOxigraphBinaryOptions> = {}) {
    const lines: string[] = [];
    const binary = resolveOxigraphBinary({
      cacheDir,
      asset: { asset: 'pinned', sha256: sha256(PINNED_BYTES), url: 'http://127.0.0.1/', fileName: oxigraphFileName(OXIGRAPH_VERSION) },
      retryPausesMs: [],
      io: { fetch },
      mayRunFormerRelease: async () => true,
      log: (line) => { lines.push(line); },
      ...more,
    });
    return { binary, lines };
  }

  it.each(failingDownloads)('goes on with the former one when %s, says so once, and the next start gets the pinned one', async (_why, fetch, reason) => {
    await cacheFormerRelease();
    const { binary, lines } = resolve(fetch);
    await expect(binary).resolves.toEqual({
      path: cached(FORMER_OXIGRAPH_VERSION), source: 'bundled', version: FORMER_OXIGRAPH_VERSION,
    });
    const said = lines.filter((line) => line.includes(FORMER_OXIGRAPH_VERSION));
    expect(said).toHaveLength(1);
    expect(said[0]).toMatch(reason);
    expect(said[0]).toContain(`Could not get Oxigraph ${OXIGRAPH_VERSION}`);

    await expect(resolve(async () => new Response(PINNED_BYTES)).binary).resolves.toEqual({
      path: cached(OXIGRAPH_VERSION), source: 'bundled', version: OXIGRAPH_VERSION,
    });
  });

  it('runs no other file: not one with another checksum, not another release', async () => {
    await expect(resolve(missing).binary).rejects.toThrow(/HTTP 404/);
    await cacheFormerRelease('0.5.7');
    await expect(resolve(missing).binary).rejects.toThrow(/HTTP 404/);
    await cacheFormerRelease();
    await writeFile(cached(FORMER_OXIGRAPH_VERSION), '\n', { flag: 'a' });
    await expect(resolve(missing).binary).rejects.toThrow(/HTTP 404/);
  });

  it('leaves the former one alone when the pinned one was in the cache before, or when the store may not be opened with it', async () => {
    await cacheFormerRelease();
    await expect(resolve(missing, { mayRunFormerRelease: async () => false }).binary).rejects.toThrow(/HTTP 404/);
    await expect(resolve(missing, { mayRunFormerRelease: undefined }).binary).rejects.toThrow(/HTTP 404/);
    await writeFile(cached(OXIGRAPH_VERSION), 'damaged');
    await expect(resolve(missing).binary).rejects.toThrow(/HTTP 404/);
  });

  it('knows the former release for every host that has a pinned one', () => {
    checksums[HOST] = realChecksum;
    expect(FORMER_OXIGRAPH_VERSION).not.toBe(OXIGRAPH_VERSION);
    expect(Object.keys(FORMER_OXIGRAPH_CHECKSUMS)).toEqual(Object.keys(OXIGRAPH_ASSETS));
    const all = [...Object.values(FORMER_OXIGRAPH_CHECKSUMS), ...Object.values(OXIGRAPH_ASSETS).map((asset) => asset.sha256)];
    expect(new Set(all).size).toBe(all.length);
    for (const checksum of all) expect(checksum).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe.skipIf(process.platform === 'win32')('startManagedOxigraph when the pinned release cannot be downloaded', () => {
  const location = (): string => join(dataDir, 'oxigraph-data');

  async function start(lines: string[] = []) {
    return startManagedOxigraph({
      config: { store: { backend: MANAGED_OXIGRAPH_BACKEND, options: { port: await freePort() } } },
      dataDir,
      log: (line) => { lines.push(line); },
      binaryIo: { fetch: missing },
      readyTimeoutMs: 30_000,
    });
  }

  async function lastRan(binaryPath: string): Promise<void> {
    await mkdir(location(), { recursive: true });
    const process = { pid: 999_999, start: 'an earlier start' };
    await writeFile(join(location(), OXIGRAPH_OWNER_RECORD), JSON.stringify({
      schema: OXIGRAPH_OWNER_RECORD_SCHEMA, boot: 'an earlier boot', daemon: process, launcher: process, binaryPath,
    }));
  }

  it('starts the former one, again at the next start, on a store that it ran last', async () => {
    await cacheFormerRelease();
    await lastRan(cached(FORMER_OXIGRAPH_VERSION));
    for (const _start of ['first', 'next']) {
      const lines: string[] = [];
      const managed = await start(lines);
      try {
        expect((await fetch(managed!.handle.queryEndpoint)).ok).toBe(true);
        expect(lines.join('\n')).toContain(`former version ${FORMER_OXIGRAPH_VERSION} at ${cached(FORMER_OXIGRAPH_VERSION)}`);
        await expect(readOxigraphOwnerRecord(location())).resolves.toMatchObject({
          kind: 'v1', record: { binaryPath: cached(FORMER_OXIGRAPH_VERSION) },
        });
      } finally {
        await managed?.handle.stop();
      }
    }
  }, 60_000);

  it('starts the former one on a store without an owner record', async () => {
    await cacheFormerRelease();
    const managed = await start();
    try {
      expect((await fetch(managed!.handle.queryEndpoint)).ok).toBe(true);
    } finally {
      await managed?.handle.stop();
    }
  }, 60_000);

  it('does not open a store with it that another version ran last, or whose owner record cannot be read', async () => {
    await cacheFormerRelease();
    for (const other of [cached(OXIGRAPH_VERSION), '/usr/local/bin/oxigraph']) {
      await lastRan(other);
      await expect(start(), other).rejects.toThrow(/HTTP 404/);
    }
    await writeFile(join(location(), OXIGRAPH_OWNER_RECORD), '{');
    await expect(start()).rejects.toThrow(/HTTP 404/);
  });
});
