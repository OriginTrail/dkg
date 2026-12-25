// SPDX-License-Identifier: Apache-2.0
import type { ExtractionStatusRecord } from '../../extraction-status.js';
import type { RequestContext } from './context.js';
import { respondAssertionError } from './knowledge-assets-error-mapping.js';

/**
 * An import replaces the asset's draft. An asset that is finalized, shared or published has none: replacing its contents
 * would also remove the seal that its shared or published version needs. Answers such an import like a write in the same
 * state and returns true; the status of the asset's last import is then what it was before. Otherwise `hold` gets the
 * function that lets other changes of the asset go on; they wait until it is called. Without `hold` this only asks.
 */
export async function refuseImportOverFinishedAsset(
  { agent, res, requestAgentAddress, extractionStatus }: Pick<RequestContext, 'agent' | 'res' | 'requestAgentAddress' | 'extractionStatus'>,
  asset: { contextGraphId: string; name: string; subGraphName?: string },
  assertionUri: string,
  previousStatus: ExtractionStatusRecord | undefined,
  hold?: (release: () => void) => void,
): Promise<boolean> {
  try {
    const release = await agent.publisher.holdReplaceableDraft(asset.contextGraphId, asset.name, requestAgentAddress, asset.subGraphName);
    if (hold) hold(release); else release();
    return false;
  } catch (cause) {
    // The create that follows gives up a share that has expired. Until then nothing changes, because the import can still fail.
    if (!hold && (cause as { code?: unknown } | null)?.code === 'KA_PROMOTE_RECOVERY_REQUIRED'
      && await agent.assertion.releaseExpiredShare(asset.contextGraphId, asset.name, {
        subGraphName: asset.subGraphName, agentAddress: requestAgentAddress, onlyTell: true,
      }).catch(() => false)) return false;
    const error = (cause as { code?: unknown } | null)?.code === 'LEGACY_KA_READ_ONLY'
      ? Object.assign(new Error(`${(cause as Error).message}; import the file under another name`), { code: 'LEGACY_KA_READ_ONLY' })
      : cause;
    if (previousStatus) extractionStatus.set(assertionUri, previousStatus);
    else extractionStatus.delete(assertionUri);
    respondAssertionError(res, error, { ...asset, phase: 'wm-import-file' });
    return true;
  }
}
