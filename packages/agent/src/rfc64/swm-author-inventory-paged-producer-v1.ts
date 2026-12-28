import { assertCanonicalDeterministicUalV1, type Digest32V1 } from '@origintrail-official/dkg-core';

import { yieldMainThread } from '../main-thread-time-slice.js';
import { signPagedInventoryHead, type SignedPagedInventoryHead } from './inventory-v1/paged-inventory-head.js';
import type {
  PagedSwmInventoryCapabilityV1,
  PagedSwmInventoryMutationV1,
  PagedSwmInventoryPlanV1,
} from './inventory-v1/swm-author-inventory-contracts.js';
import { coordinateSwmInventoryMutationV1, successorIssuedAtV1 } from './swm-author-inventory-coordinator-v1.js';
import {
  prepareSwmInventoryRemovalInputV1,
  prepareSwmInventoryUpsertInputV1,
  Rfc64SwmAuthorInventoryProducerErrorV1,
  type MaintainRfc64SwmAuthorInventoryInputV1,
  type RemoveRfc64SwmAuthorInventoryInputV1,
} from './swm-author-inventory-input-v1.js';

/** An upsert finds its row under the current head or writes a new head. */
export interface PagedSwmInventoryUpsertResultV1 {
  readonly status: 'applied' | 'existing';
  readonly attempts: number;
  readonly headObjectDigest: Digest32V1;
}

/** A removal that finds no paged head has no digest to name. */
export interface PagedSwmInventoryRemovalResultV1 {
  readonly status: 'applied' | 'absent';
  readonly attempts: number;
  readonly headObjectDigest: Digest32V1 | null;
}

type Prepared = ReturnType<typeof prepareSwmInventoryUpsertInputV1> | ReturnType<typeof prepareSwmInventoryRemovalInputV1>;
type Outcome = Readonly<{ status: PagedSwmInventoryPlanV1['status']; attempts: number; headObjectDigest: Digest32V1 | null }>;

/**
 * One share's upsert into a registered private graph's paged inventory. The
 * store plans, stages and commits; this producer prepares the input, moves a
 * flat inventory to pages once, signs every head and retries, on the same
 * coordinator as the flat producer.
 */
export async function maintainPagedSwmAuthorInventoryV1(
  paged: PagedSwmInventoryCapabilityV1,
  input: MaintainRfc64SwmAuthorInventoryInputV1,
): Promise<PagedSwmInventoryUpsertResultV1> {
  const prepared = prepareSwmInventoryUpsertInputV1(input);
  const { status, attempts, headObjectDigest } = await mutatePaged(paged, prepared, { kind: 'upsert', row: prepared.row }, 'upsert');
  // An upsert either finds its row under the current head or signs a new one.
  if (status === 'absent' || headObjectDigest === null) throw new Error('paged inventory upsert ended without a head');
  return { status, attempts, headObjectDigest };
}

/** One confirmed asset's exact removal from a paged inventory. */
export async function removePagedSwmAuthorInventoryV1(
  paged: PagedSwmInventoryCapabilityV1,
  input: RemoveRfc64SwmAuthorInventoryInputV1,
): Promise<PagedSwmInventoryRemovalResultV1> {
  const prepared = prepareSwmInventoryRemovalInputV1(input);
  if (prepared.moreRows.length > 0) {
    throw new Rfc64SwmAuthorInventoryProducerErrorV1('swm-inventory-producer-input', 'a paged inventory removes one row at a time');
  }
  const { status, attempts, headObjectDigest } = await mutatePaged(paged, prepared,
    { kind: 'remove', expectedRow: prepared.expectedRow }, 'removal');
  // A removal plans only 'applied' or 'absent'.
  if (status === 'existing') throw new Error('paged inventory removal ended as an upsert');
  return { status, attempts, headObjectDigest };
}

async function mutatePaged(
  paged: PagedSwmInventoryCapabilityV1,
  prepared: Prepared,
  mutation: PagedSwmInventoryMutationV1,
  operation: 'upsert' | 'removal',
): Promise<Outcome> {
  const { scope } = prepared;
  const identity = assertCanonicalDeterministicUalV1(mutation.kind === 'upsert' ? mutation.row.kaUal : mutation.expectedRow.kaUal);
  if (identity.agentAddress !== scope.authorAddress || identity.chainId !== scope.networkId) {
    throw new Rfc64SwmAuthorInventoryProducerErrorV1('swm-inventory-producer-input', 'inventory row does not belong to the scoped network and author');
  }
  let converted = false;
  return coordinateSwmInventoryMutationV1<PagedSwmInventoryPlanV1, SignedPagedInventoryHead, Outcome>(prepared, operation, {
    plan: async attempt => {
      let planned = paged.planMutation(scope, mutation);
      if (planned === 'flat' && !converted) {
        // Converting does not spend an attempt: this one plans again from the pages.
        converted = true;
        await convertToPages(paged, prepared);
        planned = paged.planMutation(scope, mutation);
      }
      // Still flat after this request converted it: a competing write, which costs an attempt.
      if (planned === 'flat') return 'moved';
      if (planned.status !== 'applied') {
        return { kind: 'return', result: { status: planned.status, attempts: attempt, headObjectDigest: planned.head?.objectDigest ?? null } };
      }
      return {
        kind: 'commit', plan: planned,
        notBefore: [planned.head?.payload.issuedAt, mutation.kind === 'upsert' ? mutation.row.sharedAt : undefined],
      };
    },
    sign: (plan, issuedAt) => signPagedInventoryHead({
      namespace: plan.namespace, scope, issuer: plan.issuer, root: plan.after, signer: prepared.signer, issuedAt,
      previous: plan.head && { version: plan.head.payload.version, objectDigest: plan.head.objectDigest },
    }),
    commit: (plan, signed, attempt) => paged.commitMutation(plan, signed) === 'committed'
      ? { status: 'applied', attempts: attempt, headObjectDigest: signed.objectDigest }
      : 'moved',
  });
}

/**
 * Moves a flat inventory to pages, once: the store stages and checks it, the
 * author signs the activation head chained to the flat one. After a failed
 * check the flat inventory still rules, and the conversion starts once more
 * from it.
 */
async function convertToPages(paged: PagedSwmInventoryCapabilityV1, prepared: Prepared): Promise<void> {
  // Reading and checking a large flat inventory is the longest step: let other work run first.
  await yieldMainThread();
  try {
    await stageAndActivate(paged, prepared);
  } catch (cause) {
    if (!paged.discardFailedConversion(prepared.scope, cause)) throw cause;
    await stageAndActivate(paged, prepared);
  }
}

async function stageAndActivate(paged: PagedSwmInventoryCapabilityV1, prepared: Prepared): Promise<void> {
  const staged = await paged.stageConversion(prepared.scope);
  if (staged === null) return;
  const signed = await signPagedInventoryHead({
    namespace: staged.namespace, scope: prepared.scope, issuer: staged.issuer, root: staged.root, signer: prepared.signer,
    issuedAt: successorIssuedAtV1(prepared.issuedAt, [staged.previous.issuedAt]),
    previous: { version: staged.previous.version, objectDigest: staged.previous.objectDigest },
  });
  paged.activateConversion(staged, signed);
}
