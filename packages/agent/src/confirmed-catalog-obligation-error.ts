// SPDX-License-Identifier: Apache-2.0

import {
  canonicalGraphScopedAuthorSealFromAssertionSealV1, type ConfirmedCatalogObligationRecoveryV1,
  type CanonicalGraphScopedAuthorSealV1,
} from '@origintrail-official/dkg-core';
import type { OnChainPublishResult } from '@origintrail-official/dkg-chain';
import type { PublishResult } from '@origintrail-official/dkg-publisher';
import type { ObserveRfc64ConfirmedVmParamsV1 } from './internal/confirmed-publication-types.js';

export type ConfirmedCatalogTransactionEvidenceV1 = Readonly<Pick<OnChainPublishResult,
  'txHash' | 'blockNumber' | 'txIndex' | 'kaId' | 'batchId' | 'startKAId' | 'endKAId'>>;

/** The publication tail and its recovery error carry the same immutable obligation. */
export type ConfirmedCatalogObligationInputV1 = Readonly<ObserveRfc64ConfirmedVmParamsV1 & {
  readonly status: PublishResult['status'];
  readonly confirmedTransaction?: ConfirmedCatalogTransactionEvidenceV1;
}>;

export { parseConfirmedCatalogObligationRecoveryV1, type ConfirmedCatalogObligationRecoveryV1 } from '@origintrail-official/dkg-core';

/** Chain confirmation succeeded, but local catalog completion is still owed. */
export class ConfirmedCatalogObligationErrorV1 extends Error {
  readonly code = 'CONFIRMED_CATALOG_OBLIGATION_PENDING';
  readonly seal: Readonly<CanonicalGraphScopedAuthorSealV1> | undefined;
  readonly transaction: ConfirmedCatalogTransactionEvidenceV1 | undefined;
  private readonly retry: Readonly<ObserveRfc64ConfirmedVmParamsV1>;

  constructor(
    input: Readonly<ObserveRfc64ConfirmedVmParamsV1>,
    transaction: ConfirmedCatalogTransactionEvidenceV1 | undefined,
    cause: unknown,
  ) {
    super('Confirmed publication catalog obligation was not durably recorded; recovery is required', { cause });
    this.name = 'ConfirmedCatalogObligationErrorV1';
    this.transaction = transaction === undefined ? undefined : Object.freeze({
      txHash: transaction.txHash, blockNumber: transaction.blockNumber,
      txIndex: transaction.txIndex, kaId: transaction.kaId, batchId: transaction.batchId,
      startKAId: transaction.startKAId, endKAId: transaction.endKAId,
    });
    this.retry = structuredClone({ ...input, catalogObligationRequired: true });
    // Error reporting must not repeat the observer failure and discard chain evidence.
    // An incompatible historical seal still has a confirmed transaction, but cannot
    // advertise an authenticated observer-only HTTP retry until its evidence is repaired.
    try { this.seal = Object.freeze(canonicalGraphScopedAuthorSealFromAssertionSealV1(this.retry.seal)); }
    catch { this.seal = undefined; }
  }

  get recoveryEvidence(): Readonly<ConfirmedCatalogObligationRecoveryV1> | undefined {
    if (this.transaction === undefined || this.seal === undefined || this.retry.subGraphName != null) return undefined;
    return Object.freeze({ version: 1, contextGraphId: this.retry.contextGraphId,
      assertionCoordinate: this.retry.assertionCoordinate, assertionUri: this.retry.assertionUri, subGraphName: null,
      seal: this.seal, transactionHash: this.transaction.txHash, blockNumber: this.transaction.blockNumber });
  }

  /**
   * Retry only the post-confirmation observer, never transaction submission.
   * Each read owns its mutable byte arrays. A standalone caller must retain
   * this evidence itself; the durable async queue already owns its request.
   */
  get retryInput(): Readonly<ObserveRfc64ConfirmedVmParamsV1> {
    return structuredClone(this.retry);
  }
}
