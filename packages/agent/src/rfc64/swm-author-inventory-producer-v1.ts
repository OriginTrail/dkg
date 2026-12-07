import {
  MAX_DECIMAL_U64,
  assertCanonicalDeterministicUalV1,
  assertSwmAuthorInventoryScopeV1,
  encodeSignedLocalSwmInventoryHead,
  computeLocalSwmInventoryHeadDigest,
  localSwmInventoryCommitment,
  computeSwmAuthorInventoryScopeDigestV1,
  deriveSwmAuthorInventoryScopeFromHeadV1,
  parseSignedLocalSwmInventoryHead,
  snapshotLocalSwmInventoryRows,
  parseCanonicalDecimalU64,
  SwmAuthorInventoryCodecErrorV1,
  type DecimalU64V1,
  type Digest32V1,
  type SignedLocalSwmInventoryHead,
  type SwmAuthorInventoryRowV1,
  type SwmAuthorInventoryScopeV1,
  type LocalSwmInventorySnapshot,
  type TimestampMsV1,
  type UnsignedLocalSwmInventoryHead,
} from '@origintrail-official/dkg-core';
import {
  verifyControlEnvelopeIssuerSignatureV1,
  type VerifiedControlEnvelopeIssuerSignatureV1,
} from '@origintrail-official/dkg-chain';

import {
  signAndVerifyRfc64ControlEnvelopeV1,
  type Rfc64ControlEnvelopeEip191SignerV1,
} from './control-envelope-signer-v1.js';
import { coordinateSwmInventoryMutationV1 } from './swm-author-inventory-coordinator-v1.js';
import {
  prepareSwmInventoryRemovalInputV1,
  prepareSwmInventoryUpsertInputV1,
  RFC64_SWM_AUTHOR_INVENTORY_PRODUCER_MAX_CAS_ATTEMPTS_V1,
  Rfc64SwmAuthorInventoryProducerErrorV1,
  swmInventorySignerFailureV1,
  type MaintainRfc64SwmAuthorInventoryInputV1,
  type RemoveRfc64SwmAuthorInventoryInputV1,
} from './swm-author-inventory-input-v1.js';

export {
  RFC64_SWM_AUTHOR_INVENTORY_PRODUCER_MAX_CAS_ATTEMPTS_V1,
  Rfc64SwmAuthorInventoryProducerErrorV1,
  type MaintainRfc64SwmAuthorInventoryInputV1,
  type RemoveRfc64SwmAuthorInventoryInputV1,
  type Rfc64ConfirmedSwmAuthorInventoryRowIdentityV1,
  type Rfc64SwmAuthorInventoryProducerErrorCodeV1,
} from './swm-author-inventory-input-v1.js';
import {
  InventoryV1CandidateError,
  type Rfc64SwmAuthorInventoryOperationsV1,
  type SwmAuthorInventoryCasResultV1,
} from './inventory-v1/index.js';
import { applySwmAuthorInventoryMutationV1 } from './inventory-v1/swm-author-inventory-mutation.js';

export interface MaintainRfc64SwmAuthorInventoryResultV1 {
  readonly status: 'applied' | 'existing';
  readonly attempts: number;
  readonly snapshot: LocalSwmInventorySnapshot;
}

export interface MergeRfc64SwmAuthorInventoryRowsInputV1 {
  readonly scope: SwmAuthorInventoryScopeV1;
  /** Non-empty canonical row set. Rows with the same UAL replace current rows. */
  readonly rows: readonly SwmAuthorInventoryRowV1[];
  readonly issuedAt: TimestampMsV1;
  readonly signer: Rfc64ControlEnvelopeEip191SignerV1;
  readonly maxCasAttempts?: number;
}

export interface MergeRfc64SwmAuthorInventoryRowsResultV1 {
  readonly status: 'applied' | 'existing';
  readonly attempts: number;
  readonly snapshot: LocalSwmInventorySnapshot;
}

