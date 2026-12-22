// SPDX-License-Identifier: Apache-2.0
import type { PersistedLiftJob } from './lift-job.js';

export type RecoveryBinding =
  | { readonly kind: 'capability' }
  | { readonly kind: 'unsealed' }
  | { readonly kind: 'sealed'; readonly sealChainId: string };

export function recoveryBinding(job: Pick<PersistedLiftJob, 'request'>):
  Exclude<RecoveryBinding, { kind: 'capability' }> {
  const sealChainId = job.request?.jobType === 'knowledge-asset-vm-publish'
    ? job.request.knowledgeAssetVmPublish.sealChainId : undefined;
  return sealChainId === undefined ? { kind: 'unsealed' } : { kind: 'sealed', sealChainId };
}
