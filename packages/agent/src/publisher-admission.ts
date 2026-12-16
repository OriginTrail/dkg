// SPDX-License-Identifier: Apache-2.0
import type { AsyncLiftPublisherConfig } from '@origintrail-official/dkg-publisher';

/** Options stamped onto new jobs. Runtime retry and recovery policy stays with the runner. */
export type PublisherAdmissionOptions = Readonly<Pick<AsyncLiftPublisherConfig, 'maxRetries'>>;

/** Take an immutable snapshot without copying wallet, executor or runtime settings. */
export function publisherAdmissionOptions(config?: PublisherAdmissionOptions): PublisherAdmissionOptions {
  return Object.freeze({ maxRetries: config?.maxRetries });
}