export interface RemoveRfc64SwmAuthorInventoryResultV1 {
  readonly status: 'applied' | 'absent';
  readonly attempts: number;
  readonly snapshot: LocalSwmInventorySnapshot | null;
}

/**
 * Sign and atomically maintain one author's exact SWM-only live set.
 *
 * The producer trusts neither persisted history nor a signer callback. Every
 * predecessor signature is recovered before it is extended, and every newly
 * signed head is recovered before the inventory CAS can see it. Concurrent
 * writers re-read and rebuild a successor from the winning head; an exact
 * replay returns without advancing the version.
 */
export async function maintainRfc64SwmAuthorInventoryV1(
  inventory: Rfc64SwmAuthorInventoryOperationsV1,
  input: MaintainRfc64SwmAuthorInventoryInputV1,
): Promise<MaintainRfc64SwmAuthorInventoryResultV1> {
  const prepared = prepareSwmInventoryUpsertInputV1(input);
  return mutateRfc64SwmAuthorInventoryV1<MaintainRfc64SwmAuthorInventoryResultV1>(
    inventory,
    prepared,
    {
      operation: 'upsert',
      plan: (current, attempt) => {
        const mutation = Object.freeze({ kind: 'upsert' as const, row: prepared.row });
        const transition = flatUpsertTransition(current, mutation, prepared.pageAboveBytes);
        if (transition.status === 'existing') {
          if (current === null) {
            throw new Rfc64SwmAuthorInventoryProducerErrorV1(
              'swm-inventory-producer-history',
              'an existing SWM inventory row requires a current signed snapshot',
            );
          }
          return Object.freeze({
            kind: 'return' as const,
            result: Object.freeze({
              status: 'existing' as const,
              attempts: attempt,
              snapshot: current,
            }),
          });
        }
        return Object.freeze({
          kind: 'commit' as const,
          rows: transition.rows,
          mutation,
        });
      },
      mapCommitted: (committed, attempt) => Object.freeze({
        status: committed.status,
        attempts: attempt,
        snapshot: committed.snapshot,
      }),
    },
  );
}

/**
 * The next flat row set. Where the lane pages, a set past the threshold moves
 * to pages instead, and so does one past the flat row or byte limit, which no
 * flat head can hold: an inventory already at that limit converts on its next
 * share instead of failing it.
 */
function flatUpsertTransition(
  current: LocalSwmInventorySnapshot | null,
  mutation: Readonly<{ kind: 'upsert'; row: SwmAuthorInventoryRowV1 }>,
  pageAboveBytes: number | undefined,
) {
  if (pageAboveBytes === undefined) return applySwmAuthorInventoryMutationV1(current?.rows ?? [], mutation);
  try {
    const transition = applySwmAuthorInventoryMutationV1(current?.rows ?? [], mutation);
    if (transition.status !== 'applied'
      || localSwmInventoryCommitment(transition.rows).byteLength <= pageAboveBytes) return transition;
  } catch (cause) {
    if (!(cause instanceof SwmAuthorInventoryCodecErrorV1) || cause.code !== 'swm-inventory-too-large') throw cause;
  }
  throw new Rfc64SwmAuthorInventoryProducerErrorV1(
    'swm-inventory-producer-paging-required',
    `the next inventory exceeds ${pageAboveBytes} canonical bytes`,
  );
}

/**
 * Merge a non-empty canonical row set in one signed exact-set CAS. Each retry
 * re-reads the winning target and performs one linear merge, so concurrent
 * target-only rows are preserved and the signer is invoked once per attempt.
 */
