// SPDX-License-Identifier: Apache-2.0
/** One SQLite identity/schema boundary for opening, migration copies and rollback. */
import { InventoryV1OpenError } from './open-error.js';
import { INVENTORY_V1_USER_OBJECTS, normalizeInventoryV1SchemaSql } from './sql.js';

export type SqliteModuleV1 = typeof import('node:sqlite');
export type DatabaseSyncV1 = InstanceType<SqliteModuleV1['DatabaseSync']>;

export interface DatabaseIdentityV1 {
  applicationId: number;
  userVersion: number;
  userObjects: Array<{ name: string; sql: string | null }>;
}

export function readSchemaObjects(database: DatabaseSyncV1): DatabaseIdentityV1['userObjects'] {
  return database.prepare(
    `SELECT name, sql FROM sqlite_schema WHERE name NOT LIKE 'sqlite_%' ORDER BY name`,
  ).all().map((row) => ({
    name: assertString(row.name, 'sqlite_schema.name'),
    sql: row.sql === null ? null : assertString(row.sql, 'sqlite_schema.sql'),
  }));
}

export function readIdentity(database: DatabaseSyncV1): DatabaseIdentityV1 {
  return {
    applicationId: readPragmaInteger(database, 'application_id'),
    userVersion: readPragmaInteger(database, 'user_version'),
    userObjects: readSchemaObjects(database),
  };
}

export function isFreshIdentity(identity: DatabaseIdentityV1): boolean {
  return identity.applicationId === 0 && identity.userVersion === 0;
}

export function schemaMatches(
  objects: DatabaseIdentityV1['userObjects'],
  expectedObjects: Readonly<Record<string, string>> = INVENTORY_V1_USER_OBJECTS,
): boolean {
  if (objects.length !== Object.keys(expectedObjects).length) return false;
  return objects.every((object) => {
    const expected = expectedObjects[object.name];
    return expected !== undefined
      && object.sql !== null
      && normalizeInventoryV1SchemaSql(object.sql) === expected;
  });
}

export function readPragmaInteger(database: DatabaseSyncV1, pragma: string): number {
  const row = database.prepare(`PRAGMA ${pragma}`).get();
  if (row === undefined) throw new InventoryV1OpenError('database-io', `PRAGMA ${pragma} returned no row`);
  const value = Object.values(row)[0];
  if (typeof value !== 'number' || !Number.isSafeInteger(value)) {
    throw new InventoryV1OpenError('database-io', `PRAGMA ${pragma} returned a non-integer value`);
  }
  return value;
}

export function isCorruptSqliteError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  return errcode === 11 || errcode === 26;
}

export function isBusySqliteError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const errcode = (error as { errcode?: unknown }).errcode;
  return errcode === 5 || errcode === 6;
}

function assertString(value: unknown, label: string): string {
  if (typeof value !== 'string') {
    throw new InventoryV1OpenError('database-io', `${label} is not text`);
  }
  return value;
}
