// SPDX-License-Identifier: Apache-2.0
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1, type ListedArrivalV1, type ListedArrivalsV1 } from '../src/rfc64/listed-arrival-store-v1.js';
import { resolveRfc64PersistenceRootV1 } from '../src/rfc64/persistence-layout-v1.js';
import { openRfc64PersistenceV1, type Rfc64PersistenceV1 } from '../src/rfc64/persistence-v1.js';

const AUTHOR = '0x1111111111111111111111111111111111111111';
const GRAPH = `${AUTHOR}/listed-arrivals`;
const digest = (byte: string) => `0x${byte.repeat(32)}`;
const entry = (n: number, state: ListedArrivalV1['state'], seal = digest('ab')) =>
  ({ kaUal: `did:dkg:otp:20430/${AUTHOR}/${n}`, sealDigest: seal, arrivedAt: 1_000 + n, state }) as ListedArrivalV1;
const arrivals = (entries: ListedArrivalV1[], contextGraphId = GRAPH) =>
  ({ contextGraphId, authorAddress: AUTHOR, heads: { [digest('01')]: digest('02') }, endedAt: null, entries }) as unknown as ListedArrivalsV1;

const roots: string[] = [];
const opened: Rfc64PersistenceV1[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const persistence of opened.splice(0)) if (!persistence.closed) await persistence.close();
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});
async function dataDir() {
  const root = await mkdtemp(join(tmpdir(), 'rfc64-listed-arrivals-'));
  roots.push(root);
  return { root, directory: join(resolveRfc64PersistenceRootV1(root), RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1) };
}
async function open(root: string) {
  const persistence = await openRfc64PersistenceV1(root, { yieldAfterPurgeBatch: async () => undefined });
  opened.push(persistence);
  return persistence;
}

describe('the arrivals of listed assets', () => {
  it('are there again after a restart, one file for each graph and author', async () => {
    const { root, directory } = await dataDir();
    const first = await open(root);
    // A node without such lists has no directory.
    await expect(readdir(directory)).rejects.toMatchObject({ code: 'ENOENT' });
    const [one, other] = [arrivals([entry(1, 'here'), entry(2, 'leaving'), entry(3, 'expired')]), arrivals([], `${AUTHOR}/another`)];
    await Promise.all([first.listedArrivals.put(arrivals([entry(9, 'here')])), first.listedArrivals.put(one), first.listedArrivals.put(other)]);
    await first.close();

    const { listedArrivals } = await open(root);
    expect(listedArrivals.list()).toHaveLength(2);
    expect(listedArrivals.list()).toEqual(expect.arrayContaining([one, other]));
    expect([1, 2, 3, 9].map(n => listedArrivals.hasExpired(GRAPH, entry(n, 'here').kaUal, digest('ab')))).toEqual([false, true, true, false]);
    // Another seal is another share, and another graph another place.
    expect(listedArrivals.hasExpired(GRAPH, entry(3, 'here').kaUal, digest('cd'))).toBe(false);
    expect(listedArrivals.hasExpired(`${AUTHOR}/another`, entry(3, 'here').kaUal, digest('ab'))).toBe(false);

    await listedArrivals.delete(one);
    await listedArrivals.delete(one);
    expect(listedArrivals.hasExpired(GRAPH, entry(3, 'here').kaUal, digest('ab'))).toBe(false);
    expect(await readdir(directory)).toHaveLength(1);
  });

  it('keep the first time of an arrival until it is written down', async () => {
    const { root } = await dataDir();
    const { listedArrivals } = await open(root);
    const { kaUal, sealDigest } = entry(1, 'here');
    vi.useFakeTimers({ now: 5_000, toFake: ['Date'] });
    listedArrivals.noteArrival(GRAPH, kaUal, sealDigest);
    vi.setSystemTime(6_000);
    listedArrivals.noteArrival(GRAPH, kaUal, sealDigest);
    listedArrivals.dropNoted(5_000);
    expect(listedArrivals.notedArrival(GRAPH, kaUal, sealDigest)).toBe(5_000);
    await listedArrivals.put(arrivals([entry(1, 'here')]));
    expect(listedArrivals.notedArrival(GRAPH, kaUal, sealDigest)).toBeUndefined();
    listedArrivals.noteArrival(GRAPH, kaUal, sealDigest);
    listedArrivals.dropNoted(6_001);
    expect(listedArrivals.notedArrival(GRAPH, kaUal, sealDigest)).toBeUndefined();
    // Without room for more, the clean-up counts from when it first sees the row.
    for (let n = 0; n <= 16_384; n += 1) listedArrivals.noteArrival(GRAPH, `asset-${n}`, sealDigest);
    expect([16_383, 16_384].map(n => listedArrivals.notedArrival(GRAPH, `asset-${n}`, sealDigest))).toEqual([6_000, undefined]);
  });

  it('count as missing when their file cannot be read, and the others stay', async () => {
    const { root, directory } = await dataDir();
    const first = await open(root);
    await first.listedArrivals.put(arrivals([entry(1, 'expired')]));
    const [file] = await readdir(directory);
    const content = await readFile(join(directory, file!), 'utf8');
    await first.listedArrivals.put(arrivals([], `${AUTHOR}/another`));
    await first.close();
    const changed = {
      'a part': content.slice(0, 40),
      'a later version': content.replace('"version":1', '"version":2'),
      'an unknown state': content.replace('"expired"', '"gone"'),
      'no time': content.replace('1001', '-1'),
      'the content of another file': content.replace('/listed-arrivals', '/somewhere-else'),
    };
    for (const [what, bytes] of Object.entries(changed)) {
      expect(bytes, what).not.toBe(content);
      await writeFile(join(directory, file!), bytes);
      const persistence = await open(root);
      expect(persistence.listedArrivals.list().map(({ contextGraphId }) => contextGraphId), what).toEqual([`${AUTHOR}/another`]);
      await persistence.close();
    }
  });

  it('are not written after the end, and a failed write leaves the old ones', async () => {
    const { root, directory } = await dataDir();
    const first = await open(root);
    const { listedArrivals } = first;
    await listedArrivals.put(arrivals([entry(1, 'here')]));
    const [file] = await readdir(directory);
    const content = await readFile(join(directory, file!), 'utf8');
    const tooMany = Array.from({ length: 40_000 }, (_, n) => entry(n + 1, 'expired'));
    await expect(listedArrivals.put(arrivals(tooMany))).rejects.toThrow('too many');
    expect(listedArrivals.hasExpired(GRAPH, entry(1, 'here').kaUal, digest('ab'))).toBe(false);
    // The next write is not held up by the one that failed.
    await listedArrivals.put(arrivals([entry(1, 'here')]));
    const inFlight = listedArrivals.put(arrivals([entry(1, 'here')]));
    await first.close();
    await inFlight;
    await expect(listedArrivals.put(arrivals([]))).rejects.toThrow('closed');
    expect([await readdir(directory), await readFile(join(directory, file!), 'utf8')]).toEqual([[file], content]);
  });
});
