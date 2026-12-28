import { chmodSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

import {
  EIP1271_CANONICAL_ABI_RETURN_V1,
  verifyControlEnvelopeIssuerSignatureV1,
  verifyEip191ControlEnvelopeIssuerSignatureV1,
} from '@origintrail-official/dkg-chain';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1,
  canonicalizeSignedSwmAuthorInventoryHeadEnvelopeBytesV1,
  compareSwmAuthorInventoryRowsV1,
  computeSwmAuthorInventoryHeadObjectDigestV1,
  computeSwmAuthorInventoryRowsDigestV1,
  computeSwmAuthorInventoryScopeDigestV1,
  type SignedSwmAuthorInventoryHeadEnvelopeV1,
  type SwmAuthorInventoryHeadV1,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type SwmAuthorInventorySnapshotV1,
  type UnsignedSwmAuthorInventoryHeadEnvelopeV1,
} from '@origintrail-official/dkg-core';
import {
  INVENTORY_V1_DIRECTORY_MODE,
  INVENTORY_V1_DDL,
  INVENTORY_V1_FILE_MODE,
  INVENTORY_V1_LEGACY_USER_VERSION,
  INVENTORY_V1_POSIX_QUARANTINE_CAPABILITY,
  INVENTORY_V1_RELATIVE_PATH,
  INVENTORY_V1_USER_VERSION,
  INVENTORY_V1_V2_USER_VERSION,
  openInventoryV1,
  type Rfc64InventoryV1Foundation,
} from '../src/rfc64/inventory-v1/index.js';
import { CandidateInventoryV1 } from '../src/rfc64/inventory-v1/candidate.js';
import { INVENTORY_V1_STATEMENT_SQL } from '../src/rfc64/inventory-v1/statements.js';
import { openRfc64PersistenceV1 } from '../src/rfc64/persistence-v1.js';

const AUTHOR_WALLET = new ethers.Wallet(`0x${'33'.repeat(32)}`);
const OTHER_WALLET = new ethers.Wallet(`0x${'44'.repeat(32)}`);
const AUTHOR = AUTHOR_WALLET.address.toLowerCase();
const SCOPE = Object.freeze({
  networkId: 'otp:20430',
  contextGraphId: 'public-swm-persistence-fixture',
  governanceChainId: '20430',
  governanceContractAddress: '0x2222222222222222222222222222222222222222',
  ownershipTransitionDigest: null,
  subGraphName: null,
  authorAddress: AUTHOR,
  era: '0',
}) as SwmAuthorInventoryScopeV1;
const SCOPE_DIGEST = computeSwmAuthorInventoryScopeDigestV1(SCOPE);

const ROW_A = row('7', 'draft-a', 'share-a', '11', '22');
const ROW_B = row('8', 'draft-b', 'share-b', '33', '44');
const ROW_2 = row('2', 'draft-2', 'share-2', '12', '23');
const ROW_10 = row('10', 'draft-10', 'share-10', '13', '24');
const ROW_EXPIRING = Object.freeze({
  ...row('11', 'draft-expiring', 'share-expiring', '14', '25'),
  expiresAt: '1700000001000',
}) as SwmAuthorInventoryRowV1;
const MIGRATION_HEAD = `0x${'55'.repeat(32)}` as const;
const MIGRATION_ROWS = `0x${'66'.repeat(32)}` as const;
const directories: string[] = [];
const foundations: Rfc64InventoryV1Foundation[] = [];

afterEach(() => {
  for (const foundation of foundations.splice(0)) foundation.close();
  for (const directory of directories.splice(0)) {
    rmSync(directory, { recursive: true, force: true });
  }
});

