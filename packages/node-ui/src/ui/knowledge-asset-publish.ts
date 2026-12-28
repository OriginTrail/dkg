import { LONG_MUTATION_TIMEOUT_MS, OutcomeUnknownError, postLongMutation } from './http.js';

const CONTEXT_GRAPH_URI_PREFIX = 'did:dkg:context-graph:';

/** Message for a long Knowledge Asset mutation whose response never arrived. */
export function outcomeUnknownMessage(action: string): string {
  return `${action} got no response within ${LONG_MUTATION_TIMEOUT_MS / 60_000} minutes. ` +
    'The outcome is unknown: the node keeps working after the page stops waiting, so it may still complete. ' +
    "Check the Knowledge Asset's history before retrying.";
}

export function normalizeContextGraphId(contextGraphIdOrUri: string): string {
  const trimmed = contextGraphIdOrUri.trim();
  return trimmed.startsWith(CONTEXT_GRAPH_URI_PREFIX)
    ? trimmed.slice(CONTEXT_GRAPH_URI_PREFIX.length)
    : trimmed;
}

/**
 * VM-publish controls for the finalized-assertion publish path. Mirrors
 * `KnowledgeAssetFinalizedPublishOptions` in `packages/cli/src/api-client.ts`.
 * Browser callers must pass large node identity ids as decimal strings rather
 * than JavaScript numbers, which can lose uint64 precision before serialization.
 */
export interface KnowledgeAssetFinalizedPublishOptions {
  /**
   * SDK-friendly spelling for the finalized publish cleanup flag. The
   * knowledge-assets daemon route forwards `clearSharedMemoryAfter` to
   * `publishFromFinalizedAssertion`, so the client translates before POST.
   */
  clearAfter?: boolean;
  publishEpochs?: number;
  publisherNodeIdentityIdOverride?: string;
}

const FINALIZED_PUBLISH_OPTION_KEYS = new Set([
  'clearAfter',
  'publishEpochs',
  'publisherNodeIdentityIdOverride',
]);

const publisherNodeIdentityOverridePayload = (value: unknown): string => {
  if (typeof value === 'string' && /^\d+$/.test(value)) return value;
  throw new Error('publisherNodeIdentityIdOverride must be passed as a decimal string');
}

/** Translate {@link KnowledgeAssetFinalizedPublishOptions} into the daemon body. */
export const finalizedPublishOptionsPayload = (
  options?: KnowledgeAssetFinalizedPublishOptions,
  allowedExtraKeys: readonly string[] = [],
): Record<string, unknown> | undefined => {
  if (!options) return undefined;
  const unsupportedKeys = Object.keys(options).filter(
    (key) => !FINALIZED_PUBLISH_OPTION_KEYS.has(key) && !allowedExtraKeys.includes(key),
  );
  if (unsupportedKeys.length > 0) {
    throw new Error(`Unsupported finalized publish option(s): ${unsupportedKeys.join(', ')}`);
  }
  const payload: Record<string, unknown> = {};
  if (options.clearAfter !== undefined) payload.clearSharedMemoryAfter = options.clearAfter;
  if (options.publishEpochs !== undefined) payload.publishEpochs = options.publishEpochs;
  const publisherNodeIdentityIdOverride =
    (options as Record<string, unknown>).publisherNodeIdentityIdOverride;
  if (publisherNodeIdentityIdOverride !== undefined) {
    payload.publisherNodeIdentityIdOverride =
      publisherNodeIdentityOverridePayload(publisherNodeIdentityIdOverride);
  }
  return Object.keys(payload).length > 0 ? payload : undefined;
};

/**
 * The post-publish CostCovered signal (B8) — decoded by the daemon from the on-chain
 * `CostCovered(accountId, epoch, baseCost, discountedCost, drawnFromEpoch, drawnFromTopUp)`
 * event and attached to the publish response when the publish drew on a PCA (absent
 * otherwise → the badge degrades to hidden, #9). Lives at the api boundary so both the
 * publish response and the `pca_cost_covered` bell meta reuse it. Wei amounts are decimal
 * strings; `epoch` is a JSON number (uint40, fits safely in Number).
 */
export interface ConvictionCostCovered {
  accountId?: string;
  epoch?: number;
  baseCost: string;
  discountedCost: string;
  drawnFromEpoch: string;
  drawnFromTopUp: string;
}

