import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  computeSwmAuthorInventoryScopeDigestV1,
  deriveSwmAuthorInventoryScopeFromHeadV1,
  type Digest32V1,
  type EvmAddressV1,
  type LocalSwmInventorySnapshot,
  type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';
import type { IndeterminateCommitStrategyV1 } from './candidate.js';
import { PagedInventoryAuthority } from './paged-inventory-authority.js';
import { digest32ToSqlBlobV1 } from './scalars.js';
import { INVENTORY_V1_STATEMENT_SQL } from './statements.js';
import {
  prepareVerifiedMergeSwmAuthorInventoryCommitInputV1,
  prepareVerifiedSwmAuthorInventoryCommitInputV1,
} from './swm-author-inventory-auth-v1.js';
import {
  encodeSwmAuthorInventoryKeyV1,
  prepareMergeSwmAuthorInventoryCommitV1,
  prepareSwmAuthorInventoryCommitV1,
} from './swm-author-inventory-commit-plan.js';
import type {
  CompareAndSwapMergeSwmAuthorInventoryInputV1,
  CompareAndSwapSwmAuthorInventoryInputV1,
  DeleteSwmAuthorInventoryInputV1,
  Rfc64SwmAuthorInventoryOperationsV1,
  SwmAuthorInventoryCasResultV1,
  SwmAuthorInventoryErrorFactoryV1,
} from './swm-author-inventory-contracts.js';
import { SwmAuthorInventoryPersistenceV1 } from './swm-author-inventory-persistence.js';
import { summarizeSwmAuthorInventoriesV1, type SwmAuthorInventorySummaryV1 } from './swm-inventory-summary-v1.js';

function scopeDigestOf(snapshot: LocalSwmInventorySnapshot): Digest32V1 {
  return computeSwmAuthorInventoryScopeDigestV1(deriveSwmAuthorInventoryScopeFromHeadV1(snapshot.head.payload));
}

/** What the candidate lends its SWM author inventory. Transactions and reopen stay the candidate's. */
export interface CandidateSwmAuthorInventoryHostV1 {
  assertOpen(): void;
  db(): DatabaseSync;
  prepare(sql: string): StatementSync;
  statement<T>(operation: () => T): T;
  read<T>(operation: () => T): T;
  write<T>(label: string, operation: () => T, indeterminate?: IndeterminateCommitStrategyV1<T>): T;
  error: SwmAuthorInventoryErrorFactoryV1;
  /** The error to throw for a failed write: candidate errors as they are, anything else as a database error. */
  failure(message: string, cause: unknown): Error;
}

/**
 * The candidate's SWM author inventories: flat heads and rows, and the paged
 * private inventory of registered private graphs, behind one set of operations.
 */
export class CandidateSwmAuthorInventoryV1 {
  readonly flat: SwmAuthorInventoryPersistenceV1;
  readonly paged: PagedInventoryAuthority;