export async function mergeRfc64SwmAuthorInventoryRowsV1(
  inventory: Pick<
    Rfc64SwmAuthorInventoryOperationsV1,
    'readSwmAuthorInventorySnapshotV1' | 'compareAndSwapMergeSwmAuthorInventoryV1'
  >,
  input: MergeRfc64SwmAuthorInventoryRowsInputV1,
): Promise<MergeRfc64SwmAuthorInventoryRowsResultV1> {
  const prepared = prepareMergeInput(input);
  return coordinateFlatMutationV1<MergeRfc64SwmAuthorInventoryRowsResultV1>(inventory, prepared, 'exact merge', (current, attempt) => {
    let rows: readonly SwmAuthorInventoryRowV1[];
    try {
      rows = mergeCanonicalSwmAuthorInventoryRowsV1(
        current?.rows ?? [],
        prepared.rows,
      );
      // Revalidate cross-row uniqueness after incoming rows replace target rows.
      rows = snapshotLocalSwmInventoryRows(rows);
    } catch (cause) {
      throw new Rfc64SwmAuthorInventoryProducerErrorV1(
        'swm-inventory-producer-input',
        'SWM inventory exact merge cannot produce a canonical row set',
        { cause },
      );
    }
    if (current !== null && swmAuthorInventoryRowsEqualV1(current.rows, rows)) {
      return Object.freeze({
        kind: 'return' as const,
        result: Object.freeze({
          status: 'existing' as const,
          attempts: attempt,
          snapshot: current,
        }),
      });
    }
    return Object.freeze({
      kind: 'commit' as const,
      rows,
      commit: (signedHead: FlatSignedHeadV1, committedAttempt: number) => {
        const committed = inventory.compareAndSwapMergeSwmAuthorInventoryV1({
          snapshot: Object.freeze({ head: signedHead.head, rows }),
          mergeRows: prepared.rows,
          issuerSignature: signedHead.issuerSignature,
          expectedCurrentHeadDigest:
            (current?.head.objectDigest as Digest32V1 | undefined) ?? null,
        });
        return Object.freeze({
          status: committed.status,
          attempts: committedAttempt,
          snapshot: committed.snapshot,
        });
      },
    });
  });
}

/** Remove one KA after it leaves the active SWM-only set (normally VM confirmation). */
export async function removeRfc64SwmAuthorInventoryRowV1(
  inventory: Rfc64SwmAuthorInventoryOperationsV1,
  input: RemoveRfc64SwmAuthorInventoryInputV1,
): Promise<RemoveRfc64SwmAuthorInventoryResultV1> {
  const prepared = prepareSwmInventoryRemovalInputV1(input);
  return mutateRfc64SwmAuthorInventoryV1<RemoveRfc64SwmAuthorInventoryResultV1>(
    inventory,
    prepared,
    {
      operation: 'removal',
      plan: (current, attempt) => {
        const currentRow = current?.rows.find(
          ({ kaUal }) => kaUal === prepared.expectedRow.kaUal,
        );
        if (
          currentRow === undefined
          || currentRow.assertionVersion !== prepared.expectedRow.assertionVersion
          || currentRow.sealDigest !== prepared.expectedRow.sealDigest
        ) {
          return Object.freeze({
            kind: 'return' as const,
            result: Object.freeze({
              status: 'absent' as const,
              attempts: attempt,
              snapshot: current,
            }),
          });
        }
        const mutation = Object.freeze({
          kind: 'remove' as const,
          kaUal: prepared.expectedRow.kaUal,
        });
        if (current === null) {
          throw new Rfc64SwmAuthorInventoryProducerErrorV1(
            'swm-inventory-producer-history',
            'an exact SWM inventory removal requires a current signed snapshot',
          );
        }
        const transition = applySwmAuthorInventoryMutationV1(current.rows, mutation);
        if (transition.status !== 'applied') {
          throw new Rfc64SwmAuthorInventoryProducerErrorV1(
            'swm-inventory-producer-history',
            'exact removal target disappeared while planning its mutation',
          );
        }
        return Object.freeze({
          kind: 'commit' as const,
          rows: transition.rows,
          mutation,
        });
      },
      // A durable exact-CAS replay means this removal already committed; expose
      // that as `applied`, never the persistence layer's generic `existing`.
      mapCommitted: (committed, attempt) => Object.freeze({
        status: 'applied' as const,
        attempts: attempt,
        snapshot: committed.snapshot,
      }),
    },
  );
}

