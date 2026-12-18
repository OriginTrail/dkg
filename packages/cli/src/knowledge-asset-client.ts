// SPDX-License-Identifier: Apache-2.0
import type { PreSignedAuthorAttestationPayload, KnowledgeAssetCreateOptions, KnowledgeAssetCreateResponse, KnowledgeAssetWriteResponse, KnowledgeAssetShareResponse, KnowledgeAssetShareTargetOptions, KnowledgeAssetShareOptions, KnowledgeAssetShareAsyncOptions, KnowledgeAssetPublishAsyncResponse, KnowledgeAssetShareJobState, KnowledgeAssetShareJobView, AssertionCreateResponse, KnowledgeAssetPublishAuthorSelection } from './knowledge-asset-client-types.js';
export type { PreSignedAuthorAttestationPayload, KnowledgeAssetCreateOptions, KnowledgeAssetCreateResponse, KnowledgeAssetWriteResponse, KnowledgeAssetShareResponse, KnowledgeAssetShareTargetOptions, KnowledgeAssetShareOptions, KnowledgeAssetShareAsyncOptions, KnowledgeAssetLifecycleError, KnowledgeAssetPublishAsyncResponse, KnowledgeAssetShareJobState, KnowledgeAssetShareJobView, AssertionCreateResponse, KnowledgeAssetPublishAuthorSelection } from './knowledge-asset-client-types.js';
import { readFile } from 'node:fs/promises';
import { basename } from 'node:path';
import { normalizeContextGraphIdOrUri } from './context-graph-identifiers.js';
import type { FinalizedAssertionPublishResponse, KnowledgeAssetPublishResponse } from './knowledge-asset-publish-response.js';
import { shareInventoryPath, shareJobPath, shareJobsPath, shareReconciliationPath, type ShareInventorySizeFilterV1, type ShareInventorySizeResponseV1, type ShareJobReference, type ShareJobsListOptions, type ShareJobsListResult } from './share-job-client-paths.js';
import type { ShareReconciliationInput, ShareReconciliationResult, AssertionPullFromOptions, PublicationPricingPolicy } from '@origintrail-official/dkg-publisher';
import type { KnowledgeAssetWritableQuad } from './knowledge-asset-write-contract.js';
import { finalizedPublishOptionsPayload, type KnowledgeAssetFinalizedPublishOptions } from './finalized-publish-options.js';
import { REPEATS_ON_OWN_AUTHORITY_ANSWER, type RequestDeadline } from './api-client-authority-retry.js';

export interface KnowledgeAssetTransport {
  get<T>(path: string, deadline?: RequestDeadline): Promise<T>;
  post<T>(path: string, body: unknown, deadline?: RequestDeadline): Promise<T>;
  del<T>(path: string): Promise<T>;
  postForm<T>(path: string, body: FormData, deadline?: RequestDeadline): Promise<T>;
}

function createAlsoPublishVmPayload(value: unknown): boolean | Record<string, unknown> {
  if (typeof value === 'boolean') return value;
  if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
    if (Object.keys(value).length === 0) return {};
    const payload = finalizedPublishOptionsPayload(value as KnowledgeAssetFinalizedPublishOptions);
    if (payload) return payload;
    throw new Error(
      'alsoPublishVm options object must include at least one supported option; use true to publish with defaults',
    );
  }
  throw new Error('alsoPublishVm must be a boolean or publish-options object');
}

function hasOwnKey<K extends PropertyKey>(value: unknown, key: K): value is Record<K, unknown> {
  return value !== null
    && typeof value === 'object'
    && Object.prototype.hasOwnProperty.call(value, key);
}

function assertSupportedAsyncShareOptions(options: KnowledgeAssetShareAsyncOptions | undefined): void {
  assertAtomicKnowledgeAssetShare(options);
  if (hasOwnKey(options, 'skipSeal') && options.skipSeal !== undefined) {
    throw new Error('skipSeal is not supported; graph-scoped Knowledge Assets are always seal-before-share');
  }
  if (hasOwnKey(options, 'awaitCuratorAck') && options.awaitCuratorAck !== undefined) {
    throw new Error('awaitCuratorAck is not supported for async share; use knowledgeAssetShare() when curator acknowledgement must block');
  }
}

