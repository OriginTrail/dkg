import type { StatementSync } from 'node:sqlite';

import {
  assertCanonicalDeterministicUalV1,
  assertLocalSwmInventoryBinding,
  encodeSignedLocalSwmInventoryHead,
  compareSwmAuthorInventoryRowsV1,
  computeSwmAuthorInventoryScopeDigestV1,
  deriveSwmAuthorInventoryScopeFromHeadV1,
  parseSignedLocalSwmInventoryHead,
  type Digest32V1,
  type LocalSwmInventorySnapshot,
  type SwmAuthorInventoryRowV1,
} from '@origintrail-official/dkg-core';

import {
  isSwmAuthorInventoryErrorV1,
  type SwmAuthorInventoryCasResultV1,
  type SwmAuthorInventoryErrorCodeV1,
} from './swm-author-inventory-contracts.js';
import type {
  EncodedSwmAuthorInventoryKeyV1,
  PreparedMergeSwmAuthorInventoryCommitV1,
  PreparedSwmAuthorInventoryCommitV1,
} from './swm-author-inventory-commit-plan.js';
import {
  requireAppliedSwmAuthorInventoryMutationV1,
  SwmAuthorInventoryMutationNoopErrorV1,
} from './swm-author-inventory-mutation.js';
import {
  sqlBlobToDecimalU64V1,
  sqlBlobToDigest32V1,
  sqlBlobToEvmAddressV1,
  nullableSqlBlobsEqualV1,
  sqlBlobsEqualV1,
} from './scalars.js';
import { INVENTORY_V1_STATEMENT_SQL } from './statements.js';
import {
  assertBoundedSqlBlobV1,
  decodeStoredSwmAuthorInventoryRowV1,
  swmAuthorHeadParametersV1,
  swmAuthorKeyParametersV1,
  swmAuthorRowParametersV1,
  type SqlRowV1,
} from './swm-author-inventory-sql-codec.js';
import { StoredSwmRowsCacheV1 } from './swm-author-inventory-stored-rows.js';

type SwmInventoryErrorCodeV1 = SwmAuthorInventoryErrorCodeV1;

export interface SwmAuthorInventoryPersistenceHostV1 {
  readonly prepare: (sql: string) => StatementSync;
  readonly statement: <T>(operation: () => T) => T;
  readonly error: (
    code: SwmInventoryErrorCodeV1,
    message: string,
    options?: ErrorOptions,
  ) => Error;
}

export type SwmAuthorInventoryCommitResolutionV1 = 'committed' | 'not-committed';

interface StoredSwmAuthorInventoryCommitV1 {
  readonly snapshot: LocalSwmInventorySnapshot;
  readonly expectedHead: Uint8Array | null;
  readonly mutationKind: 'upsert' | 'remove';
  readonly mutationKaUal: string;
  readonly replayMode: 'mutation' | 'exact-merge';
}

type PreparedReplayableSwmAuthorInventoryCommitV1 =
  | PreparedSwmAuthorInventoryCommitV1
  | PreparedMergeSwmAuthorInventoryCommitV1;

type SwmAuthorInventoryCommitPlanV1 =
  | Readonly<{
      state: 'committed';
      current: StoredSwmAuthorInventoryCommitV1;
    }>
  | Readonly<{ state: 'not-committed' }>
  | Readonly<{
      state: 'conflict';
      actual: Digest32V1 | null;
      expected: Digest32V1 | null;
      reason: 'predecessor' | 'same-head-state' | 'same-head-replay';
    }>
  | Readonly<{
      state: 'apply-writes';
      current: StoredSwmAuthorInventoryCommitV1 | null;
    }>;

/** Validate indexed identity before using a durable head as a discovery hint. */
function decodeStoredHead(row: SqlRowV1, scopeDigest: Uint8Array, author: Uint8Array) {
  const envelopeBytes = assertBoundedSqlBlobV1(
    row.signed_head_envelope,
    1,
    4 * 1024,
    'stored SWM author inventory head envelope',
  );
  const head = parseSignedLocalSwmInventoryHead(envelopeBytes);
  const scope = deriveSwmAuthorInventoryScopeFromHeadV1(head.payload);
  if (
    computeSwmAuthorInventoryScopeDigestV1(scope) !== sqlBlobToDigest32V1(scopeDigest)
    || head.payload.authorAddress !== sqlBlobToEvmAddressV1(author)
    || head.objectDigest !== sqlBlobToDigest32V1(row.current_head_digest)
    || head.payload.version !== sqlBlobToDecimalU64V1(row.inventory_version_u64be)
    || head.payload.totalRows !== sqlBlobToDecimalU64V1(row.total_rows_u64be)
    || head.payload.rowsDigest !== sqlBlobToDigest32V1(row.rows_digest)
  ) {
    throw new Error('stored head columns do not match the signed envelope');
  }
  return { head, scope };
}

