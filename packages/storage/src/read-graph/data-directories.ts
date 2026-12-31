// SPDX-License-Identifier: Apache-2.0

/**
 * The data directories of the nodes whose stores share a backend's runtime in
 * this process. Any of those nodes may be the one a later process starts
 * alone, or the one an update rolls back. So each directory keeps the journal
 * of the dirty marks the store refused (`./mark-journal.ts`), with the token
 * that identifies it to the records of build progress (`./build-progress.ts`),
 * and, once the backend may hold read-graph partitions, the note that tells a
 * rollback to drop them (`../read-graph-partition-marker.ts`).
 */

import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { noteReadGraphPartitions } from '../read-graph-partition-marker.js';
import type { ReadGraphBackendRuntime } from './runtime.js';

const DIRECTORIES = new WeakMap<ReadGraphBackendRuntime, Set<string>>();

/**
 * Add a node's data directory to the runtime's. If the backend may already
 * hold read-graph partitions, the directory notes so at once.
 */
export function addReadGraphDataDirectory(runtime: ReadGraphBackendRuntime, dataDir: string): void {
  const directories = DIRECTORIES.get(runtime) ?? new Set<string>();
  DIRECTORIES.set(runtime, directories.add(dataDir));
  if (runtime.mayHoldPartitions === true) noteReadGraphPartitions(dataDir);
}

/** The runtime's data directories. */
export function readGraphDataDirectories(runtime: ReadGraphBackendRuntime): readonly string[] {
  return [...(DIRECTORIES.get(runtime) ?? [])];
}

/** The file in a data directory that keeps the token of its identity (`readGraphDataDirectoryId`). */
export const READ_GRAPH_DATA_DIRECTORY_TOKEN_FILE = 'read-graph-data-directory-token';
const TOKEN = /^[0-9a-f]{32}$/;

/**
 * A data directory as a record of build progress names it (`./build-progress.ts`): the first 16 hex digits of the
 * SHA-256 of its absolute path and of a random token it keeps (`READ_GRAPH_DATA_DIRECTORY_TOKEN_FILE`). Another volume
 * at the same path, or the directory made again there, keeps another token, and a copy has another path. `undefined`
 * while it keeps no readable token.
 */
export function readGraphDataDirectoryId(dataDir: string): string | undefined {
  const path = resolve(dataDir);
  let token: string;
  try {
    token = readFileSync(join(path, READ_GRAPH_DATA_DIRECTORY_TOKEN_FILE), 'utf8').trim();
  } catch {
    return undefined;
  }
  return TOKEN.test(token) ? createHash('sha256').update(`${path}\n${token}`).digest('hex').slice(0, 16) : undefined;
}

/** {@link readGraphDataDirectoryId}, giving the directory a new token first when it keeps no readable one. */
export function makeReadGraphDataDirectoryId(dataDir: string): string | undefined {
  const id = readGraphDataDirectoryId(dataDir);
  if (id !== undefined) return id;
  try {
    writeFileSync(join(resolve(dataDir), READ_GRAPH_DATA_DIRECTORY_TOKEN_FILE), `${randomBytes(16).toString('hex')}\n`);
  } catch {
    return undefined;
  }
  return readGraphDataDirectoryId(dataDir);
}

/**
 * Note in `dataDir`, when there is one, and in each of the runtime's data
 * directories that the backend may hold read-graph partitions.
 */
export function noteReadGraphPartitionsOfRuntime(runtime: ReadGraphBackendRuntime, dataDir: string | undefined): void {
  const directories = new Set(readGraphDataDirectories(runtime));
  if (dataDir !== undefined) directories.add(dataDir);
  for (const directory of directories) noteReadGraphPartitions(directory);
}
