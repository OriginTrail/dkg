// SPDX-License-Identifier: Apache-2.0
import type { PersistedLiftJob } from './lift-job.js';

export type RecoveryBinding =
  | { readonly kind: 'capability' }
  | { readonly kind: 'unsealed' }
  | { readonly kind: 'sealed'; readonly sealChainId: string; readonly sealKav10Address?: string };

export function recoveryBinding(job: Pick<PersistedLiftJob, 'request'>):
  Exclude<RecoveryBinding, { kind: 'capability' }> {
  const queued = job.request?.jobType === 'knowledge-asset-vm-publish'
    ? job.request.knowledgeAssetVmPublish : undefined;
  return queued?.sealChainId === undefined ? { kind: 'unsealed' }
    : { kind: 'sealed', sealChainId: queued.sealChainId, sealKav10Address: queued.sealKav10Address };
}
