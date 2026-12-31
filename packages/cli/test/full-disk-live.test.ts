/**
 * A real node whose home lies on a small file system that fills up. The unit tests stand in for the write that fails;
 * here the kernel refuses it, in every part of the process at once.
 *
 * Two different states count as "the disk is full":
 *  - below the reserve: the node keeps some room free and refuses new shared-memory snapshots once less is left,
 *    although other writes still work (docs/use-dkg/swm-public-snapshot-gc.md; a fifteenth of a disk this small);
 *  - really full: no write of any process gets a single byte.
 *
 * The cases run in order on one node: before, below the reserve, full, room again, after a restart.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { sleep, startLiveDaemon, type LiveDaemon } from './helpers/live-daemon.js';
import { SmallDisk } from './helpers/small-disk.js';

const MIB = 1024 * 1024;
const DAY_MS = 86_400_000;
const DISK_MIB = 256;
const RESERVE_BYTES = Math.floor((DISK_MIB * MIB) / 15);
const CG = `small-home-${Date.now().toString(36)}`;
const TTL = '/api/settings/shared-memory-ttl';
const UPDATE_LOCK_MODULE = new URL('../dist/daemon/auto-update-lock.js', import.meta.url).href;
/** The node's own refusal below its reserve, by its documented code or in words. */
const NAMES_RESERVE = /SNAPSHOT_STORAGE_CAPACITY|insufficient [\w -]*storage capacity/i;
/** What the system or the database says about a full disk. */
const NAMES_FULL_DISK = /ENOSPC|no space left on device|(?:disk|storage|file ?system) is full/i;
/** On a full disk the node may name either: both tell the reader to make room. */
const NAMES_EITHER = new RegExp(`${NAMES_RESERVE.source}|${NAMES_FULL_DISK.source}`, 'i');

const NODE_CONFIG = {
  chain: { type: 'mock' },
  // The shipped limits instead of the harness's fixed ones: on a disk of this size they scale down with it.
  sharedMemoryPublicSnapshotStorage: {},
  // A refused share tries again by itself. The shipped minute between two attempts is only too long for a test.
  promoteQueue: { retryBaseMs: 1_000, retryMaxMs: 2_000, retryJitterRatio: 0 },
};

interface Answer { status: number; body: any; text: string }

let disk: SmallDisk | undefined;
let daemon: LiveDaemon;
let home: string;
let agentToken: string;
let peerId: string;
/** Empty lock files from before the disk filled; undefined until the control has looked. */
let locksBefore: string[] | undefined;
/** Every asset whose create or share the node confirmed: it has to stay. */
const drafts = new Set<string>();
const shared = new Set<string>();

async function call(method: string, route: string, payload?: unknown, token = agentToken): Promise<Answer> {
  const response = await fetch(`${daemon.base}${route}`, {
    method,
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(20_000),
  });
  const text = await response.text();
  let body: any;
  try { body = JSON.parse(text); } catch { body = text; }
  return { status: response.status, body, text };
}
const callAsAdmin = (method: string, route: string, payload?: unknown): Promise<Answer> => {
  if (!daemon.token) throw new Error('The node has no admin token');
  return call(method, route, payload, daemon.token);
};

/** Ask until `done` holds. The error says what was seen last. */
async function until<T>(what: string, limitMs: number, read: () => Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + limitMs;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`${what}: not within ${limitMs} ms, last seen ${JSON.stringify(value)}`);
    await sleep(250);
  }
}

const subjectOf = (name: string) => `urn:test:${CG}:${name}`;
const valueOf = (name: string) => `value of ${name}`;

