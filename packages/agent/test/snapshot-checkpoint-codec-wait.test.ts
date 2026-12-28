import { randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { preparePublicSnapshotCheckpoint } from '../src/public-snapshot-checkpoint.js';
import { checkpointFixture } from './helpers/public-checkpoint-fixture.js';

const codecs = vi.hoisted(() => ({
  /** Hold this many compressing lanes, then start their real codecs together. */
  holdLanes: 0, held: [] as Array<() => void>,
  refused: 0, gunzipRefusals: 0, externalCodec: undefined as Promise<unknown> | undefined,
  compress: undefined as undefined | ((bytes: Uint8Array) => Error | undefined | Promise<Error | undefined>),
  decompress: undefined as undefined | ((bytes: Uint8Array) => Error | undefined | Promise<Error | undefined>),
}));
vi.mock('node:os', async importOriginal => ({
  ...await importOriginal<typeof import('node:os')>(), availableParallelism: () => 4, freemem: () => 8 * 2 ** 30,
}));
vi.mock('@origintrail-official/dkg-core', async importOriginal => {
  const actual = await importOriginal<typeof import('@origintrail-official/dkg-core')>();
  return {
    ...actual,
    gzipBounded: async (...args: Parameters<typeof actual.gzipBounded>) => {
      // Only a verification lane compresses with this ceiling; the supplier's own codec calls pass through.
      if (args[1].maxOutputBytes !== 16 * 1024 * 1024) return actual.gzipBounded(...args);
      const failure = await codecs.compress?.(args[0]);
      if (failure) throw failure;
      if (codecs.holdLanes > 0) {
        await new Promise<void>(resolve => {
          codecs.held.push(resolve);
          if (codecs.held.length === codecs.holdLanes) {
            codecs.holdLanes = 0;
            // Real unrelated traffic reserves 47 MiB before either checkpoint lane dispatches.
            codecs.externalCodec = actual.gzipBounded(randomBytes(15 * 1024 * 1024), {
              maxInputBytes: 16 * 1024 * 1024, maxOutputBytes: 16 * 1024 * 1024, timeoutMs: 5_000,
            }).then(() => undefined, error => error);
            for (const start of codecs.held.splice(0)) start();
          }
        });
      }
      try { return await actual.gzipBounded(...args); } catch (error) {
        if (error instanceof actual.BoundedGzipCapacityError) codecs.refused++;
        throw error;
      }
    },
    gunzipBounded: async (...args: Parameters<typeof actual.gunzipBounded>) => {
      const failure = await codecs.decompress?.(args[0]);
      if (failure) throw failure;
      if (codecs.gunzipRefusals > 0) { codecs.gunzipRefusals--; throw new actual.BoundedGzipCapacityError(); }
      return actual.gunzipBounded(...args);
    },
  };
});
afterEach(async () => {
  const externalFailure = await codecs.externalCodec;
  Object.assign(codecs, { externalCodec: undefined, holdLanes: 0, refused: 0, gunzipRefusals: 0, compress: undefined, decompress: undefined });
  codecs.held.length = 0;
  if (externalFailure !== undefined) throw externalFailure;
});

it('waits when other real codec traffic consumes the capacity left by the two checkpoint lanes', async () => {
  const f = await checkpointFixture();
  codecs.holdLanes = 2;
  const result = await f.run();
  expect(result.manifest.assets).toHaveLength(3);
  expect(codecs.refused).toBeGreaterThan(0);
}, 30_000);

it('waits for capacity to decompress a compressed asset too', async () => {
  const f = await checkpointFixture({ payloadBytes: [14, 4000, 14] });
  codecs.gunzipRefusals = 3;
  const result = await f.run();
  expect(result.manifest.assets).toHaveLength(3);
  expect(codecs.gunzipRefusals).toBe(0);
}, 30_000);

it('ends a wait with the reason the job was cancelled', async () => {
  const f = await checkpointFixture();
  const reason = new Error('retired');
  const { BoundedGzipCapacityError } = await vi.importActual<typeof import('@origintrail-official/dkg-core')>('@origintrail-official/dkg-core');
  const waiting = new Set<string>();
  codecs.compress = bytes => {
    // Cancel once every lane waits, so none is still inside a verification thread that the cancellation closes.
    waiting.add(Buffer.from(bytes).toString());
    if (waiting.size === 2) f.abort.abort(reason);
    return new BoundedGzipCapacityError();
  };
  await expect(f.run()).rejects.toBe(reason);
}, 30_000);

it('still fails the job on any other codec failure', async () => {
  const f = await checkpointFixture();
  const failure = new Error('codec failed');
  const compress = vi.fn(() => failure);
  codecs.compress = compress;
  await expect(f.run()).rejects.toBe(failure);
  expect(compress.mock.calls.length).toBeLessThanOrEqual(3);
}, 30_000);

it.each(['compress', 'decompress'] as const)('retires a %s capacity wait when another lane fails', async phase => {
  const f = await checkpointFixture({ payloadBytes: [4000, 4000, 4000] });
  const { BoundedGzipCapacityError } = await vi.importActual<typeof import('@origintrail-official/dkg-core')>('@origintrail-official/dkg-core');
  const failure = new Error('sibling codec failed');
  let waitingKey: string | undefined, attempts = 0, releaseFailure!: () => void;
  const waiting = new Promise<void>(resolve => { releaseFailure = resolve; });
  codecs[phase] = async bytes => {
    const key = Buffer.from(bytes).toString('base64');
    waitingKey ??= key;
    if (key !== waitingKey) { await waiting; return failure; }
    // A second attempt proves the lane has entered its capacity-wait loop before the sibling fails.
    if (++attempts === 2) releaseFailure();
    return new BoundedGzipCapacityError();
  };
  let settled = false;
  const result = f.run().then(value => value, error => error).finally(() => { settled = true; });
  try {
    await waiting;
    await expect.poll(() => settled, { timeout: 2_000 }).toBe(true);
    expect(await result).toBe(failure);
    expect(f.abort.signal.aborted).toBe(false); // The pool, not the caller/deadline, retired the wait.
    const finalAttempts = attempts;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(attempts).toBe(finalAttempts);
  } finally {
    f.abort.abort(failure);
    await result;
  }
}, 30_000);


it.each(['compress', 'decompress'] as const)('expires the original job deadline during a %s capacity wait', async phase => {
  const f = await checkpointFixture({ payloadBytes: [4000, 4000, 4000] });
  const { BoundedGzipCapacityError } = await vi.importActual<typeof import('@origintrail-official/dkg-core')>('@origintrail-official/dkg-core');
  const refuse = vi.fn(() => new BoundedGzipCapacityError());
  codecs[phase] = refuse;
  let settled = false;
  const result = f.run(f.directory, 3_000).then(value => value, error => error).finally(() => { settled = true; });
  try {
    await expect.poll(() => refuse.mock.calls.length, { timeout: 2_500 }).toBeGreaterThan(2);
    await expect.poll(() => settled, { timeout: 4_000 }).toBe(true);
    expect(await result).toMatchObject({ name: 'TimeoutError' });
    expect(f.abort.signal.aborted).toBe(false);
    const finalAttempts = refuse.mock.calls.length;
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(refuse.mock.calls).toHaveLength(finalAttempts);
    expect(f.readFresh).not.toHaveBeenCalled();
    const staged = await readdir(join(f.directory, 'public-snapshot-checkpoints'), { recursive: true });
    expect(staged.some(file => file.endsWith('manifest.json'))).toBe(false);
  } finally {
    // Emergency cleanup only: successful assertions require the original deadline to have retired the job.
    f.abort.abort(new Error('test cleanup'));
    await result;
  }
}, 15_000);

it.each(['compress', 'decompress'] as const)('checks the direct preparation deadline on every %s retry with an untimed signal', async phase => {
  const f = await checkpointFixture({ payloadBytes: [4000, 4000, 4000] });
  const { BoundedGzipCapacityError } = await vi.importActual<typeof import('@origintrail-official/dkg-core')>('@origintrail-official/dkg-core');
  const refuse = vi.fn(() => new BoundedGzipCapacityError());
  codecs[phase] = refuse;
  const deadline = Date.now() + 30_000;
  const signal = f.abort.signal;
  let settled = false;
  const result = preparePublicSnapshotCheckpoint({ router: f.router, ensurePeerConnected: async () => {} }, {
    initial: f.initial, readFresh: f.readFresh, peerBatches: async function* () { yield [f.supplierPeer]; },
    dataDir: f.directory, deadline, signal, assertCurrent: () => signal.throwIfAborted(),
  }).then(value => value, error => error).finally(() => { settled = true; });
  const now = vi.spyOn(Date, 'now');
  try {
    await expect.poll(() => refuse.mock.calls.length, { timeout: 5_000 }).toBeGreaterThan(2);
    // Advance the wall clock alone. There is no abort timer on this signal.
    now.mockReturnValue(deadline);
    await expect.poll(() => settled, { timeout: 1_500 }).toBe(true);
    expect(await result).toMatchObject({ message: 'Checkpoint job deadline exceeded' });
    expect(signal.aborted).toBe(false);
    expect(f.readFresh).not.toHaveBeenCalled();
  } finally {
    now.mockRestore();
    f.abort.abort(new Error('test cleanup'));
    await result;
  }
}, 15_000);