  constructor(private readonly host: CandidateSwmAuthorInventoryHostV1) {
    this.flat = new SwmAuthorInventoryPersistenceV1({
      prepare: sql => host.prepare(sql),
      statement: operation => host.statement(operation),
      error: host.error,
    });
    const key = (scope: Digest32V1, author: EvmAddressV1) => encodeSwmAuthorInventoryKeyV1(scope, author, host.error);
    // The paged writes run only inside these bodies, which run inside the host's write transaction.
    let writing = 0;
    const inWrite = <T>(operation: () => T) => (): T => {
      writing += 1;
      try { return operation(); } finally { writing -= 1; }
    };
    this.paged = new PagedInventoryAuthority({
      db: () => { host.assertOpen(); return host.db(); },
      // Paged SQL refuses on a closed store, like the connection accessor above.
      prepare: sql => { host.assertOpen(); return host.prepare(sql); },
      statement: operation => host.statement(operation),
      read: operation => host.read(operation),
      inWriteTransaction: () => writing > 0,
      write: (label, operation, unknown) => {
        const body = inWrite(operation);
        return host.write(label, body, unknown && { resolve: unknown.resolve, retry: body, resolvedCommittedResult: unknown.committed });
      },
      error: host.error,
      legacy: (scope, author) => host.read(() => this.flat.read(key(scope, author))),
      legacyDigest: (scope, author) => this.flat.readHeadDigest(key(scope, author)),
      dropLegacy: (scope, author, expected) => {
        const { scope: scopeBlob, author: authorBlob } = key(scope, author);
        const statement = host.prepare(INVENTORY_V1_STATEMENT_SQL.deleteSwmAuthorHeadCas);
        const result = host.statement(() => statement.run({ scope: scopeBlob, author: authorBlob, expectedHead: digest32ToSqlBlobV1(expected) }));
        if (Number(result.changes) !== 1 || this.flat.readHeadDigest(key(scope, author)) !== null) {
          throw host.error('swm-inventory-cas-conflict', 'the flat inventory changed before its pages became authoritative');
        }
      },
    });
  }

  listSwmAuthorInventoryScopesV1(): ReturnType<Rfc64SwmAuthorInventoryOperationsV1['listSwmAuthorInventoryScopesV1']> {
    this.host.assertOpen();
    return this.host.read(() => {
      const scopes = new Map(this.flat.listScopes().map(scope => [computeSwmAuthorInventoryScopeDigestV1(scope), scope]));
      for (const scope of this.paged.scopes()) scopes.set(computeSwmAuthorInventoryScopeDigestV1(scope), scope);
      return Object.freeze([...scopes.values()]);
    });
  }

  /** Sizes from the signed heads alone, in one read transaction. */
  listSwmAuthorInventorySummariesV1(): readonly SwmAuthorInventorySummaryV1[] {
    this.host.assertOpen();
    return this.host.read(() => summarizeSwmAuthorInventoriesV1({
      flat: this.flat.listHeads(), conversions: this.paged.conversions(), paged: this.paged.heads(),
    }));
  }

  readSwmAuthorInventoryHeadDigestV1(
    inventoryScopeDigest: Digest32V1,
    authorAddress: EvmAddressV1,
  ): Digest32V1 | null {
    this.host.assertOpen();
    const persistence = this.flat;
    const key = encodeSwmAuthorInventoryKeyV1(
      inventoryScopeDigest, authorAddress, this.host.error,
    );
    return this.host.read(() => this.paged.activeDigest(inventoryScopeDigest, authorAddress) ?? persistence.readHeadDigest(key));
  }

  readSwmAuthorInventoryRowV1(
    inventoryScopeDigest: Digest32V1,
    authorAddress: EvmAddressV1,
    kaUal: SwmAuthorInventoryRowV1['kaUal'],
  ): Readonly<SwmAuthorInventoryRowV1> | null {
    this.host.assertOpen();
    const persistence = this.flat;
    const key = encodeSwmAuthorInventoryKeyV1(
      inventoryScopeDigest, authorAddress, this.host.error,
    );
    return this.host.read(() => {
      const paged = this.paged.row(inventoryScopeDigest, authorAddress, kaUal);
      return paged === undefined ? persistence.readRow(key, kaUal) : paged;
    });
  }

  readSwmAuthorInventorySnapshotV1(
    inventoryScopeDigest: Digest32V1,
    authorAddress: EvmAddressV1,
  ): LocalSwmInventorySnapshot | null {
    this.host.assertOpen();
    const persistence = this.flat;
    const key = encodeSwmAuthorInventoryKeyV1(
      inventoryScopeDigest,
      authorAddress,
      this.host.error,
    );
    return this.host.read(() => {
      // A paged inventory is read by row or as catalog evidence, never whole.
      if (this.paged.isActive(inventoryScopeDigest)) {
        throw this.host.error('swm-inventory-paged-authority', 'this private inventory is paged; read it by row');
      }
      return persistence.read(key);
    });
  }