describe('RFC-64 restart-safe SWM author inventory persistence', () => {
  it('rediscovers durable scopes, including empty heads, after native reopen and fences closed views', async () => {
    const directory = temporaryDirectory();
    const first = await openRfc64PersistenceV1(directory, { yieldAfterPurgeBatch: async () => {} });
    const genesis = snapshot([ROW_A]);
    first.swmAuthorInventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis, mutation: { kind: 'upsert', row: ROW_A }, expectedCurrentHeadDigest: null,
    });
    const empty = snapshot([], genesis);
    first.swmAuthorInventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: empty, mutation: { kind: 'remove', kaUal: ROW_A.kaUal }, expectedCurrentHeadDigest: genesis.head.objectDigest,
    });
    const otherScope = { ...SCOPE, contextGraphId: 'another-durable-scope' } as SwmAuthorInventoryScopeV1;
    first.swmAuthorInventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: snapshot([ROW_B], undefined, otherScope), mutation: { kind: 'upsert', row: ROW_B }, expectedCurrentHeadDigest: null,
    });
    await first.close();
    expect(() => first.swmAuthorInventory.listSwmAuthorInventoryScopesV1()).toThrow('owner is closed');
    const second = await openRfc64PersistenceV1(directory, { yieldAfterPurgeBatch: async () => {} });
    try {
      const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
      try {
        expect(second.swmAuthorInventory.listSwmAuthorInventoryScopesV1()).toEqual(expect.arrayContaining([SCOPE, otherScope]));
        expect(prepare.mock.calls.map(([sql]) => sql)).toEqual([INVENTORY_V1_STATEMENT_SQL.listSwmAuthorHeads, 'SELECT namespace,head_json FROM rfc64_swm_paged_heads']);
      } finally { prepare.mockRestore(); }
    } finally { await second.close(); }
  });

  it('refuses discovery when indexed author identity disagrees with the signed head', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(`PRAGMA foreign_keys = ON; ${INVENTORY_V1_DDL}`);
    const inventory = new CandidateInventoryV1(database);
    try {
      inventory.compareAndSwapSwmAuthorInventoryV1({ snapshot: snapshot([ROW_A]),
        mutation: { kind: 'upsert', row: ROW_A }, expectedCurrentHeadDigest: null });
      database.exec('PRAGMA foreign_keys = OFF');
      database.prepare('UPDATE rfc64_swm_author_inventory_heads_v1 SET author_address = ?').run(hexBytes(OTHER_WALLET.address));
      expect(() => inventory.listSwmAuthorInventoryScopesV1()).toThrowError(expect.objectContaining({ code: 'swm-inventory-database-corrupt' }));
    } finally { inventory.close(); }
  });

  it('reads one local inventory row through the fenced facade without materializing 512 rows', async () => {
    const persistence = await openRfc64PersistenceV1(temporaryDirectory(), {
      yieldAfterPurgeBatch: async () => {},
    });
    const inventory = persistence.swmAuthorInventory;
    const rows = Array.from({ length: 512 }, (_, i) => row(
      String(i + 1), `point-${i}`, `point-share-${i}`, '11', '22',
    ));
    try {
      const genesis = snapshot(rows);
      inventory.compareAndSwapMergeSwmAuthorInventoryV1({
        snapshot: genesis, mergeRows: rows, expectedCurrentHeadDigest: null,
      });
      const prepare = vi.spyOn(DatabaseSync.prototype, 'prepare');
      try {
        expect(inventory.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, rows[333].kaUal))
          .toEqual(rows[333]);
        expect(prepare.mock.calls.map(([sql]) => sql))
          .toEqual(['SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?', INVENTORY_V1_STATEMENT_SQL.getSwmAuthorRow]);
      } finally { prepare.mockRestore(); }
      expect(inventory.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, row('9999', 'absent', 'absent-share', '11', '22').kaUal))
        .toBeNull();
      expect(inventory.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, OTHER_WALLET.address.toLowerCase(), rows[333].kaUal))
        .toBeNull();
    } finally {
      await persistence.close();
    }
    expect(() => inventory.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, rows[333].kaUal))
      .toThrow('RFC-64 persistence owner is closed');
  });

  it('uses the full scope/author/KA primary key and refuses a corrupt local row', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(`PRAGMA foreign_keys = ON; ${INVENTORY_V1_DDL}`);
    const inventory = new CandidateInventoryV1(database);
    try {
      inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: snapshot([ROW_A]), mutation: { kind: 'upsert', row: ROW_A },
        expectedCurrentHeadDigest: null,
      });
      const plan = database.prepare(`EXPLAIN QUERY PLAN ${INVENTORY_V1_STATEMENT_SQL.getSwmAuthorRow}`)
        .all({ scope: hexBytes(SCOPE_DIGEST), author: hexBytes(AUTHOR), kaUal: ROW_A.kaUal });
      expect(plan).toHaveLength(1);
      expect(String(plan[0].detail)).toContain('PRIMARY KEY');
      expect(String(plan[0].detail)).toContain('ka_ual=?');
      expect(() => inventory.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, 'not-a-ual' as never))
        .toThrow();
      database.exec('PRAGMA ignore_check_constraints = ON');
      database.prepare('UPDATE rfc64_swm_author_inventory_rows_v1 SET assertion_version_u64be = zeroblob(8)')
        .run();
      expect(() => inventory.readSwmAuthorInventoryRowV1(SCOPE_DIGEST, AUTHOR, ROW_A.kaUal))
        .toThrow(/stored SWM author row is not canonical/);
    } finally { inventory.close(); }
  });

  it('reads only the local head digest without materializing inventory rows', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(`PRAGMA foreign_keys = ON; ${INVENTORY_V1_DDL}`);
    const inventory = new CandidateInventoryV1(database);
    try {
      const genesis = snapshot([ROW_A]);
      inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: genesis,
        mutation: { kind: 'upsert', row: ROW_A },
        expectedCurrentHeadDigest: null,
      });
      const prepare = vi.spyOn(database, 'prepare');
      try {
        expect(inventory.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR))
          .toBe(genesis.head.objectDigest);
        expect(prepare.mock.calls.map(([sql]) => sql))
          .toEqual(['SELECT head_json FROM rfc64_swm_paged_heads WHERE namespace=?', INVENTORY_V1_STATEMENT_SQL.getSwmAuthorHead]);
      } finally {
        prepare.mockRestore();
      }
    } finally {
      inventory.close();
    }
  });

  it('tracks absent, changed and deleted head digests through the fenced facade', async () => {
    const persistence = await openRfc64PersistenceV1(temporaryDirectory(), {
      yieldAfterPurgeBatch: async () => {},
    });
    const inventory = persistence.swmAuthorInventory;
    try {
      expect(inventory.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
      const genesis = snapshot([ROW_A]);
      inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: genesis, mutation: { kind: 'upsert', row: ROW_A },
        expectedCurrentHeadDigest: null,
      });
      const successor = snapshot([ROW_A, ROW_B], genesis);
      inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: successor, mutation: { kind: 'upsert', row: ROW_B },
        expectedCurrentHeadDigest: genesis.head.objectDigest,
      });
      expect(inventory.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR))
        .toBe(successor.head.objectDigest);
      inventory.deleteSwmAuthorInventoryV1({
        inventoryScopeDigest: SCOPE_DIGEST, authorAddress: AUTHOR,
        expectedCurrentHeadDigest: successor.head.objectDigest,
      });
      expect(inventory.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
    } finally {
      await persistence.close();
    }
    expect(() => inventory.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR))
      .toThrow('RFC-64 persistence owner is closed');
  });

  it('rejects malformed persisted head digests at the lightweight read boundary', () => {
    const database = new DatabaseSync(':memory:');
    database.exec(`PRAGMA foreign_keys = ON; ${INVENTORY_V1_DDL}`);
    const inventory = new CandidateInventoryV1(database);
    try {
      const genesis = snapshot([ROW_A]);
      inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: genesis, mutation: { kind: 'upsert', row: ROW_A },
        expectedCurrentHeadDigest: null,
      });
      database.exec("PRAGMA ignore_check_constraints = ON; UPDATE rfc64_swm_author_inventory_heads_v1 SET current_head_digest = X'01'");
      expect(() => inventory.readSwmAuthorInventoryHeadDigestV1(SCOPE_DIGEST, AUTHOR))
        .toThrowError(expect.objectContaining({ code: 'swm-inventory-database-corrupt' }));
    } finally {
      inventory.close();
    }
  });

  it('deletes the exact SWM author head and cascades its persisted rows', async () => {
    const directory = temporaryDirectory();
    const inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    const genesis = snapshot([ROW_A]);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    });

    expect(inventory.deleteSwmAuthorInventoryV1({
      inventoryScopeDigest: SCOPE_DIGEST,
      authorAddress: AUTHOR,
      expectedCurrentHeadDigest: genesis.head.objectDigest,
    })).toBeUndefined();
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();

    inventory.close();
    foundations.splice(foundations.indexOf(inventory), 1);
    const database = new DatabaseSync(join(directory, INVENTORY_V1_RELATIVE_PATH));
    try {
      expect(database.prepare(
        'SELECT count(*) AS count FROM rfc64_swm_author_inventory_heads_v1',
      ).get()?.count).toBe(0);
      expect(database.prepare(
        'SELECT count(*) AS count FROM rfc64_swm_author_inventory_rows_v1',
      ).get()?.count).toBe(0);
    } finally {
      database.close();
    }
  });

  it('treats exact SWM author inventory deletion as idempotent when absent', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const expectedCurrentHeadDigest = snapshot([ROW_A]).head.objectDigest;
    const input = {
      inventoryScopeDigest: SCOPE_DIGEST,
      authorAddress: AUTHOR,
      expectedCurrentHeadDigest,
    } as const;

    expect(inventory.deleteSwmAuthorInventoryV1(input)).toBeUndefined();
    expect(inventory.deleteSwmAuthorInventoryV1(input)).toBeUndefined();
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('rejects an SWM author inventory deletion with the wrong expected head', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const genesis = snapshot([ROW_A]);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    });

    expect(() => inventory.deleteSwmAuthorInventoryV1({
      inventoryScopeDigest: SCOPE_DIGEST,
      authorAddress: AUTHOR,
      expectedCurrentHeadDigest: `0x${'99'.repeat(32)}`,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-cas-conflict' }));
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(genesis);
  });

  it('atomically initializes, advances, removes, rejects stale writers, and survives restart', async () => {
    const directory = temporaryDirectory();
    let inventory = await openInventoryV1(directory);
    foundations.push(inventory);

    const genesis = snapshot([ROW_A]);
    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    })).toEqual({ status: 'applied', snapshot: genesis });
    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    }).status).toBe('existing');

    const successor = snapshot([ROW_A, ROW_B], genesis);
    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: successor,
      mutation: { kind: 'upsert', row: ROW_B },
      expectedCurrentHeadDigest: genesis.head.objectDigest as `0x${string}`,
    }).status).toBe('applied');
    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: successor,
      mutation: { kind: 'upsert', row: ROW_B },
      expectedCurrentHeadDigest: genesis.head.objectDigest as `0x${string}`,
    }).status).toBe('existing');
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: snapshot([ROW_A], genesis),
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: genesis.head.objectDigest as `0x${string}`,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-cas-conflict' }));

    const afterRemoval = snapshot([ROW_A], successor);
    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: afterRemoval,
      mutation: { kind: 'remove', kaUal: ROW_B.kaUal },
      expectedCurrentHeadDigest: successor.head.objectDigest as `0x${string}`,
    }).status).toBe('applied');
    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: afterRemoval,
      mutation: { kind: 'remove', kaUal: ROW_B.kaUal },
      expectedCurrentHeadDigest: successor.head.objectDigest as `0x${string}`,
    }).status).toBe('existing');

    inventory.close();
    foundations.splice(foundations.indexOf(inventory), 1);
    inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(
      afterRemoval,
    );
  });

  it('persists and restarts numeric KA order rather than lexical UAL order', async () => {
    const directory = temporaryDirectory();
    let inventory = await openInventoryV1(directory);
    foundations.push(inventory);

    const genesis = snapshot([ROW_2]);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_2 },
      expectedCurrentHeadDigest: null,
    });
    const successor = snapshot([ROW_2, ROW_10], genesis);
    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: successor,
      mutation: { kind: 'upsert', row: ROW_10 },
      expectedCurrentHeadDigest: genesis.head.objectDigest as `0x${string}`,
    })).toEqual({ status: 'applied', snapshot: successor });

    inventory.close();
    foundations.splice(foundations.indexOf(inventory), 1);
    inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(
      successor,
    );
  });

  it('persists a canonical non-null expiry and rejects an invalid expiry before writing', async () => {
    const directory = temporaryDirectory();
    let inventory = await openInventoryV1(directory);
    foundations.push(inventory);

    const genesis = snapshot([ROW_EXPIRING]);
    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_EXPIRING },
      expectedCurrentHeadDigest: null,
    })).toEqual({ status: 'applied', snapshot: genesis });

    inventory.close();
    foundations.splice(foundations.indexOf(inventory), 1);
    inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(genesis);

    const invalid = Object.freeze({
      ...row('12', 'draft-invalid-expiry', 'share-invalid-expiry', '15', '26'),
      expiresAt: '1700000000000',
    }) as SwmAuthorInventoryRowV1;
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: invalid },
      expectedCurrentHeadDigest: null,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(genesis);
  });

  it('commits, reads, and fences SWM state through the public persistence facade', async () => {
    const persistence = await openRfc64PersistenceV1(temporaryDirectory(), {
      yieldAfterPurgeBatch: async () => {},
    });
    const genesis = snapshot([ROW_A]);
    try {
      expect(persistence.swmAuthorInventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: genesis,
        mutation: { kind: 'upsert', row: ROW_A },
        expectedCurrentHeadDigest: null,
      })).toEqual({ status: 'applied', snapshot: genesis });
      expect(persistence.swmAuthorInventory.readSwmAuthorInventorySnapshotV1(
        SCOPE_DIGEST,
        AUTHOR,
      )).toEqual(genesis);
    } finally {
      await persistence.close();
    }
    expect(() => persistence.swmAuthorInventory.readSwmAuthorInventorySnapshotV1(
      SCOPE_DIGEST,
      AUTHOR,
    )).toThrow('RFC-64 persistence owner is closed');
  });

  for (const commitLanded of [false, true]) {
    it(`resolves an SWM CAS when the failed COMMIT ${commitLanded ? 'landed' : 'rolled back'}`, () => {
      const path = join(temporaryDirectory(), `swm-commit-${commitLanded}.sqlite3`);
      let database = new DatabaseSync(path);
      database.exec(`PRAGMA foreign_keys = ON; ${INVENTORY_V1_DDL}`);
      let failNextCommit = true;
      let commitAttempts = 0;
      const makeFacade = (): DatabaseSync => commitFaultFacade(database, (sql, exec) => {
        if (sql.trim().toUpperCase() === 'COMMIT') {
          commitAttempts += 1;
          if (failNextCommit) {
            failNextCommit = false;
            if (commitLanded) exec(sql);
            throw new Error(`injected ${commitLanded ? 'post' : 'pre'}-COMMIT failure`);
          }
        }
        exec(sql);
      });
      let facade = makeFacade();
      const reopen = vi.fn((abandoned: DatabaseSync): DatabaseSync => {
        expect(abandoned).toBe(facade);
        database.close();
        database = new DatabaseSync(path);
        database.exec('PRAGMA foreign_keys = ON');
        facade = makeFacade();
        return facade;
      });
      const inventory = new CandidateInventoryV1(facade, reopen);
      try {
        const genesis = snapshot([ROW_A]);
        expect(inventory.compareAndSwapSwmAuthorInventoryV1({
          snapshot: genesis,
          mutation: { kind: 'upsert', row: ROW_A },
          expectedCurrentHeadDigest: null,
        })).toEqual({ status: 'applied', snapshot: genesis });
        expect(reopen).toHaveBeenCalledOnce();
        expect(commitAttempts).toBe(commitLanded ? 1 : 2);
        expect(inventory.compareAndSwapSwmAuthorInventoryV1({
          snapshot: genesis,
          mutation: { kind: 'upsert', row: ROW_A },
          expectedCurrentHeadDigest: null,
        })).toEqual({ status: 'existing', snapshot: genesis });
        expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(
          genesis,
        );
        expect(database.prepare(
          'SELECT count(*) AS count FROM rfc64_swm_author_inventory_heads_v1',
        ).get()?.count).toBe(1);
        expect(database.prepare(
          'SELECT count(*) AS count FROM rfc64_swm_author_inventory_rows_v1',
        ).get()?.count).toBe(1);
      } finally {
        inventory.close();
        try { database.close(); } catch { /* inventory owns the current handle */ }
      }
    });
  }

  it('fails closed when an indeterminate SWM CAS resolves to a competing valid head', () => {
    const path = join(temporaryDirectory(), 'swm-commit-conflict.sqlite3');
    let database = new DatabaseSync(path);
    database.exec(`PRAGMA foreign_keys = ON; ${INVENTORY_V1_DDL}`);
    let facade = database;
    let injectConflict = false;
    let genesisForConflict: SwmAuthorInventorySnapshotV1 | null = null;
    const reopen = vi.fn((abandoned: DatabaseSync): DatabaseSync => {
      expect(abandoned).toBe(facade);
      database.close();
      if (injectConflict) {
        injectConflict = false;
        const competitorDatabase = new DatabaseSync(path);
        competitorDatabase.exec('PRAGMA foreign_keys = ON');
        const competitor = new CandidateInventoryV1(
          competitorDatabase,
          () => { throw new Error('competitor must not reopen'); },
        );
        try {
          if (genesisForConflict === null) throw new Error('missing conflict predecessor');
          competitor.compareAndSwapSwmAuthorInventoryV1({
            snapshot: snapshot([ROW_A, ROW_10], genesisForConflict),
            mutation: { kind: 'upsert', row: ROW_10 },
            expectedCurrentHeadDigest:
              genesisForConflict.head.objectDigest as `0x${string}`,
          });
        } finally {
          competitor.close();
        }
      }
      database = new DatabaseSync(path);
      database.exec('PRAGMA foreign_keys = ON');
      facade = commitFaultFacade(database, (sql, exec) => exec(sql));
      return facade;
    });
    facade = commitFaultFacade(database, (sql, exec) => {
      if (injectConflict && sql.trim().toUpperCase() === 'COMMIT') {
        throw new Error('injected pre-COMMIT conflict window');
      }
      exec(sql);
    });
    const inventory = new CandidateInventoryV1(facade, reopen);
    try {
      const genesis = snapshot([ROW_A]);
      genesisForConflict = genesis;
      inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: genesis,
        mutation: { kind: 'upsert', row: ROW_A },
        expectedCurrentHeadDigest: null,
      });
      const requested = snapshot([ROW_A, ROW_B], genesis);
      injectConflict = true;
      expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: requested,
        mutation: { kind: 'upsert', row: ROW_B },
        expectedCurrentHeadDigest: genesis.head.objectDigest as `0x${string}`,
      })).toThrowError(expect.objectContaining({ code: 'swm-inventory-cas-conflict' }));
      expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)?.rows)
        .toEqual([ROW_A, ROW_10]);
    } finally {
      inventory.close();
      try { database.close(); } catch { /* inventory owns the current handle */ }
    }
  });

  it('rejects a signed head whose exact rows are not the requested one-row mutation', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const wrong = snapshot([ROW_A, ROW_B]);
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: wrong,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it.each([
    ['assertionCoordinate', 'changed-sibling'], ['assertionVersion', '2'],
    ['kaUal', ROW_10.kaUal], ['shareOperationId', 'changed-sibling-share'],
    ['projectionDigest', `0x${'55'.repeat(32)}`], ['publicTripleCount', '18'],
    ['privateTripleCount', '1'], ['sealDigest', `0x${'66'.repeat(32)}`],
    ['sharedAt', '1700000000100'], ['expiresAt', '1700000001200'],
  ] as const)('rejects unrelated %s drift in signed upsert, remove and merge transitions', (field, value) => {
    for (const kind of ['upsert', 'remove', 'merge'] as const) {
      const database = new DatabaseSync(':memory:');
      database.exec(`PRAGMA foreign_keys = ON; ${INVENTORY_V1_DDL}`);
      const inventory = new CandidateInventoryV1(database);
      try {
        const genesis = snapshot([ROW_A, ROW_B]);
        inventory.compareAndSwapMergeSwmAuthorInventoryV1({
          snapshot: genesis, mergeRows: genesis.rows, expectedCurrentHeadDigest: null,
        });
        const changedSibling = { ...ROW_A, [field]: value } as SwmAuthorInventoryRowV1;
        const changedTarget = { ...ROW_B, assertionVersion: '2' } as SwmAuthorInventoryRowV1;
        const rows = [changedSibling, ...(kind === 'remove' ? [] : [changedTarget])]
          .sort(compareSwmAuthorInventoryRowsV1);
        const next = snapshot(rows, genesis);
        const input = { snapshot: next, expectedCurrentHeadDigest: genesis.head.objectDigest };
        expect(() => kind === 'merge'
          ? inventory.compareAndSwapMergeSwmAuthorInventoryV1({ ...input, mergeRows: [changedTarget] })
          : inventory.compareAndSwapSwmAuthorInventoryV1({ ...input, mutation: kind === 'upsert'
            ? { kind, row: changedTarget } : { kind, kaUal: ROW_B.kaUal } }))
          .toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
        expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR))
          .toEqual(genesis);
      } finally { inventory.close(); }
    }
  });

  it('rejects a canonical EIP-191 forgery before writing either head or rows', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const valid = snapshot([ROW_A]);
    const forged = Object.freeze({
      ...valid,
      head: Object.freeze({
        ...valid.head,
        signature: OTHER_WALLET.signMessageSync(
          ethers.getBytes(valid.head.objectDigest),
        ).toLowerCase(),
      }),
    }) as SwmAuthorInventorySnapshotV1;
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: forged,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('rejects a forged EIP-1271 signature variant before writing', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const valid = snapshot([ROW_A]);
    const unsigned = Object.freeze({
      issuer: AUTHOR,
      objectType: SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1,
      payload: valid.head.payload,
      signatureEvidence: Object.freeze({
        kind: 'eip1271-current-finalized',
        chainId: '20430',
        contractAddress: AUTHOR,
      }),
      signatureSuite: 'eip1271-current-finalized-v1',
    }) as UnsignedSwmAuthorInventoryHeadEnvelopeV1;
    const head = Object.freeze({
      ...unsigned,
      objectDigest: computeSwmAuthorInventoryHeadObjectDigestV1(unsigned),
      signature: '0x1234',
    }) as SignedSwmAuthorInventoryHeadEnvelopeV1;
    const issuerSignature = await verifyControlEnvelopeIssuerSignatureV1(head, {
      callEvmAtCurrentFinalized: async () => Object.freeze({
        chainId: '20430',
        blockNumber: '123',
        blockHash: `0x${'55'.repeat(32)}`,
        returnData: EIP1271_CANONICAL_ABI_RETURN_V1,
      }),
    });
    const forgedHead = Object.freeze({ ...head, signature: '0x5678' });
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: Object.freeze({ head: forgedHead, rows: Object.freeze([ROW_A]) }),
      mutation: { kind: 'upsert', row: ROW_A },
      issuerSignature,
      expectedCurrentHeadDigest: null,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('persists a verified EIP-1271 head and reads it back after restart', async () => {
    const directory = temporaryDirectory();
    let inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    const valid = snapshot([ROW_A]);
    const unsigned = Object.freeze({
      issuer: AUTHOR,
      objectType: SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1,
      payload: valid.head.payload,
      signatureEvidence: Object.freeze({
        kind: 'eip1271-current-finalized',
        chainId: '20430',
        contractAddress: AUTHOR,
      }),
      signatureSuite: 'eip1271-current-finalized-v1',
    }) as UnsignedSwmAuthorInventoryHeadEnvelopeV1;
    const head = Object.freeze({
      ...unsigned,
      objectDigest: computeSwmAuthorInventoryHeadObjectDigestV1(unsigned),
      signature: '0x1234',
    }) as SignedSwmAuthorInventoryHeadEnvelopeV1;
    const issuerSignature = await verifyControlEnvelopeIssuerSignatureV1(head, {
      callEvmAtCurrentFinalized: async () => Object.freeze({
        chainId: '20430',
        blockNumber: '123',
        blockHash: `0x${'55'.repeat(32)}`,
        returnData: EIP1271_CANONICAL_ABI_RETURN_V1,
      }),
    });
    const eip1271Snapshot = Object.freeze({
      head,
      rows: Object.freeze([ROW_A]),
    }) as SwmAuthorInventorySnapshotV1;

    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: eip1271Snapshot,
      mutation: { kind: 'upsert', row: ROW_A },
      issuerSignature,
      expectedCurrentHeadDigest: null,
    })).toEqual({ status: 'applied', snapshot: eip1271Snapshot });

    inventory.close();
    foundations.splice(foundations.indexOf(inventory), 1);
    inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(
      eip1271Snapshot,
    );
  });

  it('rejects a row from another DKG network before writing either head or rows', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const foreignRow = Object.freeze({
      ...ROW_A,
      kaUal: `did:dkg:base:84532/${AUTHOR}/7`,
    }) as SwmAuthorInventoryRowV1;
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: snapshot([foreignRow]),
      mutation: { kind: 'upsert', row: foreignRow },
      expectedCurrentHeadDigest: null,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('rejects non-genesis initialization and malformed successor transitions', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const nonGenesis = snapshot([ROW_A], undefined, {
      version: '1',
      previousHeadDigest: `0x${'99'.repeat(32)}`,
    });
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: nonGenesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));

    const genesis = snapshot([ROW_A]);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    });
    for (const malformed of [
      snapshot([ROW_A, ROW_B], genesis, { version: '2' }),
      snapshot([ROW_A, ROW_B], genesis, { previousHeadDigest: `0x${'88'.repeat(32)}` }),
    ]) {
      expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: malformed,
        mutation: { kind: 'upsert', row: ROW_B },
        expectedCurrentHeadDigest: genesis.head.objectDigest as `0x${string}`,
      })).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
    }
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(genesis);
  });

  it('does not accept an invalid mutation merely because the signed head already exists', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const genesis = snapshot([ROW_A]);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    });
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'remove', kaUal: ROW_B.kaUal },
      expectedCurrentHeadDigest: null,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
  });

  it('requires exact durable mutation evidence for a non-genesis replay', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const genesis = snapshot([ROW_A]);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    });
    const successor = snapshot([ROW_A, ROW_B], genesis);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: successor,
      mutation: { kind: 'upsert', row: ROW_B },
      expectedCurrentHeadDigest: genesis.head.objectDigest as `0x${string}`,
    });
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: successor,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: genesis.head.objectDigest as `0x${string}`,
    })).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
  });

  it('replaces an existing row by KA UAL and durably reads the replacement after restart', async () => {
    const directory = temporaryDirectory();
    let inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    const genesis = snapshot([ROW_A]);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    });
    const replacement = Object.freeze({
      ...ROW_A,
      assertionVersion: '2',
      shareOperationId: 'share-a-replaced',
      projectionDigest: `0x${'55'.repeat(32)}`,
    }) as SwmAuthorInventoryRowV1;
    const successor = snapshot([replacement], genesis);
    expect(inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: successor,
      mutation: { kind: 'upsert', row: replacement },
      expectedCurrentHeadDigest: genesis.head.objectDigest as `0x${string}`,
    })).toEqual({ status: 'applied', snapshot: successor });

    inventory.close();
    foundations.splice(foundations.indexOf(inventory), 1);
    inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(successor);
  });

  it.each([
    {
      label: 'v1',
      version: INVENTORY_V1_LEGACY_USER_VERSION,
      dropAppliedHead: true,
    },
    {
      label: 'v2',
      version: INVENTORY_V1_V2_USER_VERSION,
      dropAppliedHead: false,
    },
  ])('migrates an exact $label inventory through v3 before committing SWM shadow state', async ({
    version,
    dropAppliedHead,
  }) => {
    const directory = temporaryDirectory();
    const initialized = await openInventoryV1(directory);
    initialized.close();
    const path = join(directory, INVENTORY_V1_RELATIVE_PATH);
    const v2 = new DatabaseSync(path);
    const session = new Uint8Array(32).fill(1);
    const targetHead = new Uint8Array(32).fill(2);
    v2.prepare(`
      INSERT INTO rfc64_candidate_bucket_loads_v1 (
        session_id, catalog_scope_digest, author_address,
        target_catalog_head_digest, subgraph_name, catalog_era_u64be,
        bucket_count_u64be, bucket_id_u64be, bucket_object_digest,
        row_count_u64be, payload_byte_length_u64be
      ) VALUES (
        :session, :scope, :author, :head, NULL, zeroblob(8),
        x'0000000000000001', zeroblob(8), zeroblob(32), zeroblob(8), zeroblob(8)
      )
    `).run({
      session,
      scope: hexBytes(SCOPE_DIGEST),
      author: hexBytes(AUTHOR),
      head: targetHead,
    });
    if (!dropAppliedHead) {
      v2.prepare(`
        INSERT INTO rfc64_applied_catalog_heads_v1 (
          catalog_scope_digest, author_address, current_catalog_head_digest,
          applied_inventory_digest, catalog_version_u64be, inventory_row_count_u64be
        ) VALUES (:scope, :author, :head, :rows, zeroblob(8), x'0000000000000001')
      `).run({
        scope: hexBytes(SCOPE_DIGEST),
        author: hexBytes(AUTHOR),
        head: hexBytes(MIGRATION_HEAD),
        rows: hexBytes(MIGRATION_ROWS),
      });
    }
    v2.exec(`
      PRAGMA journal_mode = DELETE;
      DROP TABLE rfc64_swm_paged_heads;
      DROP TABLE rfc64_swm_paged_migrations;
      DROP TABLE rfc64_swm_paged_nodes;
      DROP TABLE rfc64_unregistered_authority_seeds_v1;
      DROP TABLE rfc64_private_placement_failures_v1;
      DROP TABLE rfc64_finalized_private_placement_repairs_v1;
      DROP TABLE rfc64_staged_catalog_heads_v1;
      DROP TABLE rfc64_swm_author_inventory_rows_v1;
      DROP TABLE rfc64_swm_author_inventory_heads_v1;
      ${dropAppliedHead ? 'DROP TABLE rfc64_applied_catalog_heads_v1;' : ''}
      PRAGMA user_version = ${version};
    `);
    v2.close();
    chmodSync(dirname(path), INVENTORY_V1_DIRECTORY_MODE);
    chmodSync(path, INVENTORY_V1_FILE_MODE);

    const migrated = await openInventoryV1(directory, {
      quarantineCapability: INVENTORY_V1_POSIX_QUARANTINE_CAPABILITY,
    });
    foundations.push(migrated);
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      expect(database.prepare('PRAGMA user_version').get()?.user_version)
        .toBe(INVENTORY_V1_USER_VERSION);
      expect(database.prepare(
        "SELECT count(*) AS count FROM sqlite_schema WHERE name LIKE 'rfc64_swm_author_inventory_%_v1'",
      ).get()?.count).toBe(2);
      expect(database.prepare(`
        SELECT hex(session_id) AS session, hex(catalog_scope_digest) AS scope,
               hex(author_address) AS author, hex(target_catalog_head_digest) AS head
        FROM rfc64_candidate_bucket_loads_v1
      `).get()).toEqual({
        session: '01'.repeat(32).toUpperCase(),
        scope: SCOPE_DIGEST.slice(2).toUpperCase(),
        author: AUTHOR.slice(2).toUpperCase(),
        head: '02'.repeat(32).toUpperCase(),
      });
    } finally {
      database.close();
    }
    if (!dropAppliedHead) {
      expect(migrated.readAppliedCatalogHeadV1(SCOPE_DIGEST, AUTHOR)).toEqual({
        catalogScopeDigest: SCOPE_DIGEST,
        authorAddress: AUTHOR,
        currentCatalogHeadDigest: MIGRATION_HEAD,
        appliedInventoryDigest: MIGRATION_ROWS,
        catalogVersion: '0',
        inventoryRowCount: '1',
      });
    }
    const genesis = snapshot([ROW_A]);
    expect(migrated.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    }).status).toBe('applied');
  });

  it('stores the exact canonical signed head bytes rather than a mutable caller object', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    const genesis = snapshot([ROW_A]);
    const expectedBytes = canonicalizeSignedSwmAuthorInventoryHeadEnvelopeBytesV1(genesis.head);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis,
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    });
    const read = inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    expect(canonicalizeSignedSwmAuthorInventoryHeadEnvelopeBytesV1(read.head))
      .toEqual(expectedBytes);
    expect(Object.isFrozen(read.rows)).toBe(true);
  });

  it('rejects accessor-backed CAS fields without invoking them', async () => {
    const inventory = await openInventoryV1(temporaryDirectory());
    foundations.push(inventory);
    let reads = 0;
    const hostile = {
      get snapshot() {
        reads += 1;
        return snapshot([ROW_A]);
      },
      mutation: { kind: 'upsert', row: ROW_A },
      expectedCurrentHeadDigest: null,
    };
    expect(() => inventory.compareAndSwapSwmAuthorInventoryV1(
      hostile as unknown as Parameters<
        typeof inventory.compareAndSwapSwmAuthorInventoryV1
      >[0],
    )).toThrowError(expect.objectContaining({ code: 'swm-inventory-input' }));
    expect(reads).toBe(0);
    expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toBeNull();
  });

  it('revalidates every changed column from another connection against the signed head', async () => {
    const directory = temporaryDirectory();
    const inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    const genesis = snapshot([ROW_A]);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis, mutation: { kind: 'upsert', row: ROW_A }, expectedCurrentHeadDigest: null,
    });
    const read = () => inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
    const verified = read();
    expect(read().rows).toBe(verified.rows);
    const writer = new DatabaseSync(join(directory, INVENTORY_V1_RELATIVE_PATH));
    const changes = {
      ka_ual: ROW_B.kaUal,
      assertion_coordinate: ROW_B.assertionCoordinate,
      assertion_version_u64be: Buffer.from('0000000000000002', 'hex'),
      share_operation_id: ROW_B.shareOperationId,
      projection_digest: Buffer.alloc(32, 0x55),
      public_triple_count_u64be: Buffer.from('0000000000000002', 'hex'),
      private_triple_count_u64be: Buffer.from('0000000000000002', 'hex'),
      seal_digest: Buffer.alloc(32, 0x55),
      shared_at_u64be: Buffer.from('0000018bcfe56801', 'hex'),
      expires_at_u64be: Buffer.from('0000018bcfe56801', 'hex'),
    };
    try {
      for (const [column, replacement] of Object.entries(changes)) {
        const original = writer.prepare(`SELECT ${column} AS value FROM rfc64_swm_author_inventory_rows_v1`).get()!.value;
        const update = writer.prepare(`UPDATE rfc64_swm_author_inventory_rows_v1 SET ${column} = ?`);
        update.run(replacement);
        expect(read, column).toThrowError(expect.objectContaining({ code: 'swm-inventory-database-corrupt' }));
        update.run(original!);
        expect(read().rows).toEqual(genesis.rows);
      }
    } finally {
      writer.close();
    }
  });

  it.each(['UTF-8', 'UTF-16le', 'UTF-16be'])('checks full SQLite TEXT in %s on cold and warm reads', encoding => {
    const database = new DatabaseSync(':memory:');
    database.exec(`PRAGMA encoding='${encoding}'; PRAGMA foreign_keys=ON; ${INVENTORY_V1_DDL}`);
    const candidate = new CandidateInventoryV1(database, () => { throw new Error('unexpected reopen'); });
    try {
      const unicode = { ...ROW_A, shareOperationId: 'é-�-🙂' } as SwmAuthorInventoryRowV1;
      const genesis = snapshot([unicode]);
      candidate.compareAndSwapSwmAuthorInventoryV1({
        snapshot: genesis, mutation: { kind: 'upsert', row: unicode }, expectedCurrentHeadDigest: null,
      });
      const read = () => candidate.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
      const first = read();
      expect(read().rows).toBe(first.rows);
      database.exec(`UPDATE rfc64_swm_author_inventory_rows_v1 SET share_operation_id = share_operation_id || char(0) || 'hidden'`);
      const expectCorrupt = () => {
        const cold = new CandidateInventoryV1(database, () => { throw new Error('unexpected reopen'); });
        try {
          for (const probe of [read, () => cold.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)]) {
            expect(probe).toThrowError(expect.objectContaining({ code: 'swm-inventory-database-corrupt' }));
          }
        } finally {
          cold.close();
        }
      };
      expectCorrupt();
      if (encoding === 'UTF-8') {
        // Node exposes the same JS string when an invalid byte replaces the valid U+FFFD.
        const invalid = Buffer.concat([Buffer.from('é-'), Buffer.from([0xff]), Buffer.from('-🙂')]);
        database.prepare('UPDATE rfc64_swm_author_inventory_rows_v1 SET share_operation_id = CAST(? AS TEXT)').run(invalid);
        expect(database.prepare('SELECT share_operation_id AS id FROM rfc64_swm_author_inventory_rows_v1').get()!.id)
          .toBe(unicode.shareOperationId);
        expectCorrupt();
      }
    } finally {
      candidate.close();
      database.close();
    }
  });

  it('rolls back a successor when a database trigger changed another verified row', async () => {
    const directory = temporaryDirectory();
    const inventory = await openInventoryV1(directory);
    foundations.push(inventory);
    const genesis = snapshot([ROW_A]);
    inventory.compareAndSwapSwmAuthorInventoryV1({
      snapshot: genesis, mutation: { kind: 'upsert', row: ROW_A }, expectedCurrentHeadDigest: null,
    });
    const writer = new DatabaseSync(join(directory, INVENTORY_V1_RELATIVE_PATH));
    try {
      writer.exec(`CREATE TRIGGER corrupt_prior_row AFTER INSERT ON rfc64_swm_author_inventory_rows_v1
        BEGIN UPDATE rfc64_swm_author_inventory_rows_v1 SET projection_digest = zeroblob(32)
          WHERE ka_ual <> NEW.ka_ual; END;`);
      const successor = snapshot([ROW_A, ROW_B], genesis);
      expect(() => inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: successor, mutation: { kind: 'upsert', row: ROW_B },
        expectedCurrentHeadDigest: genesis.head.objectDigest,
      })).toThrowError(expect.objectContaining({ code: 'swm-inventory-database-corrupt' }));
      expect(inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)).toEqual(genesis);
    } finally {
      writer.close();
    }
  });

  it('preserves the latency failure and performs a verified reopen when row reads overrun', () => {
    const path = join(temporaryDirectory(), 'latency-fault.sqlite3');
    let database = new DatabaseSync(path);
    database.exec(`PRAGMA foreign_keys = ON; ${INVENTORY_V1_DDL}`);
    let now = 0;
    let injectRowLatency = false;
    let facade = latencyFaultFacade(database, () => {
      if (injectRowLatency) now += 10_001;
    });
    const reopen = vi.fn((abandoned: DatabaseSync): DatabaseSync => {
      expect(abandoned).toBe(facade);
      database.close();
      database = new DatabaseSync(path);
      database.exec('PRAGMA foreign_keys = ON');
      facade = latencyFaultFacade(database, () => {
        if (injectRowLatency) now += 10_001;
      });
      return facade;
    });
    const inventory = new CandidateInventoryV1(facade, reopen, () => now);
    try {
      const genesis = snapshot([ROW_A]);
      inventory.compareAndSwapSwmAuthorInventoryV1({
        snapshot: genesis,
        mutation: { kind: 'upsert', row: ROW_A },
        expectedCurrentHeadDigest: null,
      });
      const warm = inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
      injectRowLatency = true;
      const abandoned = facade;
      expect(() => inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR))
        .toThrowError(expect.objectContaining({ code: 'latency-budget-exceeded' }));
      expect(reopen).toHaveBeenCalledOnce();
      expect(reopen.mock.calls[0]?.[0] === abandoned).toBe(true);
      expect(reopen.mock.results[0]?.value === abandoned).toBe(false);
      injectRowLatency = false;
      const refreshed = inventory.readSwmAuthorInventorySnapshotV1(SCOPE_DIGEST, AUTHOR)!;
      expect(refreshed).toEqual(warm);
      expect(refreshed.rows[0]).not.toBe(warm.rows[0]);
    } finally {
      inventory.close();
      try { database.close(); } catch { /* inventory owns the current handle */ }
    }
  });
});

