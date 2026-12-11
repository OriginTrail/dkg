import type { DKGAgent } from '@origintrail-official/dkg-agent';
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
  },
  step: AdmissionStep = (_phase, run) => run(),
): Promise<KnowledgeAssetVmAdmission> {
  let intent: PublishIntent;
  try {
    intent = await step('intent_resolution', () => agent.resolveFinalizedAssertionVmPublishIntent(
      request.contextGraphId, request.name, request.options,
    ));
    await step('snapshot_preflight', () => agent.preflightKnowledgeAssetVmPublishSnapshot(intent));
  } catch (error) {
    return { kind: 'failed', phase: 'pre-enqueue', error };
  }
  try {
    const jobId = await step('enqueue', () => publisher.enqueueKnowledgeAssetVmPublish(intent, {
      admittedByAgentAddress: request.admittedByAgentAddress,
    }));
    return { kind: 'accepted', intent, jobId };
  } catch (error) {
    return { kind: 'failed', phase: 'enqueue', error };
  }
}