type PreparedMutationInputV1 = Readonly<{
  scope: Readonly<SwmAuthorInventoryScopeV1>;
  issuedAt: TimestampMsV1;
  signer: Rfc64ControlEnvelopeEip191SignerV1;
  maxCasAttempts: number;
}>;

type PlannedMutationV1<TResult> =
  | Readonly<{ kind: 'return'; result: TResult }>
  | Readonly<{
      kind: 'commit';
      rows: readonly SwmAuthorInventoryRowV1[];
      mutation:
        | Readonly<{ kind: 'upsert'; row: SwmAuthorInventoryRowV1 }>
        | Readonly<{ kind: 'remove'; kaUal: SwmAuthorInventoryRowV1['kaUal'] }>;
    }>;

interface SwmAuthorInventoryMutationPolicyV1<TResult> {
  readonly operation: 'upsert' | 'removal';
  readonly plan: (
    current: LocalSwmInventorySnapshot | null,
    attempt: number,
  ) => PlannedMutationV1<TResult>;
  readonly mapCommitted: (
    committed: SwmAuthorInventoryCasResultV1,
    attempt: number,
  ) => TResult;
}

function mutateRfc64SwmAuthorInventoryV1<TResult>(
  inventory: Rfc64SwmAuthorInventoryOperationsV1,
  prepared: PreparedMutationInputV1,
  policy: SwmAuthorInventoryMutationPolicyV1<TResult>,
): Promise<TResult> {
  return coordinateFlatMutationV1<TResult>(inventory, prepared, policy.operation, (current, attempt) => {
    const next = policy.plan(current, attempt);
    if (next.kind === 'return') return next;
    return Object.freeze({
      kind: 'commit' as const,
      rows: next.rows,
      commit: (signedHead: FlatSignedHeadV1, committedAttempt: number) => policy.mapCommitted(
        inventory.compareAndSwapSwmAuthorInventoryV1({
          snapshot: Object.freeze({ head: signedHead.head, rows: next.rows }),
          mutation: next.mutation,
          issuerSignature: signedHead.issuerSignature,
          expectedCurrentHeadDigest:
            (current?.head.objectDigest as Digest32V1 | undefined) ?? null,
        }),
        committedAttempt,
      ),
    });
  });
}

type FlatSignedHeadV1 = Awaited<ReturnType<typeof signHead>>;

/** One flat attempt's plan, from the verified current snapshot: a result, or the whole next row set and its commit. */
type FlatAttemptV1<TResult> =
  | Readonly<{ kind: 'return'; result: TResult }>
  | Readonly<{
      kind: 'commit';
      rows: readonly SwmAuthorInventoryRowV1[];
      /** Compare-and-swap over the snapshot it was planned from: the store's CAS conflict when that head moved. */
      commit: (signedHead: FlatSignedHeadV1, attempt: number) => TResult;
    }>;

/**
 * The flat representation on the shared mutation coordinator: read and verify
 * the signed history, sign a head over the whole next row set, and swap it in
 * at the head it was planned from.
 */
function coordinateFlatMutationV1<TResult>(
  inventory: Pick<Rfc64SwmAuthorInventoryOperationsV1, 'readSwmAuthorInventorySnapshotV1'>,
  prepared: PreparedMutationInputV1,
  operation: string,
  plan: (current: LocalSwmInventorySnapshot | null, attempt: number) => FlatAttemptV1<TResult>,
): Promise<TResult> {
  const inventoryScopeDigest = computeSwmAuthorInventoryScopeDigestV1(prepared.scope);
  type Planned = Readonly<{ current: LocalSwmInventorySnapshot | null; next: Extract<FlatAttemptV1<TResult>, { kind: 'commit' }> }>;
  return coordinateSwmInventoryMutationV1<Planned, FlatSignedHeadV1, TResult>(prepared, operation, {
    plan: async (attempt) => {
      const current = inventory.readSwmAuthorInventorySnapshotV1(
        inventoryScopeDigest,
        prepared.scope.authorAddress,
      );
      if (current !== null) await verifyCurrentHistory(current, prepared.scope);
      const next = plan(current, attempt);
      if (next.kind === 'return') return next;
      return Object.freeze({
        kind: 'commit' as const,
        plan: Object.freeze({ current, next }),
        notBefore: [current?.head.payload.issuedAt, latestSharedAtV1(next.rows)],
      });
    },
    sign: ({ current, next }, issuedAt) => signHead({
      scope: prepared.scope,
      rows: next.rows,
      issuedAt,
      previous: current?.head ?? null,
      signer: prepared.signer,
    }),
    commit: ({ next }, signedHead, attempt) => {
      try {
        return next.commit(signedHead, attempt);
      } catch (cause) {
        if (cause instanceof InventoryV1CandidateError && cause.code === 'swm-inventory-cas-conflict') return 'moved';
        throw cause;
      }
    },
  });
}