function assertAtomicKnowledgeAssetShare(options: KnowledgeAssetShareTargetOptions | undefined): void {
  if (Array.isArray(options?.entities)) {
    throw new Error(
      'entities selection is not supported; graph-scoped Knowledge Assets are shared atomically',
    );
  }
}

function assertionCreateResponse(result: KnowledgeAssetCreateResponse): AssertionCreateResponse {
  if (typeof result.assertionUri !== 'string' || result.assertionUri.length === 0) {
    throw new Error('Knowledge asset create response missing assertionUri for assertion compatibility');
  }
  return { ...result, assertionUri: result.assertionUri };
}

function assertExclusiveAuthorFields(args: {
  authorAgentAddress?: string;
  preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
}): void {
  if (args.authorAgentAddress != null && args.preSignedAuthorAttestation != null) {
    throw new Error('authorAgentAddress and preSignedAuthorAttestation are mutually exclusive');
  }
}

function assertCreateFinalizeFieldsHaveQuads(args: {
  quads?: unknown[];
  finalize?: boolean;
  authorAgentAddress?: string;
  preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
  schemeVersion?: number;
}): void {
  const hasFinalizeOnlyField =
    args.authorAgentAddress != null ||
    args.preSignedAuthorAttestation != null ||
    args.schemeVersion !== undefined;
  // These fields only take effect at finalize, so they require both non-empty
  // quads AND finalize !== false -- mirrors the daemon create-route guard.
  const willFinalize = Array.isArray(args.quads) && args.quads.length > 0 && args.finalize !== false;
  if (hasFinalizeOnlyField && !willFinalize) {
    throw new Error('authorAgentAddress, preSignedAuthorAttestation, and schemeVersion require non-empty quads and finalize !== false');
  }
}

function knowledgeAssetHistoryHint(name: string, contextGraphId: string, subGraphName?: string): string {
  const subGraph = subGraphName ? ` --sub-graph-name ${subGraphName}` : '';
  return `Check \`dkg ka history ${name} --context-graph-id ${contextGraphId}${subGraph}\` before retrying.`;
}

function knowledgeAssetMutationDeadline(name: string, contextGraphId: string, subGraphName?: string): RequestDeadline {
  return { outcomeUnknownHint: knowledgeAssetHistoryHint(name, contextGraphId, subGraphName) };
}

/** An unanswered async admission may still have stored a job: point at the job list, not at a re-run. */
function asyncJobAdmissionDeadline(kind: 'share' | 'publish', name: string, contextGraphId: string): RequestDeadline {
  // Jobs are stored under the bare ID, and the share-job list compares its filter as given.
  const id = normalizeContextGraphIdOrUri(contextGraphId);
  const jobList = kind === 'share'
    ? `dkg ka share-jobs --context-graph-id ${id}`
    : `dkg publisher jobs --context-graph ${id}`;
  return { outcomeUnknownHint: `A ${kind} job for "${name}" may exist: look for it with \`${jobList}\` before retrying.` };
}

/** Domain serialization and compatibility adapters over the caller's authenticated transport. */
export class KnowledgeAssetClient {
  constructor(private readonly transport: KnowledgeAssetTransport) {}

  // -- OT-RFC-43 Section 10.5 -- GitHub-shaped Knowledge Asset SDK ------------------
  // Layer-explicit wrappers over /api/knowledge-assets/... (the clean product surface).