/** Pure, shared state machine for normal apply and indeterminate-COMMIT recovery. */
function planSwmAuthorInventoryCommitV1(
  current: StoredSwmAuthorInventoryCommitV1 | null,
  next: PreparedReplayableSwmAuthorInventoryCommitV1,
  phase: 'apply' | 'resolve',
  replayMode: StoredSwmAuthorInventoryCommitV1['replayMode'],
): SwmAuthorInventoryCommitPlanV1 {
  const actual = (
    current?.snapshot.head.objectDigest as Digest32V1 | undefined
  ) ?? null;
  const expected = next.expectedHead === null ? null : sqlBlobToDigest32V1(next.expectedHead);
  if (actual === next.snapshot.head.objectDigest && current !== null) {
    if (!swmAuthorInventorySnapshotsEqualV1(current.snapshot, next.snapshot)) {
      return Object.freeze({
        state: 'conflict' as const,
        actual,
        expected,
        reason: 'same-head-state' as const,
      });
    }
    if (
      current.replayMode !== replayMode
      || !swmAuthorInventoryReplayEvidenceEqualV1(current, next)
    ) {
      return Object.freeze({
        state: 'conflict' as const,
        actual,
        expected,
        reason: 'same-head-replay' as const,
      });
    }
    return Object.freeze({ state: 'committed' as const, current });
  }
  if (actual !== expected) {
    return Object.freeze({
      state: 'conflict' as const,
      actual,
      expected,
      reason: 'predecessor' as const,
    });
  }
  return phase === 'apply'
    ? Object.freeze({ state: 'apply-writes' as const, current })
    : Object.freeze({ state: 'not-committed' as const });
}

/**
 * Connection-bound SWM persistence store. Commit planning, canonical mutation
 * semantics, and SQL row encoding live behind focused sibling modules.
 * Transaction ownership remains in CandidateInventoryV1.
 *
 * @internal
 */
export class SwmAuthorInventoryPersistenceV1 {
  private readonly verifiedRows = new StoredSwmRowsCacheV1();

  constructor(private readonly host: SwmAuthorInventoryPersistenceHostV1) {}

  clearVerifiedRows(): void {
    this.verifiedRows.clear();
  }

  read(key: EncodedSwmAuthorInventoryKeyV1): LocalSwmInventorySnapshot | null {
    return this.readStored(key)?.snapshot ?? null;
  }