/** The latest time any of `rows` was shared; a head over them is issued no earlier. */
function latestSharedAtV1(rows: readonly SwmAuthorInventoryRowV1[]): TimestampMsV1 | undefined {
  let latest: TimestampMsV1 | undefined;
  for (const row of rows) {
    if (latest === undefined || BigInt(row.sharedAt) > BigInt(latest)) latest = row.sharedAt;
  }
  return latest;
}

function prepareMergeInput(input: MergeRfc64SwmAuthorInventoryRowsInputV1): Readonly<{
  scope: Readonly<SwmAuthorInventoryScopeV1>;
  rows: readonly SwmAuthorInventoryRowV1[];
  issuedAt: TimestampMsV1;
  signer: Rfc64ControlEnvelopeEip191SignerV1;
  maxCasAttempts: number;
}> {
  try {
    assertSwmAuthorInventoryScopeV1(input.scope);
    const scope = Object.freeze({ ...input.scope });
    const rows = snapshotLocalSwmInventoryRows(input.rows);
    if (rows.length === 0) throw new Error('exact merge rows must not be empty');
    for (const row of rows) {
      const identity = assertCanonicalDeterministicUalV1(row.kaUal);
      if (
        identity.agentAddress !== scope.authorAddress
        || identity.chainId !== scope.networkId
      ) throw new Error('merge row does not belong to the scoped network and author');
    }
    const signer = Object.freeze({
      issuer: input.signer.issuer,
      signDigest: input.signer.signDigest,
    });
    if (typeof signer.signDigest !== 'function' || signer.issuer !== scope.authorAddress) {
      throw new Error('inventory signer must be the scoped author');
    }
    parseCanonicalDecimalU64(input.issuedAt, 'issuedAt');
    const maxCasAttempts = input.maxCasAttempts
      ?? RFC64_SWM_AUTHOR_INVENTORY_PRODUCER_MAX_CAS_ATTEMPTS_V1;
    if (!Number.isSafeInteger(maxCasAttempts) || maxCasAttempts < 1 || maxCasAttempts > 16) {
      throw new Error('maxCasAttempts must be an integer in 1..16');
    }
    return Object.freeze({
      scope,
      rows,
      issuedAt: input.issuedAt,
      signer,
      maxCasAttempts,
    });
  } catch (cause) {
    throw new Rfc64SwmAuthorInventoryProducerErrorV1(
      'swm-inventory-producer-input',
      'SWM inventory exact-merge input is not canonical or internally bound',
      { cause },
    );
  }
}

async function verifyCurrentHistory(
  current: LocalSwmInventorySnapshot,
  expectedScope: SwmAuthorInventoryScopeV1,
): Promise<void> {
  try {
    const currentScope = deriveSwmAuthorInventoryScopeFromHeadV1(current.head.payload);
    if (
      computeSwmAuthorInventoryScopeDigestV1(currentScope)
      !== computeSwmAuthorInventoryScopeDigestV1(expectedScope)
      || current.head.issuer !== expectedScope.authorAddress
    ) throw new Error('persisted inventory head belongs to a different scope or author');
    await verifyControlEnvelopeIssuerSignatureV1(current.head);
  } catch (cause) {
    throw new Rfc64SwmAuthorInventoryProducerErrorV1(
      'swm-inventory-producer-history',
      'persisted SWM inventory head is not valid signed predecessor history',
      { cause },
    );
  }
}