export interface PublishResult {
  kaId: string;
  status: string;
  kas: { tokenId: string; rootEntity: string }[];
  txHash?: string;
  blockNumber?: number;
  // B8 — the CONFIRMED post-publish discount, attached when this publish drew on a
  // PCA (absent otherwise → DiscountAppliedBadge renders nothing, #9). Distinct from
  // S5's pre-spend PREDICTION; the badge derives bps from baseCost/discountedCost.
  convictionCostCovered?: ConvictionCostCovered;
  // Set when the daemon returned HTTP 207 (PR #972): the KA minted on-chain
  // (status "confirmed", txHash present) BUT the context-graph binding failed.
  // A PARTIAL publish — the asset is permanently on-chain, but it isn't linked
  // into the context graph, so CG-scoped views may be incomplete. Re-publishing
  // does NOT repair the binding (the KA is already minted); this is a node-side
  // condition for the operator. Callers must surface it, not treat the
  // confirmed/txHash result as a clean success.
  contextGraphError?: string;
  // Set when the clear of shared memory asked for with `clearAfter` failed. The publish itself is confirmed.
  sharedMemoryClearError?: string;
}

/**
 * Short status suffix for a 207 partial publish — appended to a "confirmed"
 * status so the row reads as a warning, not a clean success.
 */
export const PARTIAL_PUBLISH_STATUS_SUFFIX = 'binding incomplete';

/**
 * The single, canonical explanation for a 207 partial publish, shared by every
 * publish CTA so the copy can't drift. Accurate to the contract: the asset is
 * already on-chain and re-publishing will NOT repair the context-graph binding
 * — so this surfaces the condition to the node operator WITHOUT suggesting a
 * republish. The daemon's `contextGraphError` detail is appended when present.
 */
export function partialPublishWarning(contextGraphError?: string): string {
  const base =
    'Published on-chain, but linking it into the context graph did not complete, ' +
    'so context-graph views may be incomplete.';
  return contextGraphError ? `${base} (${contextGraphError})` : base;
}

/** Publish to VM — mint or update on chain (git push origin main). */
export type KnowledgeAssetPublishResult = Record<string, unknown> & { contextGraphError?: string; sharedMemoryClearError?: string };

export const knowledgeAssetPublish = (
  contextGraphId: string,
  name: string,
  opts: { subGraphName?: string } & KnowledgeAssetFinalizedPublishOptions = {},
) => {
  const publishOptions = finalizedPublishOptionsPayload(opts, ['subGraphName']);
  return postLongMutation<KnowledgeAssetPublishResult>(
    `/api/knowledge-assets/${encodeURIComponent(name)}/vm/publish`,
    {
      contextGraphId: normalizeContextGraphId(contextGraphId),
      ...(opts.subGraphName ? { subGraphName: opts.subGraphName } : {}),
      ...(publishOptions ? { options: publishOptions } : {}),
    },
    outcomeUnknownMessage(`Publishing "${name}"`),
  );
};

/**
 * Publish a named, already-sealed SWM Knowledge Asset to VM.
 *
 * A daemon HTTP-207 partial publish (KA minted on-chain but the context-graph
 * binding failed) comes back as `res.ok`, so it is NOT thrown — the body
 * carries `contextGraphError`. Callers MUST check that field and surface a
 * partial/warning state rather than treating it as a clean success.
 *
 * The historical function name is retained for UI source compatibility. It no
 * longer finalizes or mutates SWM: legacy root-scoped SWM assets are read-only,
 * and a publish precondition is surfaced to the caller without retrying.
 */
/** @deprecated Use `knowledgeAssetPublish`; retained only as an external source alias. */
export const knowledgeAssetPublishWithSeal = knowledgeAssetPublish;

/**
 * Aggregate result of a batch SWM→VM publish. Shared so every batch-publish CTA reports
 * the partial/sample/error accounting identically (no per-component drift).
 */
export interface BatchPublishResult {
  published: number;
  total: number;
  partial: number;       // how many minted on-chain but failed the CG binding (207)
  partialError?: string; // a sample contextGraphError detail (the first 207's reason)
  // Every per-KA failure (not just the last), so callers can report the count + the
  // name/reason of each — `failures.length` is the failed count.
  failures: Array<{ name: string; subGraph?: string; error: string }>;
  // Publishes that got no response before the client deadline: the node may still
  // mint them, so they are neither published nor failed. Absent when there are none.
  outcomeUnknown?: Array<{ name: string; subGraph?: string; error: string }>;
  sample: PublishResult | null; // a representative confirmed result for the headline
  // B8 (#1365 round-3) — the CONFIRMED discount aggregated across the batch, NOT a
  // property of the headline `sample` (which is picked for cleanliness, not discount).
  // baseCost/discountedCost are SUMMED over every item that drew on a PCA, so the badge
  // derives the blended % + the TRUE total saved; absent when no item drew one (→ badge
  // hidden, #9). accountId/epoch name the first drawing item (single-PCA is the norm).
  convictionCostCovered?: ConvictionCostCovered;
}

