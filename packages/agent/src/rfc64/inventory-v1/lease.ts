// SPDX-License-Identifier: Apache-2.0
/** Exclusive DK6L ownership shared by normal opens and offline rollback. */
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { InventoryV1OpenError } from './open-error.js';
import { INVENTORY_V1_FILE_MODE } from './sql.js';
import { readValidSqliteHeaderIdentity } from './sqlite-header.js';
import { readIdentity, isFreshIdentity, isBusySqliteError, isCorruptSqliteError, readPragmaInteger,
  type DatabaseIdentityV1, type DatabaseSyncV1, type SqliteModuleV1 } from './database-identity.js';
import { pathEntryExists, rejectOrphanedSqliteSidecars, createSecureEmptyFile,
  applySecurePermissions, tightenOwnedFileMode, assertOwnedRegularFile } from './owned-files.js';

const LEASE_DATABASE_NAME = 'inventory-v1.lease.sqlite3';
const LEASE_FILE_SUFFIXES = ['', '-journal'] as const;
const LEASE_APPLICATION_ID = 0x444b364c;
const LEASE_USER_VERSION = 1;
const LEASE_CREATION_RACE_TIMEOUT_MS = 1_000;
const LEASE_CREATION_RACE_RETRY_MS = 10;

export interface InventoryV1Lease {
  readonly database: DatabaseSyncV1;
}

export function inventoryLeasePath(databasePath: string): string {
  return join(dirname(databasePath), LEASE_DATABASE_NAME);
}

export async function acquireInventoryLease(
  sqlite: SqliteModuleV1,
  databasePath: string,
): Promise<InventoryV1Lease> {
  const path = inventoryLeasePath(databasePath);
  const existedAtEntry = pathEntryExists(path);
  if (!existedAtEntry) {
    rejectOrphanedSqliteSidecars(path, 'inventory lifetime lease');
  }
  let createdByThisOpen = false;
  if (existedAtEntry) {
    assertLeaseUnitOwnersAndTypes(path);
    assertCommittedLeaseHeaderBeforeOpen(path);
  } else {
    try {
      createSecureEmptyFile(path);
      createdByThisOpen = true;
    } catch (cause) {
      if ((cause as NodeJS.ErrnoException).code !== 'EEXIST') throw cause;
      // Only an opener that lost this exact wx race may briefly wait for the
      // winner to publish a committed DK6L/v1 header. A lease that existed at
      // entry never gets this grace period: headerless and zero/zero remnants
      // fail closed for offline removal.
      await waitForCommittedRacingLease(path);
    }
  }
  applySecurePermissions(path, INVENTORY_V1_FILE_MODE, 'file');

  let database: DatabaseSyncV1 | null = null;
  let transactionOpen = false;
  try {
    database = new sqlite.DatabaseSync(path);
    database.exec(`
      PRAGMA busy_timeout = 0;
      PRAGMA synchronous = FULL;
      PRAGMA locking_mode = EXCLUSIVE;
    `);
    const journalMode = database.prepare(
      createdByThisOpen ? 'PRAGMA journal_mode = DELETE' : 'PRAGMA journal_mode',
    ).get();
    if (
      journalMode === undefined
      || String(journalMode.journal_mode).toLowerCase() !== 'delete'
    ) {
      throw new InventoryV1OpenError(
        'ambiguous-database',
        'inventory lifetime lease must use SQLite rollback-journal mode',
      );
    }
    database.exec('BEGIN EXCLUSIVE');
    transactionOpen = true;
    const identity = readIdentity(database);
    if (createdByThisOpen) {
      if (!isFreshIdentity(identity) || identity.userObjects.length !== 0) {
        throw new InventoryV1OpenError(
          'ambiguous-database',
          'new inventory lease lost its pristine identity before initialization',
        );
      }
      database.exec(`
        PRAGMA application_id = ${LEASE_APPLICATION_ID};
        PRAGMA user_version = ${LEASE_USER_VERSION};
        COMMIT;
        BEGIN EXCLUSIVE;
      `);
    } else {
      assertLeaseIdentity(identity);
    }
    assertLeaseIdentity(readIdentity(database));
    verifyLeasePragmas(database);
    if (!database.isTransaction) {
      throw new InventoryV1OpenError(
        'database-io',
        'inventory lifetime lease lost its exclusive transaction before publication',
      );
    }
    tightenOwnedFileMode(path);
    return { database };
  } catch (cause) {
    if (transactionOpen) {
      try { database?.exec('ROLLBACK'); } catch { /* retain the lease acquisition failure */ }
    }
    try { database?.close(); } catch { /* retain the lease acquisition failure */ }
    if (cause instanceof InventoryV1OpenError) throw cause;
    if (isBusySqliteError(cause)) {
      throw new InventoryV1OpenError(
        'database-busy',
        'another process holds the RFC-64 inventory lifetime lease',
        { cause },
      );
    }
    if (isCorruptSqliteError(cause)) {
      const identity = readValidSqliteHeaderIdentity(path);
      if (identity?.applicationId === LEASE_APPLICATION_ID && identity.userVersion > LEASE_USER_VERSION) {
        throw new InventoryV1OpenError(
          'newer-schema',
          'corrupt inventory lease has a newer user_version and will not be modified',
          { cause },
        );
      }
      if (identity !== null && identity.applicationId !== 0 && identity.applicationId !== LEASE_APPLICATION_ID) {
        throw new InventoryV1OpenError(
          'foreign-database',
          'corrupt inventory lease has a foreign application_id and will not be modified',
          { cause },
        );
      }
      throw new InventoryV1OpenError(
        'ambiguous-database',
        'corrupt inventory lifetime lease will not be modified or quarantined',
        { cause },
      );
    }
    throw new InventoryV1OpenError(
      'database-io',
      'failed to acquire the RFC-64 inventory lifetime lease',
      { cause },
    );
  }
}