  /** Bounded local lookup only; it does not establish whole-inventory completeness. */
  readRow(
    key: EncodedSwmAuthorInventoryKeyV1,
    kaUal: SwmAuthorInventoryRowV1['kaUal'],
  ): Readonly<SwmAuthorInventoryRowV1> | null {
    assertCanonicalDeterministicUalV1(kaUal);
    const query = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.getSwmAuthorRow);
    const stored = this.host.statement(() => query.get({
      scope: key.scope, author: key.author, kaUal,
    }) as SqlRowV1 | undefined);
    if (stored === undefined) return null;
    try {
      const row = decodeStoredSwmAuthorInventoryRowV1(stored);
      if (row.kaUal !== kaUal) throw new Error('stored row does not match its requested key');
      return row;
    } catch (cause) {
      throw this.host.error('swm-inventory-database-corrupt', 'stored SWM author row is not canonical', { cause });
    }
  }

  /** Local scheduling hint only; it does not authenticate or materialize rows. */
  readHeadDigest(key: EncodedSwmAuthorInventoryKeyV1): Digest32V1 | null {
    const query = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.getSwmAuthorHead);
    const row = this.host.statement(() => query.get({
      scope: key.scope, author: key.author,
    }) as SqlRowV1 | undefined);
    if (row === undefined) return null;
    try {
      return sqlBlobToDigest32V1(row.current_head_digest);
    } catch (cause) {
      throw this.host.error('swm-inventory-database-corrupt', 'stored SWM author head digest is invalid', { cause });
    }
  }

  listScopes() {
    return Object.freeze(this.listHeads().map(({ scope }) => scope));
  }

  /** Every stored head with its scope, without reading any rows. */
  listHeads() {
    const query = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.listSwmAuthorHeads);
    const rows = this.host.statement(() => query.all() as SqlRowV1[]);
    try {
      return Object.freeze(rows.map(row => decodeStoredHead(row,
        assertBoundedSqlBlobV1(row.inventory_scope_digest, 32, 32, 'inventory scope'),
        assertBoundedSqlBlobV1(row.author_address, 20, 20, 'inventory author'),
      )));
    } catch (cause) {
      throw this.host.error('swm-inventory-database-corrupt', 'stored SWM author discovery head is invalid', { cause });
    }
  }

  private readStored(
    key: EncodedSwmAuthorInventoryKeyV1,
  ): StoredSwmAuthorInventoryCommitV1 | null {
    const headQuery = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.getSwmAuthorHead);
    const headRow = this.host.statement(() => headQuery.get({
      scope: key.scope,
      author: key.author,
    }) as SqlRowV1 | undefined);
    if (headRow === undefined) {
      this.verifiedRows.remember(key);
      return null;
    }
    const rowsQuery = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.getSwmAuthorRows);
    const storedRows = this.host.statement(() => rowsQuery.all({
      scope: key.scope,
      author: key.author,
    }) as SqlRowV1[]);
    try {
      const { head } = decodeStoredHead(headRow, key.scope, key.author);
      const { rows, cache } = this.verifiedRows.decode(key, storedRows);
      const snapshot = Object.freeze({ head, rows });
      assertLocalSwmInventoryBinding(snapshot);
      const expectedHead = headRow.expected_head_digest === null
        ? null
        : assertBoundedSqlBlobV1(
          headRow.expected_head_digest,
          32,
          32,
          'stored expected head',
        );
      const mutationKind = headRow.replay_mutation_kind;
      if (mutationKind !== 'upsert' && mutationKind !== 'remove') {
        throw new Error('stored replay mutation kind is invalid');
      }
      const mutationKaUal = assertCanonicalDeterministicUalV1(
        headRow.replay_mutation_ka_ual,
      ).ual;
      if (
        (expectedHead === null ? null : sqlBlobToDigest32V1(expectedHead))
        !== head.payload.previousHeadDigest
      ) {
        throw new Error('stored replay predecessor does not match the signed head');
      }
      const replayMode = mutationKind === 'remove'
        && rows.some(({ kaUal }) => kaUal === mutationKaUal)
        ? 'exact-merge' as const
        : 'mutation' as const;
      this.verifiedRows.remember(key, cache);
      return Object.freeze({
        snapshot,
        expectedHead,
        mutationKind,
        mutationKaUal,
        replayMode,
      });
    } catch (cause) {
      if (isSwmAuthorInventoryErrorV1(cause, 'swm-inventory-database-corrupt')) throw cause;
      throw this.host.error(
        'swm-inventory-database-corrupt',
        'stored SWM author inventory is not canonical or internally bound',
        { cause },
      );
    }
  }

  apply(next: PreparedSwmAuthorInventoryCommitV1): SwmAuthorInventoryCasResultV1 {
    const plan = planSwmAuthorInventoryCommitV1(
      this.readStored(next),
      next,
      'apply',
      'mutation',
    );
    if (plan.state === 'committed') {
      return Object.freeze({ status: 'existing' as const, snapshot: plan.current.snapshot });
    }
    if (plan.state === 'conflict') {
      if (plan.reason === 'same-head-state') {
        throw this.host.error(
          'swm-inventory-database-corrupt',
          'one SWM inventory head digest resolved to different exact state',
        );
      }
      if (plan.reason === 'same-head-replay') {
        throw this.host.error(
          'swm-inventory-input',
          'already-current SWM inventory was not produced by the exact requested CAS mutation',
        );
      }
      throw this.conflict(plan.actual, plan.expected);
    }
    if (plan.state !== 'apply-writes') {
      throw this.host.error(
        'swm-inventory-database-corrupt',
        'normal SWM inventory apply resolved as not committed without a write plan',
      );
    }
    const current = plan.current;
    this.assertMutationTransition(current?.snapshot ?? null, next);

    const headParameters = swmAuthorHeadParametersV1(next);
    if (current === null) {
      const insert = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.insertSwmAuthorHead);
      const result = this.host.statement(() => insert.run(headParameters));
      if (Number(result.changes) !== 1) {
        throw this.host.error(
          'swm-inventory-database-corrupt',
          'SWM author inventory initialization did not insert exactly one head',
        );
      }
    } else {
      const update = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.updateSwmAuthorHeadCas);
      const result = this.host.statement(() => update.run({
        ...headParameters,
        expectedHead: next.expectedHead,
      }));
      if (Number(result.changes) !== 1) {
        throw this.conflict(
          current.snapshot.head.objectDigest as Digest32V1,
          next.expectedHead === null ? null : sqlBlobToDigest32V1(next.expectedHead),
        );
      }
    }

    const mutation = next.mutation;
    if (mutation.kind === 'upsert') {
      const upsert = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.upsertSwmAuthorRow);
      const result = this.host.statement(() => upsert.run({
        ...swmAuthorKeyParametersV1(next),
        ...swmAuthorRowParametersV1(mutation.row),
      }));
      if (Number(result.changes) !== 1) {
        throw this.host.error(
          'swm-inventory-database-corrupt',
          'SWM author inventory upsert did not mutate exactly one row',
        );
      }
    } else {
      const remove = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.deleteSwmAuthorRow);
      for (const kaUal of [mutation.kaUal, ...(mutation.moreKaUals ?? [])]) {
        const result = this.host.statement(() => remove.run({ ...swmAuthorKeyParametersV1(next), kaUal }));
        if (Number(result.changes) !== 1) {
          throw this.host.error(
            'swm-inventory-input',
            'SWM author inventory removal target is absent',
          );
        }
      }
    }

    const committed = planSwmAuthorInventoryCommitV1(
      this.readStored(next),
      next,
      'resolve',
      'mutation',
    );
    if (committed.state !== 'committed') {
      throw this.host.error(
        'swm-inventory-database-corrupt',
        'SWM author inventory write did not exact-read as the requested next state',
      );
    }
    return Object.freeze({
      status: 'applied' as const,
      snapshot: committed.current.snapshot,
    });
  }

  resolve(next: PreparedSwmAuthorInventoryCommitV1): SwmAuthorInventoryCommitResolutionV1 {
    const plan = planSwmAuthorInventoryCommitV1(
      this.readStored(next),
      next,
      'resolve',
      'mutation',
    );
    if (plan.state === 'committed') return 'committed';
    if (plan.state === 'not-committed') return 'not-committed';
    if (plan.state === 'conflict') throw this.conflict(plan.actual, plan.expected);
    throw this.host.error(
      'swm-inventory-database-corrupt',
      'indeterminate SWM inventory resolution produced an apply-only write plan',
    );
  }

  applyExactMerge(
    next: PreparedMergeSwmAuthorInventoryCommitV1,
  ): SwmAuthorInventoryCasResultV1 {
    const plan = planSwmAuthorInventoryCommitV1(
      this.readStored(next),
      next,
      'apply',
      'exact-merge',
    );
    if (plan.state === 'committed') {
      return Object.freeze({ status: 'existing' as const, snapshot: plan.current.snapshot });
    }
    if (plan.state === 'conflict') {
      if (plan.reason === 'same-head-state') {
        throw this.host.error(
          'swm-inventory-database-corrupt',
          'one SWM inventory head digest resolved to different exact state',
        );
      }
      if (plan.reason === 'same-head-replay') {
        throw this.host.error(
          'swm-inventory-input',
          'already-current SWM inventory was not produced by the exact requested merge',
        );
      }
      throw this.conflict(plan.actual, plan.expected);
    }
    if (plan.state !== 'apply-writes') {
      throw this.host.error(
        'swm-inventory-database-corrupt',
        'normal SWM inventory exact merge resolved without a write plan',
      );
    }
    const current = plan.current;
    this.assertExactMergeTransition(current?.snapshot ?? null, next);

    const headParameters = swmAuthorHeadParametersV1(next);
    if (current === null) {
      const insert = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.insertSwmAuthorHead);
      const result = this.host.statement(() => insert.run(headParameters));
      if (Number(result.changes) !== 1) {
        throw this.host.error(
          'swm-inventory-database-corrupt',
          'SWM author inventory exact-merge initialization did not insert one head',
        );
      }
    } else {
      const update = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.updateSwmAuthorHeadCas);
      const result = this.host.statement(() => update.run({
        ...headParameters,
        expectedHead: next.expectedHead,
      }));
      if (Number(result.changes) !== 1) {
        throw this.conflict(
          current.snapshot.head.objectDigest as Digest32V1,
          next.expectedHead === null ? null : sqlBlobToDigest32V1(next.expectedHead),
        );
      }
    }

    const deleteRows = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.deleteSwmAuthorRows);
    this.host.statement(() => deleteRows.run(swmAuthorKeyParametersV1(next)));
    const insertRow = this.host.prepare(INVENTORY_V1_STATEMENT_SQL.upsertSwmAuthorRow);
    for (const row of next.snapshot.rows) {
      const result = this.host.statement(() => insertRow.run({
        ...swmAuthorKeyParametersV1(next),
        ...swmAuthorRowParametersV1(row),
      }));
      if (Number(result.changes) !== 1) {
        throw this.host.error(
          'swm-inventory-database-corrupt',
          'SWM author inventory exact merge did not insert one exact row',
        );
      }
    }

    const committed = planSwmAuthorInventoryCommitV1(
      this.readStored(next),
      next,
      'resolve',
      'exact-merge',
    );
    if (committed.state !== 'committed') {
      throw this.host.error(
        'swm-inventory-database-corrupt',
        'SWM author inventory exact merge did not exact-read as requested',
      );
    }
    return Object.freeze({
      status: 'applied' as const,
      snapshot: committed.current.snapshot,
    });
  }

  resolveExactMerge(
    next: PreparedMergeSwmAuthorInventoryCommitV1,
  ): SwmAuthorInventoryCommitResolutionV1 {
    const plan = planSwmAuthorInventoryCommitV1(
      this.readStored(next),
      next,
      'resolve',
      'exact-merge',
    );
    if (plan.state === 'committed') return 'committed';
    if (plan.state === 'not-committed') return 'not-committed';
    if (plan.state === 'conflict') throw this.conflict(plan.actual, plan.expected);
    throw this.host.error(
      'swm-inventory-database-corrupt',
      'indeterminate SWM inventory exact-merge resolution produced a write plan',
    );
  }

  private assertMutationTransition(
    current: LocalSwmInventorySnapshot | null,
    next: PreparedSwmAuthorInventoryCommitV1,
  ): void {
    this.assertSuccessor(current, next);
    let rows;
    try {
      rows = requireAppliedSwmAuthorInventoryMutationV1(
        current?.rows ?? [],
        next.mutation,
      );
    } catch (cause) {
      if (cause instanceof SwmAuthorInventoryMutationNoopErrorV1) {
        throw this.host.error(
          'swm-inventory-input',
          cause.status === 'existing'
            ? 'SWM author inventory mutation must change the exact row set'
            : 'SWM author inventory removal target is absent',
          { cause },
        );
      }
      throw this.host.error(
        'swm-inventory-input',
        'SWM author inventory mutation cannot produce a canonical row set',
        { cause },
      );
    }
    if (!swmAuthorInventoryRowsEqualV1(rows, next.snapshot.rows)) {
      throw this.host.error(
        'swm-inventory-input',
        'signed SWM author inventory row set is not the exact requested mutation',
      );
    }
  }

  private assertExactMergeTransition(
    current: LocalSwmInventorySnapshot | null,
    next: PreparedMergeSwmAuthorInventoryCommitV1,
  ): void {
    this.assertSuccessor(current, next);
    const rows = mergeSwmAuthorInventoryRowsV1(current?.rows ?? [], next.mergeRows);
    if (!swmAuthorInventoryRowsEqualV1(rows, next.snapshot.rows)) {
      throw this.host.error(
        'swm-inventory-input',
        'signed SWM author inventory row set is not the exact requested merge',
      );
    }
  }

  private assertSuccessor(
    current: LocalSwmInventorySnapshot | null,
    next: PreparedReplayableSwmAuthorInventoryCommitV1,
  ): void {
    const nextHead = next.snapshot.head.payload;
    if (current === null) {
      if (nextHead.version !== '0' || nextHead.previousHeadDigest !== null) {
        throw this.host.error(
          'swm-inventory-input',
          'SWM author inventory initialization requires version 0 with no predecessor',
        );
      }
    } else if (
      BigInt(nextHead.version) !== BigInt(current.head.payload.version) + 1n
      || nextHead.previousHeadDigest !== current.head.objectDigest
    ) {
      throw this.host.error(
        'swm-inventory-input',
        'SWM author inventory successor must increment version and bind the exact predecessor',
      );
    }
  }

  private conflict(actual: Digest32V1 | null, expected: Digest32V1 | null): Error {
    return this.host.error(
      'swm-inventory-cas-conflict',
      `SWM author inventory CAS expected ${expected ?? 'no current head'} but found ${actual ?? 'none'}`,
    );
  }
}

