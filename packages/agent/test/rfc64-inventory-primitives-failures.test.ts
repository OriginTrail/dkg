import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { acquireInventoryLease, inventoryLeasePath, releaseInventoryLease } from '../src/rfc64/inventory-v1/lease.js';
import { readPragmaInteger, readSchemaObjects, type DatabaseSyncV1, type SqliteModuleV1 } from '../src/rfc64/inventory-v1/database-identity.js';
import { applySecurePermissions, assertOwnedDirectory, assertOwnedRegularFile, assertSameFilesystem,
  fsyncRegularFile, pathEntryExists, prepareSecureDirectory } from '../src/rfc64/inventory-v1/owned-files.js';

const faults = vi.hoisted(() => ({ stat: '', inspect: '', sync: false, permissions: false, crossDevice: '', closed: [] as number[] }));
vi.mock('node:fs', async importOriginal => {
  const fs = await importOriginal<typeof import('node:fs')>();
  return { ...fs,
    statSync: (...args: Parameters<typeof fs.statSync>) => {
      if (String(args[0]) === faults.stat) throw Object.assign(new Error('stat refused'), { code: 'EACCES' });
      const value = fs.statSync(...args);
      return String(args[0]) === faults.crossDevice ? { ...value, dev: Number(value.dev) + 1 } : value;
    },
    lstatSync: (...args: Parameters<typeof fs.lstatSync>) => {
      if (String(args[0]) === faults.inspect) throw Object.assign(new Error('inspect refused'), { code: 'EACCES' });
      return fs.lstatSync(...args);
    },
    fsyncSync: (fd: number) => {
      if (faults.sync) throw Object.assign(new Error('fsync refused'), { code: 'EIO' });
      return fs.fsyncSync(fd);
    },
    closeSync: (fd: number) => { faults.closed.push(fd); return fs.closeSync(fd); },
  };
});
vi.mock('../src/rfc64/secure-filesystem-policy-v1.js', async importOriginal => {
  const policy = await importOriginal<typeof import('../src/rfc64/secure-filesystem-policy-v1.js')>();
  return { ...policy, applyRfc64OwnerOnlyPermissionsSyncV1: (...args: Parameters<typeof policy.applyRfc64OwnerOnlyPermissionsSyncV1>) => {
    if (faults.permissions) throw new Error('permission update refused');
    return policy.applyRfc64OwnerOnlyPermissionsSyncV1(...args);
  } };
});

