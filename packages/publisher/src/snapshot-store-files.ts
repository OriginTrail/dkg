import type { Dirent } from 'node:fs';
import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { SNAPSHOT_RETIREMENT_PATTERN } from './finalized-snapshot-collector.js';

export const SNAPSHOT_FILE_PATTERN = /^([a-f0-9]{64})\.(?:nq|json)$/i;
export const SNAPSHOT_TEMP_FILE_PATTERN = /^([a-f0-9]{64})\.(?:nq|json|retired)\.\d+\.[a-f0-9-]+\.tmp$/i;
const SNAPSHOT_FILE_STAT_CONCURRENCY = 64;

export interface SnapshotStoreFile {
  path: string;
  name: string;
  hash: string;
}

export interface SnapshotStoreFileMetadata extends SnapshotStoreFile {
  size: number;
  mtimeMs: number;
}

export async function listSnapshotStoreFiles(directory: string): Promise<SnapshotStoreFile[]> {
  const read = async (path: string): Promise<Dirent<string>[]> => {
    try { return await readdir(path, { withFileTypes: true }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return []; throw error; }
  };
  const files: SnapshotStoreFile[] = [];
  // A snapshot volume can be mounted here. Do not recursively enter lost+found,
  // unrelated trees or symlinked directories before filtering payload names.
  for (const first of await read(directory)) {
    if (!first.isDirectory() || !/^[a-f0-9]{2}$/.test(first.name)) continue;
    const firstPath = join(directory, first.name);
    for (const second of await read(firstPath)) {
      if (!second.isDirectory() || !/^[a-f0-9]{2}$/.test(second.name)) continue;
      const secondPath = join(firstPath, second.name);
      for (const entry of await read(secondPath)) {
        if (!entry.isFile()) continue;
        const match = entry.name.match(SNAPSHOT_FILE_PATTERN)
          ?? entry.name.match(SNAPSHOT_TEMP_FILE_PATTERN)
          ?? entry.name.match(SNAPSHOT_RETIREMENT_PATTERN);
        if (!match?.[1] || !match[1].toLowerCase().startsWith(first.name + second.name)) continue;
        files.push({ path: join(secondPath, entry.name), name: entry.name, hash: match[1].toLowerCase() });
      }
    }
  }
  return files;
}

export async function statSnapshotStoreFiles(
  files: readonly SnapshotStoreFile[],
  latestMtimeMs: number,
): Promise<SnapshotStoreFileMetadata[]> {
  const result: SnapshotStoreFileMetadata[] = [];
  for (let offset = 0; offset < files.length; offset += SNAPSHOT_FILE_STAT_CONCURRENCY) {
    const batch = files.slice(offset, offset + SNAPSHOT_FILE_STAT_CONCURRENCY);
    const metadata = await Promise.all(batch.map(async (file) => {
      try {
        const fileStat = await stat(file.path);
        if (!fileStat.isFile() || fileStat.mtimeMs > latestMtimeMs) return null;
        return { ...file, size: fileStat.size, mtimeMs: fileStat.mtimeMs };
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
        throw error;
      }
    }));
    result.push(...metadata.filter((value): value is SnapshotStoreFileMetadata => value !== null));
  }
  return result;
}