  /**
   * Create a KA + open a WM draft. Pass `quads` to write them atomically; by
   * default the draft is also sealed (finalized). Pass `finalize: false` to
   * write a draft WITHOUT sealing -- an editable WM-only assertion that never
   * touches the chain (the only lifecycle available to local-only /
   * on-chain-unregistered CGs).
   */
  async createKnowledgeAsset(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetCreateOptions,
  ): Promise<KnowledgeAssetCreateResponse> {
    if (hasOwnKey(options, 'expectedAuthorDigest') || hasOwnKey(options, 'expectedShareOperationId') || hasOwnKey(options?.alsoPublishVm, 'expectedAuthorDigest') || hasOwnKey(options?.alsoPublishVm, 'expectedShareOperationId')) {
      throw new Error('expectedAuthorDigest requires standalone synchronous VM publish');
    }
    assertExclusiveAuthorFields(options ?? {});
    assertCreateFinalizeFieldsHaveQuads(options ?? {});
    const payload: Record<string, unknown> = { contextGraphId, name, ...options };
    if (options?.alsoPublishVm !== undefined) {
      payload.alsoPublishVm = createAlsoPublishVmPayload(options.alsoPublishVm);
    }
    // A create that also shares or publishes runs that work inside this request.
    const sharesOrPublishes = payload.alsoShareSwm === true
      || (payload.alsoPublishVm !== undefined && payload.alsoPublishVm !== false);
    return this.transport.post(
      '/api/knowledge-assets',
      payload,
      sharesOrPublishes ? knowledgeAssetMutationDeadline(name, contextGraphId, options?.subGraphName) : {},
    );
  }

  /** GET a KA's lifecycle state by name. */
  async getKnowledgeAsset(contextGraphId: string, name: string, subGraphName?: string, agentAddress?: string): Promise<Record<string, unknown>> {
    const qs = new URLSearchParams({
      contextGraphId,
      ...(subGraphName ? { subGraphName } : {}),
      ...(agentAddress ? { agentAddress } : {}),
    }).toString();
    return this.transport.get(`/api/knowledge-assets/${encodeURIComponent(name)}?${qs}`);
  }