async function create(name: string): Promise<Answer> {
  const answer = await call('POST', '/api/knowledge-assets', {
    contextGraphId: CG,
    name,
    quads: [{ subject: subjectOf(name), predicate: 'https://schema.org/name', object: JSON.stringify(valueOf(name)) }],
  });
  if (answer.status < 300) drafts.add(name);
  return answer;
}
async function share(name: string): Promise<Answer> {
  const answer = await call('POST', `/api/knowledge-assets/${name}/swm/share`, { contextGraphId: CG });
  if (answer.status < 300) shared.add(name);
  return answer;
}
const askSharedMemory = (name: string): Promise<Answer> => call('POST', '/api/query', {
  contextGraphId: CG, view: 'shared-working-memory', sparql: `SELECT ?o WHERE { <${subjectOf(name)}> ?p ?o }`,
});
async function inSharedMemory(name: string): Promise<boolean> {
  // Just after a start the node may say that its shared memory is still loading, and to ask again shortly.
  const answer = await until('the shared memory to load', 15_000, () => askSharedMemory(name),
    ({ status, body }) => !(status === 503 && body.retryable === true && body.code === 'CONTEXT_GRAPH_READ_AUTHORITY_UNAVAILABLE'));
  expect(answer.status, answer.text).toBe(200);
  return answer.text.includes(valueOf(name));
}
/** After a start the node loads its shared memory first. Until then it says so and may be asked again: 503, `retryable`. */
const expectSharedMemoryLoads = () => until('the node has loaded its shared memory', 20_000, () => askSharedMemory('any'), (answer) => {
  if (answer.status !== 200) expect([answer.status, answer.body.retryable], answer.text).toEqual([503, true]);
  return answer.status === 200;
});
async function inDraft(name: string): Promise<boolean> {
  const answer = await call('GET', `/api/knowledge-assets/${name}/wm/quads?contextGraphId=${CG}`);
  return answer.status === 200 && answer.text.includes(valueOf(name));
}

/** Everything the node ever confirmed is there: shared assets in shared memory, the others at least as drafts. */
async function expectNothingLost(): Promise<void> {
  expect(drafts.size, 'nothing was stored, so nothing can be checked').toBeGreaterThan(0);
  const lost: string[] = [];
  for (const name of drafts) {
    const kept = await inSharedMemory(name) || (!shared.has(name) && await inDraft(name));
    if (!kept) lost.push(name);
  }
  expect(lost, 'assets the node had confirmed and no longer has').toEqual([]);
}

async function expectNodeAnswers(): Promise<void> {
  const answer = await call('GET', '/api/status');
  expect(answer.status, answer.text).toBe(200);
  expect(answer.body.peerId).toBe(peerId);
  expect([daemon.child.exitCode, daemon.child.signalCode], 'the process ended').toEqual([null, null]);
}

const configFile = async (): Promise<Record<string, unknown>> =>
  JSON.parse(await readFile(join(home, 'config.json'), 'utf8')) as Record<string, unknown>;
/** The config without the setting the test changes. */
const otherSettings = ({ sharedMemoryTtlMs: _ttl, workspaceTtlMs: _old, ...others }: Record<string, unknown>) => others;
const halfWrittenConfigs = async () => (await readdir(home)).filter((name) => /^config\.json\../.test(name));

/** Empty files with "lock" in their name: one whose holder could not write itself into it blocks everyone after it. */
async function emptyLocks(): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await readdir(home, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/lock/i.test(entry.name)) continue;
    const file = join(entry.parentPath, entry.name);
    const size = await stat(file).then((info) => info.size, () => undefined); // released while we looked
    if (size === 0) found.push(file);
  }
  return found.sort();
}
async function expectNoNewEmptyLock(): Promise<void> {
  if (!locksBefore) throw new Error('The locks from before the disk filled are not known: the control did not finish');
  const known = locksBefore;
  expect((await emptyLocks()).filter((file) => !known.includes(file))).toEqual([]);
}

/** Take the update lock the way `dkg update` does, in a process of its own with this home, and release it again. */
async function tryUpdateLock(): Promise<string> {
  const script = `
    const { acquireUpdateLock, releaseUpdateLock } = await import(${JSON.stringify(UPDATE_LOCK_MODULE)});
    const taken = await acquireUpdateLock((line) => console.log(line));
    if (taken) await releaseUpdateLock();
    console.log('taken=' + taken);`;
  const { stdout } = await promisify(execFile)(process.execPath, ['--input-type=module', '-e', script], {
    env: { ...process.env, DKG_HOME: home }, timeout: 20_000,
  });
  return stdout;
}
const updateLock = () => join(home, 'releases', '.update.lock');