const dirs: string[] = [];
const directory = () => { const dir = mkdtempSync(join(tmpdir(), 'inventory-primitives-')); dirs.push(dir); return dir; };
afterEach(() => {
  Object.assign(faults, { stat: '', inspect: '', sync: false, permissions: false, crossDevice: '' });
  faults.closed.length = 0;
  vi.restoreAllMocks();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('inventory file durability failures', () => {
  it('refuses paths escaping the data boundary and wrong entry types without changing bytes', () => {
    const dir = directory();
    const file = join(dir, 'owned');
    writeFileSync(file, 'preserve me');
    expect(() => prepareSecureDirectory(dir, join(dir, '..', 'outside'))).toThrow(/within the declared/);
    expect(() => assertOwnedDirectory(file, 'inventory')).toThrow(/must be a directory/);
    expect(() => assertOwnedRegularFile(dir, 'inventory')).toThrow(/must be a regular file/);
    expect(readFileSync(file, 'utf8')).toBe('preserve me');
  });

  it('distinguishes cross-device recovery, failed stat, failed inspection and failed permissions', () => {
    const dir = directory(), file = join(dir, 'owned');
    writeFileSync(file, 'preserve me');
    faults.crossDevice = file;
    expect(() => assertSameFilesystem(file, dir, 'inventory')).toThrow(/not on the quarantine generation filesystem/);
    faults.crossDevice = '';
    faults.stat = file;
    expect(() => assertSameFilesystem(file, dir, 'inventory')).toThrow(/failed to verify same-filesystem/);
    faults.inspect = file;
    expect(() => pathEntryExists(file)).toThrow(/failed to inspect filesystem/);
    faults.permissions = true;
    expect(() => applySecurePermissions(file, 0o600, 'file')).toThrow(/failed to set secure permissions/);
    expect(readFileSync(file, 'utf8')).toBe('preserve me');
  });

  it('surfaces an fsync failure while closing its handle and keeping the file intact', () => {
    const file = join(directory(), 'owned');
    writeFileSync(file, 'preserve me');
    const closedBefore = faults.closed.length;
    faults.sync = true;
    expect(() => fsyncRegularFile(file, 'inventory')).toThrow(/failed to fsync inventory/);
    expect(faults.closed).toHaveLength(closedBefore + 1);
    faults.sync = false;
    fsyncRegularFile(file, 'inventory');
    expect(readFileSync(file, 'utf8')).toBe('preserve me');
    rmSync(file);
    expect(pathEntryExists(file)).toBe(false);
  });
});

/** A real SQLite connection with one injected driver result at the boundary under test. */
function sqliteFault(options: { pragma?: string; value?: unknown; after?: number; transaction?: boolean; initialSql?: string; openError?: unknown }) {
  const closed = vi.fn();
  const counts = new Map<string, number>();
  const sqlite = { DatabaseSync: class {
    constructor(path: string) {
      if (options.openError) throw options.openError;
      const database = new DatabaseSync(path);
      if (options.initialSql) database.exec(options.initialSql);
      return new Proxy(database, { get(target, key) {
        if (key === 'close') return () => { closed(); target.close(); };
        if (key === 'isTransaction' && options.transaction === false) return false;
        if (key === 'prepare') return (sql: string) => {
          const statement = target.prepare(sql);
          const call = (counts.get(sql) ?? 0) + 1; counts.set(sql, call);
          if (sql === options.pragma && call > (options.after ?? 0)) return new Proxy(statement, { get(stmt, member) {
            if (member === 'get') return () => options.value;
            const value = Reflect.get(stmt, member, stmt);
            return typeof value === 'function' ? value.bind(stmt) : value;
          } });
          return statement;
        };
        const value = Reflect.get(target, key, target);
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    }
  } } as unknown as SqliteModuleV1;
  return { sqlite, closed };
}

describe('inventory lease refuses unsafe driver outcomes', () => {
  it.each([
    ['missing journal result', { pragma: 'PRAGMA journal_mode = DELETE', value: undefined }, 'ambiguous-database'],
    ['wrong journal on recheck', { pragma: 'PRAGMA journal_mode', value: { journal_mode: 'wal' } }, 'pragma-mismatch'],
    ['nonexclusive locking', { pragma: 'PRAGMA locking_mode', value: { locking_mode: 'normal' } }, 'pragma-mismatch'],
    ['weak synchronization', { pragma: 'PRAGMA synchronous', value: { synchronous: 1 } }, 'pragma-mismatch'],
    ['nonzero busy timeout', { pragma: 'PRAGMA busy_timeout', value: { timeout: 10 } }, 'pragma-mismatch'],
    ['lost exclusive transaction', { transaction: false }, 'database-io'],
    ['new file populated before initialization', { initialSql: 'CREATE TABLE unexpected(x);' }, 'ambiguous-database'],
    ['foreign identity after initialization', { pragma: 'PRAGMA application_id', after: 1, value: { application_id: 42 } }, 'foreign-database'],
    ['newer version after initialization', { pragma: 'PRAGMA user_version', after: 1, value: { user_version: 2 } }, 'newer-schema'],
    ['older version after initialization', { pragma: 'PRAGMA user_version', after: 1, value: { user_version: 0 } }, 'ambiguous-database'],
  ] as const)('%s closes the connection and refuses publication', async (_label, options, reason) => {
    const { sqlite, closed } = sqliteFault(options);
    await expect(acquireInventoryLease(sqlite, join(directory(), 'inventory.sqlite3'))).rejects.toMatchObject({ code: reason });
    expect(closed).toHaveBeenCalledOnce();
  });

  it.each([
    [{ errcode: 5 }, 'database-busy'], [{ errcode: 11 }, 'ambiguous-database'],
    [new Error('storage offline'), 'database-io'],
  ])('classifies driver open failures without discarding the cause', async (cause, reason) => {
    const { sqlite } = sqliteFault({ openError: cause });
    await expect(acquireInventoryLease(sqlite, join(directory(), 'inventory.sqlite3'))).rejects.toMatchObject({ code: reason, cause });
  });

  it('refuses unexpected WAL evidence before opening or mutating a committed lease', async () => {
    const target = join(directory(), 'inventory.sqlite3');
    const { sqlite } = sqliteFault({});
    releaseInventoryLease(await acquireInventoryLease(sqlite, target));
    const lease = inventoryLeasePath(target), before = readFileSync(lease);
    writeFileSync(`${lease}-wal`, 'foreign WAL');
    const open = vi.fn();
    await expect(acquireInventoryLease({ DatabaseSync: open } as unknown as SqliteModuleV1, target))
      .rejects.toMatchObject({ code: 'ambiguous-database' });
    expect(open).not.toHaveBeenCalled();
    expect(readFileSync(lease)).toEqual(before);
    expect(readFileSync(`${lease}-wal`, 'utf8')).toBe('foreign WAL');
  });

  it('rejects malformed PRAGMA and schema rows instead of accepting coerced values', () => {
    const db = (row: unknown, rows: unknown[] = []) => ({ prepare: () => ({ get: () => row, all: () => rows }) }) as unknown as DatabaseSyncV1;
    expect(() => readPragmaInteger(db({ version: '1' }), 'user_version')).toThrow(/non-integer/);
    expect(() => readSchemaObjects(db(undefined, [{ name: 42, sql: null }]))).toThrow(/name is not text/);
    expect(() => readSchemaObjects(db(undefined, [{ name: 't', sql: 42 }]))).toThrow(/sql is not text/);
  });
});
