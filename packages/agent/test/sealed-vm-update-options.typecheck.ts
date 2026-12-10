import type { SealedVmUpdateOptions } from '../src/vm-publish-workflow.js';
import type { PublishLifecycleHooks } from '@origintrail-official/dkg-publisher';
import { INTERNAL_QUEUED_UPDATE_OPERATION } from '../src/vm-publish-workflow-helpers.js';
declare const hooks: PublishLifecycleHooks;
export const allowed: SealedVmUpdateOptions = { ...hooks, subGraphName: 'named', accessPolicy: 'ownerOnly',
  allowedPeers: [], [INTERNAL_QUEUED_UPDATE_OPERATION]: { shareOperationId: 'share', publisherPeerId: 'peer' } };
// @ts-expect-error The helper owns publisher selection.
export const publisher: SealedVmUpdateOptions = { publisherOverride: null! };
// @ts-expect-error The helper owns assertion identity.
export const identity: SealedVmUpdateOptions = { kaUal: 'did:dkg:asset' };
// @ts-expect-error The helper owns sealed content counts.
export const counts: SealedVmUpdateOptions = { publicTripleCount: 7 };
// @ts-expect-error The helper owns the author attestation.
export const signature: SealedVmUpdateOptions = { precomputedUpdateAttestation: null! };
