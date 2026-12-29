// SPDX-License-Identifier: Apache-2.0

/**
 * When the assets of other authors' signed lists arrived on this node, and
 * which of them have expired here.
 *
 * A listed asset has no share operation, and its row has no time. So this node
 * keeps its own: one entry per asset and seal, for as long as the row is on the
 * list. A share that the author makes again has a new seal, and so an entry of
 * its own. `expired` stays with the entry: the row is still on the author's
 * list, and the next list must not bring the content back.
 *
 * One file per graph and author, replaced as a whole: a reader finds the old
 * or the new one. All are read once, at open; the persistence lease makes this
 * process their only writer. A directory of its own, and not a table of the
 * inventory, keeps the inventory readable for an older version. A file that
 * cannot be read counts as missing: its assets have arrived anew then, which
 * keeps them longer and removes nothing.
 */

import { createHash, randomBytes } from 'node:crypto';
import { lstat, open, readdir, rename, unlink } from 'node:fs/promises';
import { join, resolve } from 'node:path';

import {
  assertCanonicalDeterministicUalV1, assertCanonicalDigest, assertCanonicalEvmAddress, assertContextGraphIdV1,
  type ContextGraphIdV1, type Digest32V1, type EvmAddressV1,
} from '@origintrail-official/dkg-core';

import {
  assertRfc64ExistingDirectoryV1, createRfc64DurableFileStoreV1, ensureRfc64SecureDirectoryTreeV1,
} from './durable-file-store-v1.js';
import type { Rfc64PersistenceRootOwnershipV1 } from './persistence-root-ownership-v1-internal.js';
import { RFC64_SECURE_FILE_MODE_V1, applyRfc64OwnerOnlyPermissionsV1, fsyncRfc64DirectoryV1 } from './secure-filesystem-policy-v1.js';

export const RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1 = 'listed-arrivals-v1';
/** An entry takes about 200 bytes, and a list has at most 1,024 rows. */
const MAX_FILE_BYTES = 4 * 1024 * 1024;
const FILE_NAME = /^[0-9a-f]{64}\.json$/u;
/** Assets whose arrival is remembered until the clean-up has written it down. */
const MAX_NOTED = 16_384;

/**
 * `here`: on this node since `arrivedAt`. `leaving`: its removal has begun, and
 * the next clean-up completes it if it was cut short. `expired`: removed.
 */
export type ListedArrivalStateV1 = 'here' | 'leaving' | 'expired';

export interface ListedArrivalV1 {
  readonly kaUal: string;
  readonly sealDigest: Digest32V1;
  /** Milliseconds since 1970, by this node's clock. */
  readonly arrivedAt: number;
  readonly state: ListedArrivalStateV1;
}

/** The assets of one author in one graph. */
export interface ListedArrivalsV1 {
  readonly contextGraphId: ContextGraphIdV1;
  readonly authorAddress: EvmAddressV1;
  /** The applied lists that the entries were taken from: the head of each by its scope. */
  readonly heads: Readonly<Record<string, string>>;
  /** Since when no list of this author is applied here; null while one is. */
  readonly endedAt: number | null;
  readonly entries: readonly ListedArrivalV1[];
}

/** What the receiver of a list needs. */
export interface ListedArrivalsForReceiverV1 {
  /** Whether this very share has expired here. */
  hasExpired(contextGraphId: string, kaUal: string, sealDigest: string): boolean;
  /** The list writes the asset now. Kept in memory until the next clean-up writes it down. */
  noteArrival(contextGraphId: string, kaUal: string, sealDigest: string): void;
}

export interface Rfc64ListedArrivalStoreV1 extends ListedArrivalsForReceiverV1 {
  list(): readonly ListedArrivalsV1[];
  notedArrival(contextGraphId: string, kaUal: string, sealDigest: string): number | undefined;
  /** Forgets the arrivals from before `time`: what no clean-up has asked for by then belongs to a list that it leaves out. */
  dropNoted(time: number): void;
  /** Durable when it resolves; replaces what was kept for the graph and author. */
  put(arrivals: ListedArrivalsV1): Promise<void>;
  /** Durable when it resolves. */
  delete(arrivals: Pick<ListedArrivalsV1, 'contextGraphId' | 'authorAddress'>): Promise<void>;
  /** Waits for the write in flight; later ones are refused. */
  close(): Promise<void>;
}

