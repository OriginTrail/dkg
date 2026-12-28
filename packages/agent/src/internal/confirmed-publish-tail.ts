// SPDX-License-Identifier: Apache-2.0
import { ConfirmedCatalogObligationErrorV1, type ConfirmedCatalogObligationInputV1 } from '../confirmed-catalog-obligation-error.js';
import type { ObserveRfc64ConfirmedVmParamsV1 } from './confirmed-publication-types.js';

/** Only a confirmed transaction creates a catalog obligation. Keep its evidence if observation fails. */
export async function afterConfirmedGraphScopedVmPublishV1(
  observer: { observeRfc64ConfirmedVmV1(input: ObserveRfc64ConfirmedVmParamsV1): Promise<void> },
  input: ConfirmedCatalogObligationInputV1,
): Promise<void> {
  if (input.status !== 'confirmed') return;
  try {
    await observer.observeRfc64ConfirmedVmV1(input);
  } catch (cause) {
    throw new ConfirmedCatalogObligationErrorV1(input, input.confirmedTransaction, cause);
  }
}