const SWM_ROW_FIELDS = Object.keys({
  assertionCoordinate: true,
  assertionVersion: true,
  kaUal: true,
  shareOperationId: true,
  projectionDigest: true,
  publicTripleCount: true,
  privateTripleCount: true,
  sealDigest: true,
  sharedAt: true,
  expiresAt: true,
} satisfies Record<keyof SwmAuthorInventoryRowV1, true>) as (keyof SwmAuthorInventoryRowV1)[];

/**
 * Rows come from validated, privately owned snapshots or their projection.
 * Exact equality to the bound next snapshot also rejects invalid merged sets.
 */
function swmAuthorInventoryRowsEqualV1(
  left: LocalSwmInventorySnapshot['rows'],
  right: LocalSwmInventorySnapshot['rows'],
): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    const leftRow = left[index]!;
    const rightRow = right[index]!;
    for (const field of SWM_ROW_FIELDS) {
      if (leftRow[field] !== rightRow[field]) return false;
    }
  }
  return true;
}

function swmAuthorInventorySnapshotsEqualV1(
  left: LocalSwmInventorySnapshot,
  right: LocalSwmInventorySnapshot,
): boolean {
  return left.head.objectDigest === right.head.objectDigest
    && sqlBlobsEqualV1(
      encodeSignedLocalSwmInventoryHead(left.head),
      encodeSignedLocalSwmInventoryHead(right.head),
    )
    && swmAuthorInventoryRowsEqualV1(left.rows, right.rows);
}

