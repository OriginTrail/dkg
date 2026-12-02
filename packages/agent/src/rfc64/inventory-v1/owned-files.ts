// SPDX-License-Identifier: Apache-2.0
/** Inventory-owned paths, permissions and durability; independent of opening or migration. */
import { closeSync, fsyncSync, lstatSync, mkdirSync, openSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, sep } from 'node:path';
import { applyRfc64OwnerOnlyPermissionsSyncV1, assertRfc64FilesystemOwnerSyncV1,
  fsyncRfc64DirectorySyncV1, rfc64RegularFileFsyncOpenFlagsV1 } from '../secure-filesystem-policy-v1.js';
import { InventoryV1OpenError } from './open-error.js';
import { INVENTORY_V1_DIRECTORY_MODE, INVENTORY_V1_FILE_MODE } from './sql.js';

const RECOVERY_MARKER_SUFFIX = '.rebuild-required';
const OWNED_FILE_SUFFIXES = ['', '-journal', '-wal', '-shm'] as const;

export function prepareSecureDirectory(dataDirectory: string, directoryPath: string): void {
  const relativeDirectory = relative(dataDirectory, directoryPath);
  if (
    relativeDirectory === '..'
    || relativeDirectory.startsWith(`..${sep}`)
    || isAbsolute(relativeDirectory)
  ) {
    throw new InventoryV1OpenError(
      'unsafe-path',
      'inventory database directory must remain within the declared DKG data directory',
    );
  }

  if (pathEntryExists(dataDirectory)) {
    rejectSymlink(dataDirectory, 'DKG data directory');
    assertFilesystemOwner(dataDirectory);
  } else {
    // The declared data-directory boundary may itself be new. Components above
    // that caller-selected boundary are intentionally outside adapter policy.
    mkdirSync(dataDirectory, { recursive: true, mode: INVENTORY_V1_DIRECTORY_MODE });
    rejectSymlink(dataDirectory, 'DKG data directory');
    assertFilesystemOwner(dataDirectory);
  }

  let currentDirectory = dataDirectory;
  for (const component of relativeDirectory.split(sep).filter((value) => value.length !== 0)) {
    // The current parent was owner-checked before this content mutation.
    const nextDirectory = join(currentDirectory, component);
    if (pathEntryExists(nextDirectory)) {
      rejectSymlink(nextDirectory, 'inventory directory path component');
      assertFilesystemOwner(nextDirectory);
    } else {
      mkdirSync(nextDirectory, { mode: INVENTORY_V1_DIRECTORY_MODE });
      rejectSymlink(nextDirectory, 'inventory directory path component');
      assertFilesystemOwner(nextDirectory);
    }
    currentDirectory = nextDirectory;
  }
  applySecurePermissions(directoryPath, INVENTORY_V1_DIRECTORY_MODE, 'directory');
}

export function createSecureEmptyFile(databasePath: string): void {
  const descriptor = openSync(databasePath, 'wx', INVENTORY_V1_FILE_MODE);
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
  applySecurePermissions(databasePath, INVENTORY_V1_FILE_MODE, 'file');
}

export function tightenOwnedFileMode(databasePath: string): void {
  applySecurePermissions(databasePath, INVENTORY_V1_FILE_MODE, 'file');
}

export function assertFilesystemOwner(path: string): void {
  try {
    assertRfc64FilesystemOwnerSyncV1(path);
  } catch (cause) {
    throw new InventoryV1OpenError(
      'database-io',
      `inventory path is not owned by the current process: ${path}`,
      { cause },
    );
  }
}

export function assertOwnedUnitOwners(databasePath: string): void {
  for (const suffix of OWNED_FILE_SUFFIXES) {
    const path = `${databasePath}${suffix}`;
    if (pathEntryExists(path)) {
      assertOwnedRegularFile(path, `inventory database${suffix}`);
    }
  }
}