/**
 * Publish each named SWM assertion to Verifiable Memory through
 * `knowledgeAssetPublish` (direct publish + 207 partial handling), aggregating
 * into ONE `BatchPublishResult`. The canonical batch-publish loop reused by every CTA
 * (MemoryLayerView / entities / layer-widgets) so the partial-detail, sample, and per-KA
 * error accounting cannot drift between them. Per-KA failures are collected into
 * the `failures[]` array (never thrown); the caller renders the aggregate.
 */
export async function publishAssertionsToVm(
  contextGraphId: string,
  items: Array<{ name: string; subGraph?: string }>,
): Promise<BatchPublishResult> {
  let published = 0;
  let partial = 0;
  let firstPartialError: string | undefined;
  const failures: BatchPublishResult['failures'] = [];
  const outcomeUnknown: NonNullable<BatchPublishResult['outcomeUnknown']> = [];
  let sample: PublishResult | null = null;
  // B8 (#1365 round-3) — aggregate the CONFIRMED discount across the BATCH (the headline
  // `sample` is picked for cleanliness, not discount, so a mixed batch could hide a real
  // draw if the badge read it off `sample`). Sum baseCost/discountedCost over every item
  // that drew on a PCA → blended % + true total saved; the first drawing item names the
  // account/epoch.
  let aggBase = 0n;
  let aggDiscounted = 0n;
  let aggDrawnEpoch = 0n;
  let aggDrawnTopUp = 0n;
  let firstCovered: ConvictionCostCovered | undefined;
  let sameCoveredAccount = true;
  let sameCoveredEpoch = true;
  for (const a of items) {
    try {
      const res = await knowledgeAssetPublish(
        contextGraphId,
        a.name,
        a.subGraph ? { subGraphName: a.subGraph } : {},
      );
      published += 1;
      // PR #972 — a 207 partial: minted on-chain but the CG binding failed.
      if (res.contextGraphError) {
        partial += 1;
        if (firstPartialError === undefined) firstPartialError = res.contextGraphError;
      }
      const pr = res as unknown as PublishResult;
      // Prefer a fully-clean sample (confirmed + txHash + no binding error) for the
      // headline; fall back to the first result otherwise.
      if (!sample || (pr.status === 'confirmed' && !!pr.txHash && !pr.contextGraphError)) sample = pr;
      const cc = pr.convictionCostCovered;
      if (cc) {
        try {
          aggBase += BigInt(cc.baseCost);
          aggDiscounted += BigInt(cc.discountedCost);
          aggDrawnEpoch += BigInt(cc.drawnFromEpoch);
          aggDrawnTopUp += BigInt(cc.drawnFromTopUp);
          if (!firstCovered) {
            firstCovered = cc;
          } else {
            if (cc.accountId !== firstCovered.accountId) sameCoveredAccount = false;
            if (cc.epoch !== firstCovered.epoch) sameCoveredEpoch = false;
          }
        } catch {
          // skip an un-parseable per-item event; never let it break the batch accounting.
        }
      }
    } catch (err: unknown) {
      const message = (err as { message?: string })?.message ?? 'publish failed';
      const entry = { name: a.name, ...(a.subGraph ? { subGraph: a.subGraph } : {}), error: message };
      if (err instanceof OutcomeUnknownError) outcomeUnknown.push(entry);
      else failures.push(entry);
    }
  }
  const convictionCostCovered: ConvictionCostCovered | undefined = firstCovered
    ? {
        ...(sameCoveredAccount && firstCovered.accountId ? { accountId: firstCovered.accountId } : {}),
        ...(sameCoveredEpoch && firstCovered.epoch != null ? { epoch: firstCovered.epoch } : {}),
        baseCost: aggBase.toString(),
        discountedCost: aggDiscounted.toString(),
        drawnFromEpoch: aggDrawnEpoch.toString(),
        drawnFromTopUp: aggDrawnTopUp.toString(),
      }
    : undefined;
  return {
    published,
    total: items.length,
    partial,
    partialError: firstPartialError,
    failures,
    ...(outcomeUnknown.length > 0 ? { outcomeUnknown } : {}),
    sample,
    convictionCostCovered,
  };
}

/**
 * One-line note for a batch's publishes whose outcome is unknown (see
 * {@link BatchPublishResult.outcomeUnknown}); `undefined` when there are none.
 */
export function outcomeUnknownPublishNote(result: Pick<BatchPublishResult, 'outcomeUnknown'>): string | undefined {
  const count = result.outcomeUnknown?.length ?? 0;
  if (count === 0) return undefined;
  return `${count} knowledge asset${count === 1 ? '' : 's'}: publish outcome unknown — the node may still publish ` +
    `${count === 1 ? 'it' : 'them'}. Check the history before publishing again.`;
}