async function signHead(input: Readonly<{
  scope: SwmAuthorInventoryScopeV1;
  rows: readonly SwmAuthorInventoryRowV1[];
  issuedAt: TimestampMsV1;
  previous: SignedLocalSwmInventoryHead | null;
  signer: Rfc64ControlEnvelopeEip191SignerV1;
}>): Promise<Readonly<{
  head: SignedLocalSwmInventoryHead;
  issuerSignature: VerifiedControlEnvelopeIssuerSignatureV1;
}>> {
  const previousVersion = input.previous === null
    ? -1n
    : BigInt(input.previous.payload.version);
  if (previousVersion >= BigInt(MAX_DECIMAL_U64)) {
    throw new Rfc64SwmAuthorInventoryProducerErrorV1(
      'swm-inventory-producer-history',
      'SWM inventory version space is exhausted',
    );
  }
  const commitment = localSwmInventoryCommitment(input.rows);
  const payload = Object.freeze({
    ...input.scope,
    version: (previousVersion + 1n).toString() as DecimalU64V1,
    previousHeadDigest:
      (input.previous?.objectDigest as Digest32V1 | undefined) ?? null,
    totalRows: input.rows.length.toString() as DecimalU64V1,
    rowsDigest: commitment.digest,
    issuedAt: input.issuedAt,
  });
  const unsigned = Object.freeze({
    issuer: input.signer.issuer,
    objectType: commitment.objectType,
    payload,
    signatureEvidence: Object.freeze({ kind: 'none' as const }),
    signatureSuite: 'eip191-personal-sign-digest-v1' as const,
  }) as UnsignedLocalSwmInventoryHead;
  const objectDigest = computeLocalSwmInventoryHeadDigest(unsigned);
  try {
    const candidate = await signAndVerifyRfc64ControlEnvelopeV1(
      unsigned,
      objectDigest,
      input.signer,
    );
    return Object.freeze({
      head: parseSignedLocalSwmInventoryHead(
        encodeSignedLocalSwmInventoryHead(candidate.envelope),
      ),
      issuerSignature: candidate.issuerSignature,
    });
  } catch (cause) {
    throw swmInventorySignerFailureV1(cause);
  }
}

function mergeCanonicalSwmAuthorInventoryRowsV1(
  current: readonly SwmAuthorInventoryRowV1[],
  incoming: readonly SwmAuthorInventoryRowV1[],
): readonly SwmAuthorInventoryRowV1[] {
  const merged: SwmAuthorInventoryRowV1[] = [];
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
    const currentIdentity = assertCanonicalDeterministicUalV1(currentRow.kaUal);
    const incomingIdentity = assertCanonicalDeterministicUalV1(incomingRow.kaUal);
    const order = currentIdentity.chainId === incomingIdentity.chainId
      ? currentIdentity.agentAddress === incomingIdentity.agentAddress
        ? BigInt(currentIdentity.kaNumber) < BigInt(incomingIdentity.kaNumber)
          ? -1
          : BigInt(currentIdentity.kaNumber) > BigInt(incomingIdentity.kaNumber) ? 1 : 0
        : currentIdentity.agentAddress < incomingIdentity.agentAddress ? -1 : 1
      : currentIdentity.chainId < incomingIdentity.chainId ? -1 : 1;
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

function swmAuthorInventoryRowsEqualV1(
  left: readonly SwmAuthorInventoryRowV1[],
  right: readonly SwmAuthorInventoryRowV1[],
): boolean {
  if (left.length !== right.length) return false;
  return localSwmInventoryCommitment(left).digest === localSwmInventoryCommitment(right).digest;
}