  /** Append quads to the KA's WM draft. */
  async knowledgeAssetWrite(
    contextGraphId: string,
    name: string,
    quads: KnowledgeAssetWritableQuad[],
    options?: { subGraphName?: string },
  ): Promise<KnowledgeAssetWriteResponse> {
    return this.transport.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/write`, { contextGraphId, quads, ...options });
  }

  /** Seal the WM draft (git commit). */
  async knowledgeAssetFinalize(
    contextGraphId: string,
    name: string,
    options?: {
      subGraphName?: string;
      /** @deprecated Only WM finalization is supported. `swm` fails read-only. */
      layer?: 'wm' | 'swm';
      authorAgentAddress?: string;
      preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
      schemeVersion?: number;
    },
  ): Promise<{ merkleRoot: string; eip712Digest: string }> {
    // Mirror the mcp-dkg / openclaw / node-ui clients: reject the
    // self-sign vs external-signer conflict client-side instead of relying on
    // the daemon, so every SDK surface enforces the same contract.
    assertExclusiveAuthorFields(options ?? {});
    if (options?.layer === 'swm') {
      throw Object.assign(
        new Error('Legacy root-scoped Knowledge Assets are read-only'),
        { code: 'LEGACY_KA_READ_ONLY' },
      );
    }
    const wireOptions = { ...options };
    delete wireOptions.layer;
    return this.transport.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/finalize`, { contextGraphId, ...wireOptions });
  }

  /** Discard the WM draft. */
  async knowledgeAssetDiscard(contextGraphId: string, name: string, options?: { subGraphName?: string }): Promise<{ discarded: boolean }> {
    return this.transport.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/discard`, { contextGraphId, ...options });
  }

  /** Seed a fresh WM draft from the file's SWM/VM state (git checkout). */
  async knowledgeAssetPullFrom(
    contextGraphId: string,
    name: string,
    layer: 'swm' | 'vm',
    options?: AssertionPullFromOptions,
  ): Promise<Record<string, unknown>> {
    return this.transport.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/pull-from`, { contextGraphId, layer, ...options });
  }

  /** Advance the SWM pointer (WM -> SWM; git push origin <branch>). */
  async knowledgeAssetShare(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetShareOptions,
  ): Promise<KnowledgeAssetShareResponse> {
    assertAtomicKnowledgeAssetShare(options);
    if (options?.skipSeal === true) {
      throw new Error('skipSeal is not supported; graph-scoped Knowledge Assets are always seal-before-share');
    }
    return this.transport.post(
      `/api/knowledge-assets/${encodeURIComponent(name)}/swm/share`,
      { contextGraphId, ...options },
      knowledgeAssetMutationDeadline(name, contextGraphId, options?.subGraphName),
    );
  }

  async knowledgeAssetShareAsync(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetShareAsyncOptions,
  ): Promise<{ jobId: string; state: 'queued' }> {
    assertSupportedAsyncShareOptions(options);
    return this.transport.post(
      `/api/knowledge-assets/${encodeURIComponent(name)}/swm/share-async`,
      { contextGraphId, ...options },
      asyncJobAdmissionDeadline('share', name, contextGraphId),
    );
  }

  async knowledgeAssetShareJobs(options?: ShareJobsListOptions): Promise<ShareJobsListResult> {
    return this.transport.get(shareJobsPath(options));
  }

  /** Read retained execution evidence; never infer retry permission from an unproven result. */
  async knowledgeAssetReconcileShare(input: ShareReconciliationInput): Promise<ShareReconciliationResult> {
    return this.transport.get(shareReconciliationPath(input));
  }

  /** How full a graph's signed share inventories are, read from their heads; no row is read. */
  async knowledgeAssetShareInventory(filter: ShareInventorySizeFilterV1): Promise<ShareInventorySizeResponseV1> {
    return this.transport.get(shareInventoryPath(filter));
  }

  async knowledgeAssetShareJob(jobId: ShareJobReference, options?: { timeoutMs?: number }): Promise<KnowledgeAssetShareJobView> {
    return this.transport.get(shareJobPath(jobId), options);
  }

  async knowledgeAssetCancelShareJob(jobId: string): Promise<{ jobId: string; state: KnowledgeAssetShareJobState }> {
    return this.transport.del(`/api/knowledge-assets/swm/share-jobs/${encodeURIComponent(jobId)}`);
  }

  async knowledgeAssetRecoverShareJob(jobId: string): Promise<{ jobId: string; state: KnowledgeAssetShareJobState }> {
    return this.transport.post(`/api/knowledge-assets/swm/share-jobs/${encodeURIComponent(jobId)}/recover`, {});
  }

  // #1837 — atomic by-exact-jobId TERMINAL record removal (idempotent). Distinct from
  // knowledgeAssetCancelShareJob (DELETE = queued cancellation that retains the row).
  // cleared / already_absent resolve normally (200); rejected throws via post().
  async knowledgeAssetClearShareJob(jobId: string): Promise<{ outcome: 'cleared' | 'already_absent'; jobId: string }> {
    return this.transport.post(`/api/knowledge-assets/swm/share-jobs/${encodeURIComponent(jobId)}/clear`, {});
  }

  /** Publish to VM (mint or update on chain; git push origin main). */
  async knowledgeAssetPublish(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetPublishAuthorSelection
      & KnowledgeAssetFinalizedPublishOptions & import('@origintrail-official/dkg-agent').FinalizedPublishPin,
  ): Promise<KnowledgeAssetPublishResponse> {
    const { subGraphName, selectedAuthorAgentAddress, expectedAuthorDigest, expectedShareOperationId, ...finalizedOptions } = options ?? {};
    if (options && ('expectedAuthorDigest' in options || 'expectedShareOperationId' in options)
      && (typeof expectedAuthorDigest !== 'string' || !/^0x[0-9a-f]{64}$/.test(expectedAuthorDigest)
      || typeof expectedShareOperationId !== 'string' || !expectedShareOperationId.trim())) {
      throw new TypeError('expectedAuthorDigest and expectedShareOperationId must be supplied together.');
    }
    const publishOptions = finalizedPublishOptionsPayload(finalizedOptions);
    // Old daemons ignore unknown JSON fields. Never let a pinned call reach their ordinary publish handler.
    const verb = expectedAuthorDigest === undefined ? 'publish' : 'publish-pinned';
    return this.transport.post(`/api/knowledge-assets/${encodeURIComponent(name)}/vm/${verb}`, {
      contextGraphId,
      ...(expectedAuthorDigest === undefined ? {} : { expectedAuthorDigest, expectedShareOperationId }),
      ...(subGraphName ? { subGraphName } : {}),
      // Presence, NOT truthiness: an explicitly empty/malformed selector must reach
      // the daemon so it is rejected 400, rather than being silently omitted here and
      // letting normal author resolution publish a different author.
      ...(selectedAuthorAgentAddress !== undefined ? { selectedAuthorAgentAddress } : {}),
      ...(publishOptions ? { options: publishOptions } : {}),
    }, { ...knowledgeAssetMutationDeadline(name, contextGraphId, subGraphName), repeatOn: REPEATS_ON_OWN_AUTHORITY_ANSWER });
  }

  async knowledgeAssetPublishAsync(
    contextGraphId: string,
    name: string,
    options?: KnowledgeAssetPublishAuthorSelection
      & KnowledgeAssetFinalizedPublishOptions,
  ): Promise<KnowledgeAssetPublishAsyncResponse> {
    if (hasOwnKey(options, 'expectedAuthorDigest') || hasOwnKey(options, 'expectedShareOperationId')) {
      throw new Error('expectedAuthorDigest requires standalone synchronous VM publish');
    }
    const { subGraphName, selectedAuthorAgentAddress, ...finalizedOptions } = options ?? {};
    const publishOptions = finalizedPublishOptionsPayload(finalizedOptions);
    return this.transport.post(`/api/knowledge-assets/${encodeURIComponent(name)}/vm/publish-async`, {
      contextGraphId,
      ...(subGraphName ? { subGraphName } : {}),
      // Presence, NOT truthiness: an explicitly empty/malformed selector must reach
      // the daemon so it is rejected 400, rather than being silently omitted here and
      // letting normal author resolution publish a different author.
      ...(selectedAuthorAgentAddress !== undefined ? { selectedAuthorAgentAddress } : {}),
      ...(publishOptions ? { options: publishOptions } : {}),
    }, asyncJobAdmissionDeadline('publish', name, contextGraphId));
  }

  async createAssertion(
    contextGraphId: string,
    name: string,
    options?: {
      subGraphName?: string;
      quads?: Array<{ subject: string; predicate: string; object: string; graph: string }>;
      finalize?: boolean;
      alsoShareSwm?: boolean;
      authorAgentAddress?: string;
      preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
      schemeVersion?: number;
    },
  ): Promise<AssertionCreateResponse> {
    const result = await this.createKnowledgeAsset(
      contextGraphId,
      name,
      options,
    );
    return assertionCreateResponse(result);
  }

  /**
   * Append quads to an existing WM assertion. Wraps
   * `POST /api/knowledge-assets/:name/wm/write`. Used by batched ingest paths
   * (e.g. `dkg index`) that materialize a single named assertion
   * across many round-trips before finalize.
   */
  async appendToAssertion(
    contextGraphId: string,
    name: string,
    quads: Array<{ subject: string; predicate: string; object: string; graph: string }>,
    options?: { subGraphName?: string },
  ): Promise<{ written: number }> {
    return this.transport.post(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/write`, {
      contextGraphId,
      quads,
      ...(options?.subGraphName ? { subGraphName: options.subGraphName } : {}),
    });
  }

  /**
   * Finalize a previously-created assertion. RFC-001 Section 9.x -- computes
   * the canonical merkleRoot, builds the EIP-712 AuthorAttestation,
   * signs (custodial / pre-signed / publisher fallback), and stamps
   * the seal triples to `_meta`.
   */
  async finalizeAssertion(
    contextGraphId: string,
    name: string,
    options?: {
      subGraphName?: string;
      authorAgentAddress?: string;
      preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
      schemeVersion?: number;
    },
  ): Promise<{
    assertionUri: string;
    merkleRoot: string;
    authorAddress: string;
    schemeVersion: number;
    chainId: string;
    kav10Address: string;
    eip712Digest: string;
    /** The KA the draft belongs to (absent from a daemon that predates GH#2958). */
    kaUal?: string;
    /** The number the draft will be published as: one above the KA's confirmed version (absent from a daemon that predates GH#2958). */
    assertionVersion?: string;
  }> {
    return this.transport.post(
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/finalize`,
      {
        contextGraphId,
        ...(options?.subGraphName ? { subGraphName: options.subGraphName } : {}),
        ...(options?.authorAgentAddress
          ? { authorAgentAddress: options.authorAgentAddress }
          : {}),
        ...(options?.preSignedAuthorAttestation
          ? { preSignedAuthorAttestation: options.preSignedAuthorAttestation }
          : {}),
        ...(options?.schemeVersion !== undefined
          ? { schemeVersion: options.schemeVersion }
          : {}),
      },
    );
  }

  /**
   * Publish a previously-finalized assertion to the verifiable-memory
   * chain. The seal in `_meta` (written by `finalizeAssertion`)
   * supplies the AuthorAttestation; the publisher forwards it
   * verbatim and never re-signs.
   *
   * Pre-condition: the assertion must be both finalized AND promoted
   * to SWM. The high-level `publishAssertion` helper handles the
   * whole sequence in one call.
   *
   * Routes to the canonical per-KA publish `POST
   * /api/knowledge-assets/:name/vm/publish` (the URL name selects the
   * assertion). Kept as a thin wrapper over `knowledgeAssetPublish` so
   * lifecycle callers (`dkg publisher publish-async`, `dkg index`,
   * `publishAssertion`) keep a narrow typed return.
   */
  async publishFromFinalizedAssertion(
    contextGraphId: string,
    assertionName: string,
    // The selector comes from the SHARED contract — a typed SDK caller holding only this
    // older wrapper must be able to pass the field the 409 tells it to retry with. The
    // finalized-option subset stays deliberately narrower than the standalone lanes'.
    options?: KnowledgeAssetPublishAuthorSelection & {
      clearAfter?: boolean;
      publishEpochs?: number;
      pricingPolicy?: PublicationPricingPolicy;
      publisherNodeIdentityIdOverride?: bigint;
    },
  ): Promise<FinalizedAssertionPublishResponse> {
    return this.knowledgeAssetPublish(contextGraphId, assertionName, options) as Promise<FinalizedAssertionPublishResponse>;

  }

  /**
   * High-level convenience: create -> write -> finalize -> promote ->
   * publish, all in two HTTP round-trips. The composite mirrors what
   * a typical OpenClaw/Hermes client does -- stage content, commit it,
   * push it on-chain. Use this unless you need fine-grained control
   * over the individual steps.
   */
  async publishAssertion(
    contextGraphId: string,
    name: string,
    quads: Array<{ subject: string; predicate: string; object: string; graph: string }>,
    options?: {
      subGraphName?: string;
      authorAgentAddress?: string;
      preSignedAuthorAttestation?: PreSignedAuthorAttestationPayload;
      schemeVersion?: number;
      clearAfter?: boolean;
      publishEpochs?: number;
      pricingPolicy?: PublicationPricingPolicy;
      publisherNodeIdentityIdOverride?: bigint;
    },
  ): Promise<FinalizedAssertionPublishResponse> {
    const created = await this.createAssertion(contextGraphId, name, {
      ...(options?.subGraphName ? { subGraphName: options.subGraphName } : {}),
      quads,
      finalize: true,
      alsoShareSwm: true,
      ...(options?.authorAgentAddress
        ? { authorAgentAddress: options.authorAgentAddress }
        : {}),
      ...(options?.preSignedAuthorAttestation
        ? { preSignedAuthorAttestation: options.preSignedAuthorAttestation }
        : {}),
      ...(options?.schemeVersion !== undefined
        ? { schemeVersion: options.schemeVersion }
        : {}),
    });
    const published = await this.publishFromFinalizedAssertion(
      contextGraphId,
      name,
      {
        ...(options?.subGraphName ? { subGraphName: options.subGraphName } : {}),
        ...(options?.clearAfter !== undefined
          ? { clearAfter: options.clearAfter }
          : {}),
        ...(options?.publishEpochs !== undefined
          ? { publishEpochs: options.publishEpochs }
          : {}),
        ...(options?.pricingPolicy !== undefined
          ? { pricingPolicy: options.pricingPolicy }
          : {}),
        ...(options?.publisherNodeIdentityIdOverride !== undefined
          ? { publisherNodeIdentityIdOverride: options.publisherNodeIdentityIdOverride }
          : {}),
      },
    );
    if (published.catalogObligationPending) return published;
    return {
      assertionUri: created.assertionUri,
      kaId: published.kaId,
      status: published.status,
      authorAddress: published.authorAddress,
      merkleRoot: published.merkleRoot,
      kas: published.kas,
      ...(published.txHash !== undefined ? { txHash: published.txHash } : {}),
      ...(published.blockNumber !== undefined
        ? { blockNumber: published.blockNumber }
        : {}),
    };
  }

  async importAssertionFile(name: string, request: {
    filePath: string;
    contextGraphId: string;
    contentType?: string;
    ontologyRef?: string;
    subGraphName?: string;
  }): Promise<{
    assertionUri: string;
    fileHash: string;
    detectedContentType?: string;
    extraction?: {
      status: string;
      tripleCount?: number;
      pipelineUsed?: string;
      mdIntermediateHash?: string;
      error?: string;
    };
  }> {
    const fileBytes = await readFile(request.filePath);
    const form = new FormData();
    const contentType = request.contentType ?? inferUploadContentType(request.filePath);
    const file = contentType
      ? new Blob([fileBytes], { type: contentType })
      : new Blob([fileBytes]);

    form.append('file', file, basename(request.filePath));
    form.append('contextGraphId', request.contextGraphId);
    if (request.contentType) form.append('contentType', request.contentType);
    if (request.ontologyRef) form.append('ontologyRef', request.ontologyRef);
    if (request.subGraphName) form.append('subGraphName', request.subGraphName);

    return this.transport.postForm(
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/import-file`,
      form,
      knowledgeAssetMutationDeadline(name, request.contextGraphId, request.subGraphName),
    );
  }

  async assertionExtractionStatus(name: string, contextGraphId: string, subGraphName?: string): Promise<{
    assertionUri?: string;
    fileHash?: string;
    status?: string;
    tripleCount?: number;
    pipelineUsed?: string;
    mdIntermediateHash?: string;
    error?: string;
  }> {
    const params = new URLSearchParams({ contextGraphId });
    if (subGraphName) params.set('subGraphName', subGraphName);
    return this.transport.get(
      `/api/knowledge-assets/${encodeURIComponent(name)}/wm/extraction-status?${params.toString()}`,
    );
  }

  async promoteAssertion(name: string, request: {
    contextGraphId: string;
    entities?: 'all' | string[];
    subGraphName?: string;
  }): Promise<{
    promoted?: boolean;
    swmShared?: boolean;
    promotedCount?: number;
    contextGraphId?: string;
    count?: number;
    sharedMemoryGraph?: string;
    rootEntities?: string[];
  }> {
    return this.transport.post(
      `/api/knowledge-assets/${encodeURIComponent(name)}/swm/share`,
      request,
      knowledgeAssetMutationDeadline(name, request.contextGraphId, request.subGraphName),
    );
  }

  async queryAssertion(name: string, request: {
    contextGraphId: string;
    subGraphName?: string;
  }): Promise<{
    quads: Array<{ subject: string; predicate: string; object: string; graph: string }>;
    count: number;
  }> {
    const params = new URLSearchParams({ contextGraphId: request.contextGraphId });
    if (request.subGraphName) params.set('subGraphName', request.subGraphName);
    return this.transport.get(`/api/knowledge-assets/${encodeURIComponent(name)}/wm/quads?${params.toString()}`);
  }

}

// NOTE: mirrored in `packages/adapter-openclaw/src/DkgNodePlugin.ts`
// (`UPLOAD_CONTENT_TYPES` there). `adapter-openclaw` can't import this
// directly (circular workspace dep), so update both tables together when
// adding a new format until a shared upload module lives in `dkg-core`.
const UPLOAD_CONTENT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.xml': 'application/xml',
  '.epub': 'application/epub+zip',
};

function inferUploadContentType(filePath: string): string | undefined {
  const lower = filePath.toLowerCase();
  for (const [ext, ct] of Object.entries(UPLOAD_CONTENT_TYPES)) {
    if (lower.endsWith(ext)) return ct;
  }
  return undefined;
}
