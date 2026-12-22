import type { DKGAgent } from '@origintrail-official/dkg-agent';
import { PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE } from '@origintrail-official/dkg-core';
import { getStoreControlPath, storeControlQueueInUse, StoreSchedulerBusyError } from '@origintrail-official/dkg-storage';
import type { VmPublisherControl } from '@origintrail-official/dkg-publisher';

type PublishIntent = Awaited<ReturnType<DKGAgent['resolveFinalizedAssertionVmPublishIntent']>>;
export type KnowledgeAssetVmAdmissionOptions = Parameters<DKGAgent['resolveFinalizedAssertionVmPublishIntent']>[2];
type AdmissionStep = <T>(
  phase: 'intent_resolution' | 'snapshot_preflight' | 'enqueue',
  run: () => Promise<T>,
) => Promise<T>;

export type KnowledgeAssetVmAdmission =
  | { kind: 'accepted'; intent: PublishIntent; jobId: string }
  | { kind: 'failed'; phase: 'pre-enqueue' | 'enqueue'; error: unknown };

/**
 * Ask the same wallet-bound publishers the workers use. A single capable or
 * indeterminate signer keeps admission open. This probe never selects a worker.
 */
export function createVmUpdateAuthorCheck<Publisher>(publishers: ReadonlyMap<string, Publisher>) {
  return async (probe: (publisher: Publisher) => Promise<void>): Promise<void> => {
    let refusal: unknown;
    for (const publisher of publishers.values()) {
      try {
        await probe(publisher);
        return;
      } catch (error) {
        if (!(error instanceof Error) || !('code' in error) || error.code !== PUBLISH_AUTHOR_NOT_CUSTODIAL_CODE) return;
        refusal = error;
      }
    }
    // An empty roster gives no evidence about the eventual signer.
    if (refusal) throw refusal;
  };
}

/**
 * Resolve and synchronously validate the immutable share before admitting work.
 * The authenticated enqueuer is authorization metadata beside the intent: it
 * must never become the author-selection hint or part of the execution payload.
 * An enqueue failure may follow persistence and must not promise no job exists.
 */
export async function admitKnowledgeAssetVmPublish(
  agent: {
    resolveFinalizedAssertionVmPublishIntent: OmitThisParameter<DKGAgent['resolveFinalizedAssertionVmPublishIntent']>;
    preflightKnowledgeAssetVmPublishSnapshot: OmitThisParameter<DKGAgent['preflightKnowledgeAssetVmPublishSnapshot']>;
  },
  publisher: Pick<VmPublisherControl, 'enqueueKnowledgeAssetVmPublish'>,
  request: {
    contextGraphId: string;
    name: string;
    options: KnowledgeAssetVmAdmissionOptions;
    admittedByAgentAddress: string;
    checkUpdateAuthor: (author: string) => Promise<void>;
  },
  step: AdmissionStep = (_phase, run) => run(),
): Promise<KnowledgeAssetVmAdmission> {
  let intent: PublishIntent;
  try {
    intent = await step('intent_resolution', async () => {
      const resolved = await agent.resolveFinalizedAssertionVmPublishIntent(
        request.contextGraphId, request.name, request.options,
      );
      if (resolved.vmCurrentAssertion) await request.checkUpdateAuthor(resolved.seal.authorAddress);
      return resolved;
    });
    await step('snapshot_preflight', () => agent.preflightKnowledgeAssetVmPublishSnapshot(intent));
  } catch (error) {
    return { kind: 'failed', phase: 'pre-enqueue', error };
  }
  const control = getStoreControlPath().publisher;
  const claimWait = control && storeControlQueueInUse('publisher') ? {
    timeoutMs: control.snapshot.queueWaitTimeoutMs,
    refusal: new StoreSchedulerBusyError('queue_wait_timeout', 'control', 'publisher.asyncLift.admissionLock'),
  } : undefined;
  try {
    const jobId = await step('enqueue', () => publisher.enqueueKnowledgeAssetVmPublish(intent, {
      admittedByAgentAddress: request.admittedByAgentAddress,
      ...(claimWait && { claimWait }),
    }));
    return { kind: 'accepted', intent, jobId };
  } catch (error) {
    // Only this call's withdrawn waiter can prove it never owned the lock.
    if (claimWait && error === claimWait.refusal) return { kind: 'failed', phase: 'pre-enqueue', error };
    return { kind: 'failed', phase: 'enqueue', error };
  }
}