/**
 * The same while the disk is full. The node still runs and may give back a page at any moment, enough for a lock, so
 * we take that room again as long as the other process runs, and try again when it got the lock all the same.
 */
async function tryUpdateLockOnFullDisk(): Promise<string> {
  let output = '';
  for (let attempt = 0; attempt < 5; attempt++) {
    disk!.fill();
    const refill = setInterval(() => disk!.leave(0), 10);
    try {
      output = await tryUpdateLock();
    } finally {
      clearInterval(refill);
    }
    if (output.includes('taken=false')) break;
  }
  return output;
}

/** The answer to a share an earlier case made, for the cases that look closer at it. */
function answerOf(answer: Answer | undefined): Answer {
  if (!answer) throw new Error('The case that makes this share got no answer, so there is nothing to check here');
  return answer;
}

// test-disable-allow: D1 #2269 -- owner=cli lane=bura-cli expires=2027-01-24 Mounts a small tmpfs, which only Linux has; the required Linux CLI shards run it, and fail when they cannot mount one.
describe.runIf(process.platform === 'linux')('a node whose disk fills up', () => {
  beforeAll(async () => {
    disk = await SmallDisk.mount(DISK_MIB);
    home = join(disk.root, 'home');
    await mkdir(home);
    daemon = await startLiveDaemon({ home, extraConfig: NODE_CONFIG });
    const registered = await callAsAdmin('POST', '/api/agent/register', { name: CG, framework: 'test' });
    expect(registered.status, 'registering an agent').toBeLessThan(300);
    agentToken = String(registered.body.authToken);
    const graph = await call('POST', '/api/context-graph/create', { id: CG, name: CG });
    expect(graph.status, graph.text).toBeLessThan(300);
    peerId = (await call('GET', '/api/status')).body.peerId;
    expect(peerId).toBeTruthy();
  }, 90_000);

  afterAll(async () => {
    try {
      await daemon?.owner.stop();
    } finally {
      await disk?.unmount();
    }
  }, 60_000);

  describe('before the disk fills (control)', () => {
    it('creates and shares an asset, saves a setting, and lets the update lock be taken', async () => {
      expect(disk!.free(), 'room at the start').toBeGreaterThan(4 * RESERVE_BYTES);
      const created = await create('early');
      expect(created.status, created.text).toBe(201);
      const answer = await share('early');
      expect(answer.status, answer.text).toBe(200);
      expect(await inSharedMemory('early')).toBe(true);
      // Drafts for the shares the later cases try.
      for (const name of ['waiting-reserve', 'waiting-full']) {
        const draft = await create(name);
        expect(draft.status, draft.text).toBe(201);
      }

      const saved = await callAsAdmin('PUT', TTL, { ttlDays: 31 });
      expect(saved.status, saved.text).toBe(200);
      expect((await configFile()).sharedMemoryTtlMs).toBe(31 * DAY_MS);

      expect(await tryUpdateLock()).toContain('taken=true');
      expect(existsSync(updateLock())).toBe(false);
      locksBefore = await emptyLocks();
      await expectNodeAnswers();
    }, 60_000);
  });

  describe('with less room than the node keeps free', () => {
    let refused: Answer | undefined;

    it('refuses a share, stays up and still takes a draft', async () => {
      disk!.leave(RESERVE_BYTES - 5 * MIB);
      refused = await share('waiting-reserve');
      expect(refused.status, refused.text).toBeGreaterThanOrEqual(400);
      const created = await create('draft-reserve');
      expect(created.status, created.text).toBe(201);
      // The premise of this case: there was room all the time, only less than the reserve.
      expect(disk!.free()).toBeGreaterThan(MIB);
      expect(disk!.free()).toBeLessThan(RESERVE_BYTES);
      await expectNodeAnswers();
    }, 45_000);

    it('says in the refusal that the storage lacks room', () => {
      expect(answerOf(refused).text).toMatch(NAMES_RESERVE);
    });

    it('finishes the refused share by itself once there is room', async () => {
      await disk!.clear();
      const { body, text } = answerOf(refused);
      const job = body.recoveryStatusUrl;
      expect(job, text).toMatch(/^\/api\/knowledge-assets\/swm\/share-jobs\/./);
      await until('the refused share succeeds', 45_000, async () => (await call('GET', job)).body,
        (body) => body.state === 'succeeded');
      shared.add('waiting-reserve');
      expect(await inSharedMemory('waiting-reserve')).toBe(true);
    }, 60_000);
  });

  describe('with no room at all', () => {
    let refused: Answer | undefined;

    it('refuses a share instead of reporting success', async () => {
      await disk!.clear();
      disk!.fill();
      refused = await share('waiting-full');
      expect(refused.status, refused.text).toBeGreaterThanOrEqual(400);
      await expectNodeAnswers();
    }, 30_000);

    it('says in the refusal that the disk is full', () => {
      expect(answerOf(refused).text).toMatch(NAMES_EITHER);
    });

    it('confirms a new draft only if it keeps it, else says that the disk is full', async () => {
      // The embedded store works in memory and saves in the background (packages/storage/README.md), so a create may
      // succeed here. `create` notes it then, and the later cases want to see it, also after the restart.
      disk!.fill();
      const created = await create('draft-full');
      if (created.status >= 300) expect(created.text).toMatch(NAMES_EITHER);
      else expect(await inDraft('draft-full')).toBe(true);
    }, 30_000);

    it('leaves the config whole when a setting is changed, and says why it was not saved', async () => {
      const before = await configFile();
      disk!.fill();
      const answer = await callAsAdmin('PUT', TTL, { ttlDays: 47 });
      const after = await configFile();
      expect(otherSettings(after)).toEqual(otherSettings(before));
      if (answer.status < 300) {
        expect(after.sharedMemoryTtlMs).toBe(47 * DAY_MS);
      } else {
        expect(after).toEqual(before);
        expect(answer.text).toMatch(NAMES_FULL_DISK);
      }
      expect((await call('GET', TTL)).body.ttlMs, 'the running node and its file differ').toBe(after.sharedMemoryTtlMs);
      expect(await halfWrittenConfigs()).toEqual([]);
    }, 30_000);

    it('leaves no lock behind that would stop the next start or update', async () => {
      const output = await tryUpdateLockOnFullDisk();
      expect(output).toContain('taken=false');
      expect(output).toMatch(NAMES_FULL_DISK);
      expect(existsSync(updateLock())).toBe(false);
      await expectNoNewEmptyLock();
    }, 45_000);

    it('goes on answering', async () => {
      for (let round = 0; round < 6; round++) {
        disk!.fill();
        await expectNodeAnswers();
        await sleep(500);
      }
    }, 30_000);
  });

  describe('with room again, without a restart', () => {
    it('creates and shares an asset and saves a setting', async () => {
      await disk!.clear();
      const created = await create('late');
      expect(created.status, created.text).toBe(201);
      const answer = await share('late');
      expect(answer.status, answer.text).toBe(200);
      const saved = await callAsAdmin('PUT', TTL, { ttlDays: 53 });
      expect(saved.status, saved.text).toBe(200);
      expect((await configFile()).sharedMemoryTtlMs).toBe(53 * DAY_MS);
      expect(await tryUpdateLock()).toContain('taken=true');
    }, 45_000);

    it('still has everything it confirmed', expectNothingLost, 30_000);
  });

  describe('after a restart on the same home', () => {
    it('stops cleanly and starts again', async () => {
      await disk!.clear();
      daemon.child.kill('SIGTERM');
      await daemon.owner.waitForExit(40_000);
      await expectNoNewEmptyLock();
      daemon = await startLiveDaemon({ home });
      await expectNodeAnswers();
      await expectSharedMemoryLoads();
    }, 100_000);

    it('still has everything it confirmed, and the saved setting', async () => {
      await expectNothingLost();
      expect((await call('GET', TTL)).body.ttlDays).toBe(53);
    }, 30_000);

    it('takes new writes', async () => {
      const created = await create('restarted');
      expect(created.status, created.text).toBe(201);
      const answer = await share('restarted');
      expect(answer.status, answer.text).toBe(200);
    }, 45_000);
  });
});