function row(
  kaNumber: string,
  assertionCoordinate: string,
  shareOperationId: string,
  projectionByte: string,
  sealByte: string,
): SwmAuthorInventoryRowV1 {
  return Object.freeze({
    assertionCoordinate,
    assertionVersion: '1',
    kaUal: `did:dkg:otp:20430/${AUTHOR}/${kaNumber}`,
    shareOperationId,
    projectionDigest: `0x${projectionByte.repeat(32)}`,
    publicTripleCount: '17',
    privateTripleCount: '0',
    sealDigest: `0x${sealByte.repeat(32)}`,
    sharedAt: '1700000000000',
    expiresAt: null,
  }) as SwmAuthorInventoryRowV1;
}

function snapshot(
  rows: readonly SwmAuthorInventoryRowV1[],
  previous?: SwmAuthorInventorySnapshotV1,
  overrides: Partial<SwmAuthorInventoryHeadV1> = {},
): SwmAuthorInventorySnapshotV1 {
  const version = previous === undefined ? '0' : (BigInt(previous.head.payload.version) + 1n).toString();
  const payload = Object.freeze({
    ...SCOPE,
    version,
    previousHeadDigest: previous?.head.objectDigest ?? null,
    totalRows: rows.length.toString(),
    rowsDigest: computeSwmAuthorInventoryRowsDigestV1(rows),
    issuedAt: '1700000000200',
    ...overrides,
  }) as SwmAuthorInventoryHeadV1;
  const unsigned = Object.freeze({
    issuer: AUTHOR,
    objectType: SWM_AUTHOR_INVENTORY_HEAD_OBJECT_TYPE_V1,
    payload,
    signatureEvidence: Object.freeze({ kind: 'none' }),
    signatureSuite: 'eip191-personal-sign-digest-v1',
  }) as UnsignedSwmAuthorInventoryHeadEnvelopeV1;
  const head = Object.freeze({
    ...unsigned,
    objectDigest: computeSwmAuthorInventoryHeadObjectDigestV1(unsigned),
    signature: '',
  });
  const signed = Object.freeze({
    ...head,
    signature: AUTHOR_WALLET.signMessageSync(
      ethers.getBytes(head.objectDigest),
    ).toLowerCase(),
  }) as SignedSwmAuthorInventoryHeadEnvelopeV1;
  verifyEip191ControlEnvelopeIssuerSignatureV1(signed);
  return Object.freeze({ head: signed, rows: Object.freeze([...rows]) });
}

function temporaryDirectory(): string {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), 'dkg-rfc64-swm-inventory-')));
  directories.push(directory);
  return directory;
}

function hexBytes(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value.slice(2), 'hex'));
}

function latencyFaultFacade(
  database: DatabaseSync,
  afterRowsRead: () => void,
): DatabaseSync {
  return new Proxy(database, {
    get(target, property) {
      if (property === 'prepare') {
        const prepare = target.prepare.bind(target);
        return (sql: string): StatementSync => {
          const statement = prepare(sql);
          if (sql !== INVENTORY_V1_STATEMENT_SQL.getSwmAuthorRows) return statement;
          return {
            all: (parameters: Record<string, unknown>) => {
              const rows = statement.all(parameters as never);
              afterRowsRead();
              return rows;
            },
          } as unknown as StatementSync;
        };
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}

function commitFaultFacade(
  database: DatabaseSync,
  execOverride: (sql: string, exec: (sql: string) => void) => void,
): DatabaseSync {
  return new Proxy(database, {
    get(target, property) {
      if (property === 'exec') {
        const exec = target.exec.bind(target);
        return (sql: string): void => execOverride(sql, exec);
      }
      const value = Reflect.get(target, property, target) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
}