export function applySecurePermissions(
  path: string,
  mode: number,
  entryKind: 'file' | 'directory',
): void {
  // Never let chmod or Set-Acl turn a foreign existing entry into an owned one.
  // Newly created entries are also checked because they must already be owned
  // by this process before their permissions are tightened.
  try {
    applyRfc64OwnerOnlyPermissionsSyncV1(path, mode, { entryKind });
  } catch (cause) {
    throw new InventoryV1OpenError('database-io', `failed to set secure permissions on ${path}`, { cause });
  }
}

export function rejectOwnedFileSymlinks(databasePath: string): void {
  for (const suffix of OWNED_FILE_SUFFIXES) {
    const path = `${databasePath}${suffix}`;
    if (pathEntryExists(path)) rejectSymlink(path, `inventory database${suffix}`);
  }
}

export function rejectOrphanedSqliteSidecars(mainPath: string, label: string): void {
  if (pathEntryExists(mainPath)) return;
  for (const suffix of ['-journal', '-wal', '-shm'] as const) {
    if (!pathEntryExists(`${mainPath}${suffix}`)) continue;
    throw new InventoryV1OpenError(
      'ambiguous-database',
      `orphaned ${label} sidecars exist without a main database and will not be modified`,
    );
  }
}

export function rejectSymlink(path: string, label: string): void {
  if (lstatSync(path).isSymbolicLink()) {
    throw new InventoryV1OpenError('unsafe-path', `${label} must not be a symbolic link`);
  }
}

export function assertOwnedRegularFile(path: string, label: string): void {
  rejectSymlink(path, label);
  if (!lstatSync(path).isFile()) {
    throw new InventoryV1OpenError('unsafe-path', `${label} must be a regular file`);
  }
  assertFilesystemOwner(path);
}

export function assertOwnedDirectory(path: string, label: string): void {
  rejectSymlink(path, label);
  if (!lstatSync(path).isDirectory()) {
    throw new InventoryV1OpenError('unsafe-path', `${label} must be a directory`);
  }
  assertFilesystemOwner(path);
}

export function assertSameFilesystem(path: string, directoryPath: string, label: string): void {
  try {
    if (statSync(path).dev !== statSync(directoryPath).dev) {
      throw new InventoryV1OpenError(
        'unsafe-path',
        `${label} is not on the quarantine generation filesystem`,
      );
    }
  } catch (cause) {
    if (cause instanceof InventoryV1OpenError) throw cause;
    throw new InventoryV1OpenError(
      'database-io',
      `failed to verify same-filesystem recovery for ${label}`,
      { cause },
    );
  }
}

export function fsyncRegularFile(path: string, label: string): void {
  assertOwnedRegularFile(path, label);
  let descriptor: number | undefined;
  try {
    // Windows implements fsync with FlushFileBuffers, which rejects a handle
    // opened for read-only access with EPERM. The entry is already an owned
    // regular file; opening r+ grants the required handle access without
    // changing bytes, while POSIX retains its narrower read-only descriptor.
    descriptor = openSync(path, rfc64RegularFileFsyncOpenFlagsV1());
    fsyncSync(descriptor);
  } catch (cause) {
    throw new InventoryV1OpenError('database-io', `failed to fsync ${label}`, { cause });
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
  }
}

export function pathEntryExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw new InventoryV1OpenError('database-io', `failed to inspect filesystem entry ${path}`, { cause });
  }
}

export function fsyncDirectory(path: string): void {
  fsyncRfc64DirectorySyncV1(path);
}

export function assertTargetJournalModeCoherence(databasePath: string): void {
  if (
    pathEntryExists(`${databasePath}-journal`)
    && (
      pathEntryExists(`${databasePath}-wal`)
      || pathEntryExists(`${databasePath}-shm`)
    )
  ) {
    throw new InventoryV1OpenError(
      'ambiguous-database',
      'inventory target mixes rollback-journal and WAL evidence and will not be opened or modified',
    );
  }
}

export function recoveryMarkerPath(databasePath: string): string {
  return `${databasePath}${RECOVERY_MARKER_SUFFIX}`;
}
