// SPDX-License-Identifier: Apache-2.0

import { assertSafeIri } from './sparql-safe.js';
import { assertAssertionCoordinateV1, assertContextGraphIdV1 } from './author-catalog-codec.js';
import { assertCanonicalGraphScopedAuthorSealV1 } from './canonical-author-seal-payload.js';
import type { CanonicalGraphScopedAuthorSealV1 } from './canonical-graph-scoped-author-seal.js';
import { snapshotExactDataRecord } from './sync-wire-objects.js';
import { parseContextGraphAssertionStorageUri } from './constants.js';

/** JSON-safe caller-retained evidence; recovery validates receipt and local seal before observation. */
export interface ConfirmedCatalogObligationRecoveryV1 {
  readonly version: 1;
  readonly contextGraphId: string;
  readonly assertionCoordinate: string;
  readonly assertionUri: string;
  readonly subGraphName: null;
  readonly seal: Readonly<CanonicalGraphScopedAuthorSealV1>;
  readonly transactionHash: string;
  readonly blockNumber: number;
}

/** Snapshot untrusted evidence once; chain/local-seal authentication is a separate step. */
export function parseConfirmedCatalogObligationRecoveryV1(input: unknown): Readonly<ConfirmedCatalogObligationRecoveryV1> {
  try {
    const value = snapshotExactDataRecord(input, ['version', 'contextGraphId', 'assertionCoordinate',
      'assertionUri', 'subGraphName', 'seal', 'transactionHash', 'blockNumber'], 'confirmed catalog recovery');
    const seal = snapshotExactDataRecord(value.seal,
      typeof value.seal === 'object' && value.seal !== null ? Object.getOwnPropertyNames(value.seal) : [],
      'Confirmed catalog seal');
    assertContextGraphIdV1(value.contextGraphId, 'confirmed recovery contextGraphId');
    assertAssertionCoordinateV1(value.assertionCoordinate, 'confirmed recovery assertionCoordinate');
    assertCanonicalGraphScopedAuthorSealV1(seal);
    const coordinate = typeof value.assertionUri === 'string' ? parseContextGraphAssertionStorageUri(assertSafeIri(value.assertionUri)) : undefined;
    if (!coordinate || coordinate.scope !== value.contextGraphId || coordinate.name !== value.assertionCoordinate) {
      throw new Error('Invalid recovery lifecycle coordinate');
    }
    if (value.version !== 1 || value.subGraphName !== null || typeof value.transactionHash !== 'string'
      || !/^0x[0-9a-fA-F]{64}$/.test(value.transactionHash)
      || typeof value.blockNumber !== 'number' || !Number.isSafeInteger(value.blockNumber) || value.blockNumber < 0) {
      throw new Error('Invalid recovery scalars');
    }
    return Object.freeze({ version: 1, contextGraphId: value.contextGraphId,
      assertionCoordinate: value.assertionCoordinate, assertionUri: value.assertionUri as string, subGraphName: null,
      seal: Object.freeze(seal), transactionHash: value.transactionHash, blockNumber: value.blockNumber });
  } catch (cause) {
    throw Object.assign(new Error('Invalid confirmed catalog recovery evidence', { cause }),
      { code: 'CONFIRMED_CATALOG_RECOVERY_INVALID' });
  }
}