export const listedArrivalKeyV1 = (kaUal: string, sealDigest: string): string => `${kaUal}\n${sealDigest}`;
const keyIn = (contextGraphId: string, kaUal: string, sealDigest: string) => `${contextGraphId}\n${listedArrivalKeyV1(kaUal, sealDigest)}`;
const fileOf = ({ contextGraphId, authorAddress }: Pick<ListedArrivalsV1, 'contextGraphId' | 'authorAddress'>) =>
  `${createHash('sha256').update(`${contextGraphId}\n${authorAddress}`).digest('hex')}.json`;

function encode({ contextGraphId, authorAddress, heads, endedAt, entries }: ListedArrivalsV1): Uint8Array {
  return new TextEncoder().encode(`${JSON.stringify({
    version: 1, contextGraphId, authorAddress, heads, endedAt,
    entries: entries.map(({ kaUal, sealDigest, arrivedAt, state }) => [kaUal, sealDigest, arrivedAt, state]),
  })}\n`);
}

function decode(bytes: Uint8Array): ListedArrivalsV1 {
  const input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) as Record<string, unknown>;
  const isTime = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
  if (input.version !== 1 || !Array.isArray(input.entries) || (input.endedAt !== null && !isTime(input.endedAt))) {
    throw new Error('The arrivals of a list are malformed');
  }
  const { contextGraphId, authorAddress } = input;
  assertContextGraphIdV1(contextGraphId, 'listed arrivals contextGraphId');
  assertCanonicalEvmAddress(authorAddress, 'listed arrivals authorAddress');
  const heads = Object.entries(input.heads as Record<string, unknown>);
  for (const digest of heads.flat()) assertCanonicalDigest(digest, 'listed arrivals head');
  return {
    contextGraphId, authorAddress, heads: Object.fromEntries(heads) as Record<string, string>, endedAt: input.endedAt as number | null,
    entries: input.entries.map(([kaUal, sealDigest, arrivedAt, state]: unknown[]) => {
      assertCanonicalDeterministicUalV1(kaUal as string);
      assertCanonicalDigest(sealDigest, 'listed arrivals sealDigest');
      if (!isTime(arrivedAt) || (state !== 'here' && state !== 'leaving' && state !== 'expired')) throw new Error('A listed arrival is malformed');
      return { kaUal: kaUal as string, sealDigest, arrivedAt, state };
    }),
  };
}

class FileListedArrivalStoreV1 implements Rfc64ListedArrivalStoreV1 {
  readonly #noted = new Map<string, number>();
  readonly #expired = new Set<string>();
  #tail: Promise<unknown> = Promise.resolve();
  #closed = false;

  constructor(
    private readonly ownership: Rfc64PersistenceRootOwnershipV1,
    private readonly directory: string,
    private readonly kept: Map<string, ListedArrivalsV1>,
  ) {
    for (const arrivals of kept.values()) this.#index(arrivals);
  }

  list(): readonly ListedArrivalsV1[] { return [...this.kept.values()]; }

  hasExpired(contextGraphId: string, kaUal: string, sealDigest: string): boolean {
    return this.#expired.has(keyIn(contextGraphId, kaUal, sealDigest));
  }

  noteArrival(contextGraphId: string, kaUal: string, sealDigest: string): void {
    const key = keyIn(contextGraphId, kaUal, sealDigest);
    // Without room the clean-up takes the time at which it first sees the row, which is later.
    if (!this.#noted.has(key) && this.#noted.size < MAX_NOTED) this.#noted.set(key, Date.now());
  }

  notedArrival(contextGraphId: string, kaUal: string, sealDigest: string): number | undefined {
    return this.#noted.get(keyIn(contextGraphId, kaUal, sealDigest));
  }

  dropNoted(time: number): void {
    for (const [key, at] of this.#noted) if (at < time) this.#noted.delete(key);
  }

  put(arrivals: ListedArrivalsV1): Promise<void> {
    return this.#inTurn(async () => {
      const file = fileOf(arrivals);
      const bytes = encode(arrivals);
      if (bytes.byteLength > MAX_FILE_BYTES) throw new Error('The arrivals of a list are too many for one file');
      await ensureRfc64SecureDirectoryTreeV1(this.directory, this.ownership.assertHeldAndGetRootPathV1(), 'owner-only');
      await replaceFile(this.directory, file, bytes);
      this.#forget(this.kept.get(file));
      this.kept.set(file, arrivals);
      this.#index(arrivals);
    });
  }