function assertLeaseUnitOwnersAndTypes(path: string): void {
  for (const suffix of LEASE_FILE_SUFFIXES) {
    const member = `${path}${suffix}`;
    if (!pathEntryExists(member)) continue;
    assertOwnedRegularFile(member, `inventory lifetime lease${suffix}`);
  }
  for (const suffix of ['-wal', '-shm'] as const) {
    const member = `${path}${suffix}`;
    if (!pathEntryExists(member)) continue;
    assertOwnedRegularFile(member, `inventory lifetime lease${suffix}`);
    throw new InventoryV1OpenError(
      'ambiguous-database',
      'inventory lifetime lease has unexpected WAL sidecars and will not be modified',
    );
  }
}

function assertCommittedLeaseHeaderBeforeOpen(path: string): void {
  const identity = readValidSqliteHeaderIdentity(path);
  if (identity === null) {
    throw new InventoryV1OpenError(
      'ambiguous-database',
      'pre-existing headerless inventory lifetime lease will not be initialized or modified',
    );
  }
  if (identity.applicationId !== LEASE_APPLICATION_ID) {
    throw new InventoryV1OpenError(
      identity.applicationId === 0 ? 'ambiguous-database' : 'foreign-database',
      'inventory lifetime lease application_id is not the frozen DK6L identity',
    );
  }
  if (identity.userVersion > LEASE_USER_VERSION) {
    throw new InventoryV1OpenError(
      'newer-schema',
      'inventory lifetime lease user_version is newer than supported version 1',
    );
  }
  if (identity.userVersion !== LEASE_USER_VERSION) {
    throw new InventoryV1OpenError(
      'ambiguous-database',
      'inventory lifetime lease is not a committed v1 lease',
    );
  }
}

async function waitForCommittedRacingLease(path: string): Promise<void> {
  const deadline = Date.now() + LEASE_CREATION_RACE_TIMEOUT_MS;
  while (true) {
    assertLeaseUnitOwnersAndTypes(path);
    const identity = readValidSqliteHeaderIdentity(path);
    if (
      identity?.applicationId === LEASE_APPLICATION_ID
      && identity.userVersion === LEASE_USER_VERSION
    ) {
      return;
    }
    if (
      identity !== null
      && (
        identity.applicationId !== 0
        || identity.userVersion !== 0
      )
    ) {
      assertCommittedLeaseHeaderBeforeOpen(path);
    }
    if (Date.now() >= deadline) {
      throw new InventoryV1OpenError(
        'ambiguous-database',
        'racing lease creator did not publish a committed DK6L/v1 identity',
      );
    }
    await delay(LEASE_CREATION_RACE_RETRY_MS);
  }
}

function assertLeaseIdentity(identity: DatabaseIdentityV1): void {
  if (identity.applicationId !== LEASE_APPLICATION_ID) {
    throw new InventoryV1OpenError(
      identity.applicationId === 0 ? 'ambiguous-database' : 'foreign-database',
      'inventory lifetime lease application_id is not the frozen DK6L identity',
    );
  }
  if (identity.userVersion > LEASE_USER_VERSION) {
    throw new InventoryV1OpenError(
      'newer-schema',
      'inventory lifetime lease user_version is newer than supported version 1',
    );
  }
  if (identity.userVersion !== LEASE_USER_VERSION || identity.userObjects.length !== 0) {
    throw new InventoryV1OpenError(
      'ambiguous-database',
      'inventory lifetime lease schema is not the frozen empty v1 schema',
    );
  }
}

function verifyLeasePragmas(database: DatabaseSyncV1): void {
  const journalMode = database.prepare('PRAGMA journal_mode').get();
  const lockingMode = database.prepare('PRAGMA locking_mode').get();
  if (String(journalMode?.journal_mode).toLowerCase() !== 'delete') {
    throw new InventoryV1OpenError('pragma-mismatch', 'inventory lease refused journal_mode=DELETE');
  }
  if (String(lockingMode?.locking_mode).toLowerCase() !== 'exclusive') {
    throw new InventoryV1OpenError('pragma-mismatch', 'inventory lease refused locking_mode=EXCLUSIVE');
  }
  if (readPragmaInteger(database, 'synchronous') !== 2) {
    throw new InventoryV1OpenError('pragma-mismatch', 'inventory lease refused synchronous=FULL');
  }
  if (readPragmaInteger(database, 'busy_timeout') !== 0) {
    throw new InventoryV1OpenError('pragma-mismatch', 'inventory lease refused busy_timeout=0');
  }
}

export function releaseInventoryLease(lease: InventoryV1Lease | null): void {
  if (lease === null) return;
  try {
    lease.database.exec('ROLLBACK');
  } finally {
    lease.database.close();
  }
}
