// SPDX-License-Identifier: Apache-2.0
import type { DurableRecoveryHost } from './durable-recovery-host.js';
import { type DurableRecoveryAuthority } from './durable-recovery-authority.js';
import { type OperationContext } from '@origintrail-official/dkg-core';
import type { ExactAssetFetchSessionPolicy } from './sync/requester/exact-durable-fetch.js';
import type { DurableSyncAdmissionBoundary } from './sync/requester/admission-boundary.js';
import { VM_RECOVERY_SYNC_PRIORITY } from './sync/catchup-policy.js';
import type { ExactRecoveryOptions, ExactKnowledgeAssetSyncResult } from './durable-recovery-types.js';
import { runDurableRecovery } from './durable-recovery-execution.js';
import { exactAssetUalsForSelection } from './sync/exact-assets.js';

export interface ExactRecoveryRequest {
  readonly host: DurableRecoveryHost;
  readonly authority: DurableRecoveryAuthority;
  readonly ctx: OperationContext;
  readonly remotePeerId: string;
  readonly contextGraphId: string;
  readonly policy: ExactAssetFetchSessionPolicy;
  readonly options: ExactRecoveryOptions;
  /** The caller's own boundary for this one request: it says how far admission let it go, also when it throws. */
  readonly admission?: DurableSyncAdmissionBoundary;
}

export async function runExactRecovery(request: ExactRecoveryRequest): Promise<ExactKnowledgeAssetSyncResult> {
  const { host, authority, ctx, remotePeerId, contextGraphId, policy, options, admission } = request;

  const run = () => runDurableRecovery({
    host, authority, ctx, remotePeerId, contextGraphIds: [contextGraphId], admission,
    options: {
      ...options,
      exactAssetFetchPolicy: policy,
      exactRecoveryTransportMode: options.exactRecoveryTransportMode,
      ...(options.totalTimeoutMs === undefined ? {} : { totalTimeoutMs: options.totalTimeoutMs }),
      stopOnBackoffWorthyFailure: true,
      priority: VM_RECOVERY_SYNC_PRIORITY,
      source: 'vm-recovery',
      signal: options.signal,
      isCurrent: options.isCurrent,
    },
  });
  // A refresh follows an update of its asset, and a proof has its own pin: both read the chain for themselves.
  const detailed = policy.kind === 'durable-materialization' && authority.sharingChainViews
    ? await authority.sharingChainViews(host.owner, exactAssetUalsForSelection(policy.selection), run)
    : await run();
  return {
    admission: detailed.admission,
    result: detailed.result,
    disposition: detailed.exactFetchDisposition ?? 'incomplete',
    ...(detailed.exactResponderCapability === undefined
      ? {}
      : { responderCapability: detailed.exactResponderCapability }),
    ...(detailed.authenticatedExactAssets === undefined
      ? {}
      : { authenticatedAssets: detailed.authenticatedExactAssets }),
    ...(detailed.committedExactAssetUals === undefined
      ? {}
      : { committedExactAssetUals: detailed.committedExactAssetUals }),
    ...(detailed.exactStreamOutcome === undefined
      ? {}
      : { streamOutcome: detailed.exactStreamOutcome }),
    ...(detailed.exactExchangeInterruption === undefined
      ? {}
      : { interruption: detailed.exactExchangeInterruption }),
  };
}
