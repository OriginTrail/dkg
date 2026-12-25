import { createOperationContext } from "@origintrail-official/dkg-core";
import type { OperationTracker } from "@origintrail-official/dkg-node-ui";
import type { PublishResult } from "@origintrail-official/dkg-publisher";

/** The parts of a KC_PUBLISHED event that the operations list keeps. */
export interface PublishedAssetEvent extends Pick<PublishResult, "onChainResult"> {
  contextGraphId?: string;
  kaId?: bigint | number | string;
  tripleCount?: number;
}

/**
 * Enters a published asset in the operations list, with its transaction hash
 * when the publish has one. The dashboard shows a successful publish without a
 * hash as "local", which is right only for one that never reached the chain
 * (and for one heard from a peer, whose event carries no chain result).
 */
export function trackPublishedOperation(
  tracker: OperationTracker,
  data: PublishedAssetEvent,
): void {
  const ctx = createOperationContext("publish");
  const kaId = data.kaId != null ? String(data.kaId) : undefined;
  tracker.start(ctx, {
    contextGraphId: data.contextGraphId,
    details: { kaId, source: "gossipsub" },
  });
  tracker.setTxHash(ctx, data.onChainResult?.txHash);
  tracker.complete(ctx, { tripleCount: data.tripleCount });
}