  deleteSwmAuthorInventoryV1(input: DeleteSwmAuthorInventoryInputV1): void {
    this.host.assertOpen();
    const persistence = this.flat;
    const key = encodeSwmAuthorInventoryKeyV1(
      input.inventoryScopeDigest,
      input.authorAddress,
      this.host.error,
    );
    const expectedHead = digest32ToSqlBlobV1(input.expectedCurrentHeadDigest);
    const deleteExact = (): void => {
      this.paged.assertLegacyWritable(input.inventoryScopeDigest);
      const current = persistence.read(key);
      if (current === null) return;
      if (current.head.objectDigest !== input.expectedCurrentHeadDigest) {
        throw this.host.error(
          'swm-inventory-cas-conflict',
          `SWM inventory deletion expected ${input.expectedCurrentHeadDigest}`
            + ` but found ${current.head.objectDigest}`,
        );
      }
      const statement = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.deleteSwmAuthorHeadCas);
      const result = this.host.statement(() => statement.run({
        scope: key.scope,
        author: key.author,
        expectedHead,
      }));
      if (Number(result.changes) !== 1 || persistence.read(key) !== null) {
        throw this.host.error(
          'swm-inventory-database-corrupt',
          'SWM inventory deletion did not remove exactly the expected head and rows',
        );
      }
    };
    this.host.write('delete SWM author inventory', deleteExact, {
      resolve: () => persistence.read(key) === null ? 'committed' : 'not-committed',
      retry: deleteExact,
      resolvedCommittedResult: () => undefined,
    });
  }

  compareAndSwapSwmAuthorInventoryV1(
    input: CompareAndSwapSwmAuthorInventoryInputV1,
  ): SwmAuthorInventoryCasResultV1 {
    this.host.assertOpen();
    const persistence = this.flat;
    const verified = prepareVerifiedSwmAuthorInventoryCommitInputV1(
      input,
      this.host.error,
    );
    const prepared = prepareSwmAuthorInventoryCommitV1(
      verified,
      this.host.error,
    );
    const scopeDigest = scopeDigestOf(input.snapshot);
    const apply = () => { this.paged.assertLegacyWritable(scopeDigest); return persistence.apply(prepared); };
    try {
      return this.host.write(
        'compare-and-swap SWM author inventory',
        apply,
        {
          resolve: () => persistence.resolve(prepared),
          retry: apply,
          resolvedCommittedResult: () => Object.freeze({
            status: 'applied' as const,
            snapshot: prepared.snapshot,
          }),
        },
      );
    } catch (cause) {
      throw this.host.failure('failed to compare-and-swap SWM author inventory', cause);
    }
  }

  compareAndSwapMergeSwmAuthorInventoryV1(
    input: CompareAndSwapMergeSwmAuthorInventoryInputV1,
  ): SwmAuthorInventoryCasResultV1 {
    this.host.assertOpen();
    const persistence = this.flat;
    const verified = prepareVerifiedMergeSwmAuthorInventoryCommitInputV1(
      input,
      this.host.error,
    );
    const prepared = prepareMergeSwmAuthorInventoryCommitV1(
      verified,
      this.host.error,
    );
    const scopeDigest = scopeDigestOf(input.snapshot);
    const apply = () => { this.paged.assertLegacyWritable(scopeDigest); return persistence.applyExactMerge(prepared); };
    try {
      return this.host.write(
        'compare-and-swap exact-merge SWM author inventory',
        apply,
        {
          resolve: () => persistence.resolveExactMerge(prepared),
          retry: apply,
          resolvedCommittedResult: () => Object.freeze({
            status: 'applied' as const,
            snapshot: prepared.snapshot,
          }),
        },
      );
    } catch (cause) {
      throw this.host.failure('failed to exact-merge SWM author inventory', cause);
    }
  }
}
