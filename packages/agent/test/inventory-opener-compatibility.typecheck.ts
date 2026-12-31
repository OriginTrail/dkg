import {
  acquireInventoryLease, releaseInventoryLease, readIdentity, readValidSqliteHeaderIdentity,
  schemaMatches, type DatabaseIdentityV1, type DatabaseSyncV1, type InventoryV1Lease,
  type SqliteHeaderIdentityV1, type SqliteModuleV1,
} from '@origintrail-official/dkg-agent/dist/rfc64/inventory-v1/open.js';

// Existing callers can retain both values and types at the published subpath.
export async function inventoryOpenerCompatibility(sqlite: SqliteModuleV1, path: string): Promise<void> {
  const header: SqliteHeaderIdentityV1 | null = readValidSqliteHeaderIdentity(path);
  const lease: InventoryV1Lease = await acquireInventoryLease(sqlite, path);
  try {
    const database: DatabaseSyncV1 = lease.database;
    const identity: DatabaseIdentityV1 = readIdentity(database);
    if (header !== null) schemaMatches(identity.userObjects);
  } finally {
    releaseInventoryLease(lease);
  }
}