function swmAuthorInventoryReplayEvidenceEqualV1(
  stored: StoredSwmAuthorInventoryCommitV1,
  requested: PreparedReplayableSwmAuthorInventoryCommitV1,
): boolean {
  return nullableSqlBlobsEqualV1(stored.expectedHead, requested.expectedHead)
    && stored.mutationKind === requested.mutationKind
    && stored.mutationKaUal === requested.mutationKaUal;
}

/** Linear merge of two canonical, strictly ordered row sets; incoming wins by UAL. */
function mergeSwmAuthorInventoryRowsV1(
  current: LocalSwmInventorySnapshot['rows'],
  incoming: LocalSwmInventorySnapshot['rows'],
): readonly LocalSwmInventorySnapshot['rows'][number][] {
  const merged: LocalSwmInventorySnapshot['rows'][number][] = [];
  let currentIndex = 0;
  let incomingIndex = 0;
  while (currentIndex < current.length || incomingIndex < incoming.length) {
    const currentRow = current[currentIndex];
    const incomingRow = incoming[incomingIndex];
    if (currentRow === undefined) {
      merged.push(incomingRow!);
      incomingIndex += 1;
      continue;
    }
    if (incomingRow === undefined) {
      merged.push(currentRow);
      currentIndex += 1;
      continue;
    }
    const order = compareSwmAuthorInventoryRowsV1(currentRow, incomingRow);
    if (order < 0) {
      merged.push(currentRow);
      currentIndex += 1;
    } else if (order > 0) {
      merged.push(incomingRow);
      incomingIndex += 1;
    } else {
      merged.push(incomingRow);
      currentIndex += 1;
      incomingIndex += 1;
    }
  }
  return Object.freeze(merged);
}