  delete(arrivals: Pick<ListedArrivalsV1, 'contextGraphId' | 'authorAddress'>): Promise<void> {
    return this.#inTurn(async () => {
      this.ownership.assertHeldAndGetRootPathV1();
      const file = fileOf(arrivals);
      if (!this.kept.has(file)) return;
      await unlink(join(this.directory, file)).catch((cause: NodeJS.ErrnoException) => { if (cause.code !== 'ENOENT') throw cause; });
      await fsyncRfc64DirectoryV1(this.directory);
      this.#forget(this.kept.get(file));
      this.kept.delete(file);
    });
  }

  async close(): Promise<void> {
    this.#closed = true;
    await this.#tail.catch(() => undefined);
  }

  #index({ contextGraphId, entries }: ListedArrivalsV1): void {
    for (const { kaUal, sealDigest, state } of entries) {
      const key = keyIn(contextGraphId, kaUal, sealDigest);
      this.#noted.delete(key);
      if (state !== 'here') this.#expired.add(key);
    }
  }

  #forget(arrivals: ListedArrivalsV1 | undefined): void {
    for (const { kaUal, sealDigest } of arrivals?.entries ?? []) {
      const key = keyIn(arrivals!.contextGraphId, kaUal, sealDigest);
      this.#expired.delete(key);
      this.#noted.delete(key);
    }
  }

  /** One write at a time keeps the files and what is in memory in step. */
  #inTurn(write: () => Promise<void>): Promise<void> {
    if (this.#closed) return Promise.reject(new Error('The store of listed arrivals is closed'));
    const next = this.#tail.catch(() => undefined).then(write);
    this.#tail = next;
    return next;
  }
}

/** A crash leaves the old file or the new one, never a part of one. */
async function replaceFile(directory: string, file: string, bytes: Uint8Array): Promise<void> {
  const temporary = join(directory, `.${file}.${randomBytes(8).toString('hex')}.tmp`);
  try {
    const handle = await open(temporary, 'wx', RFC64_SECURE_FILE_MODE_V1);
    try {
      await handle.writeFile(bytes);
      await handle.sync();
    } finally {
      await handle.close();
    }
    await applyRfc64OwnerOnlyPermissionsV1(temporary, RFC64_SECURE_FILE_MODE_V1, { entryKind: 'file' });
    await rename(temporary, join(directory, file));
  } catch (cause) {
    await unlink(temporary).catch(() => undefined);
    throw cause;
  }
  await fsyncRfc64DirectoryV1(directory);
}

/** Open only with package-internal authority backed by the live persistence lease. */
export async function openRfc64ListedArrivalStoreForOwnedPersistenceRootV1(
  ownership: Rfc64PersistenceRootOwnershipV1,
): Promise<Rfc64ListedArrivalStoreV1> {
  const directory = resolve(ownership.assertHeldAndGetRootPathV1(), RFC64_LISTED_ARRIVAL_DIRECTORY_NAME_V1);
  const kept = new Map<string, ListedArrivalsV1>();
  const exists = await lstat(directory).then(() => true, (cause: NodeJS.ErrnoException) => {
    if (cause.code === 'ENOENT') return false;
    throw cause;
  });
  if (exists) {
    await assertRfc64ExistingDirectoryV1(directory, 'RFC-64 listed arrivals directory', { access: 'owner-only' });
    const files = createRfc64DurableFileStoreV1<'listed-arrivals'>(directory);
    for (const file of (await readdir(directory)).sort()) {
      if (file.startsWith('.') && file.endsWith('.tmp')) await unlink(join(directory, file)).catch(() => undefined);
      if (!FILE_NAME.test(file)) continue;
      try {
        const bytes = await files.readOptionalBoundedBytes({ relativePath: file, maxBytes: MAX_FILE_BYTES, label: 'listed arrivals' });
        if (bytes === null) continue;
        const arrivals = decode(bytes);
        if (fileOf(arrivals) === file) kept.set(file, arrivals);
      } catch {
        // Counts as missing; the next clean-up replaces it.
      }
    }
  }
  return new FileListedArrivalStoreV1(ownership, directory, kept);
}
