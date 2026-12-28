// SPDX-License-Identifier: Apache-2.0
import { createOperationContext, ExactBatchResponderRefusal, type ExactBatchResponderAuthorization, type ExactBatchTransportOptions, type OperationContext } from '@origintrail-official/dkg-core';
import { isStoreOperationTimeoutError, isStoreSchedulerBusyError, type TripleStore } from '@origintrail-official/dkg-storage';
import type { SyncRequestEnvelope } from '../auth/request-build.js';
import { requireExactAssetUals } from '../exact-assets.js';
import { observeExactBatch } from '../exact-batch-observation.js';
import { exactBatchTransportOptions } from '../exact-batch-transport-options.js';
import {
  EXACT_BATCH_BATCH_INDEX, EXACT_BATCH_FRAME_KIND as K, EXACT_BATCH_MAX_FRAME_BYTES,
  EXACT_BATCH_STREAM_WINDOW_SIZE, ExactBatchSendWindow, type ExactBatchFrame,
} from '../exact-batch-stream-contract.js';
import type { ExactBatchAgentSession } from '../requester/exact-batch-stream.js';

import { ExactBatchAssetMissingError, type ExactAssetEncodedExportLease } from './exact-asset-export-cache.js';
import type { PublicAssetResponderOptions } from './public-asset-responder.js';

const EMPTY = new Uint8Array(0);
/**
 * An export is stale as soon as anything is written to the metadata of its graph,
 * so also when the node publishes another asset there. Until a part of the asset is
 * on the wire it is taken anew, with every check, up to this many times in a row.
 * Breaking off instead would cost the peer the rest of its batch.
 */
const EXPORT_ATTEMPTS = 3;
const isOvertakenByWrite = (error: unknown): boolean =>
  error instanceof Error && 'code' in error && error.code === 'SYNC_EXACT_EXPORT_CHANGED';
export interface ExactBatchResponderBindingOptions extends Omit<PublicAssetResponderOptions, 'isPublicContextGraph'> {
  readonly resolvePublicContextGraphAuthority: (contextGraphId: string, signal: AbortSignal) => Promise<'public' | 'non-public' | 'unavailable'>;
  readonly onRefusal?: (stage: 'authorization' | 'public-authority' | 'serving' | 'export', code: 'BUSY' | 'DENIED' | 'ASSET_MISSING') => void;
  readonly localPeerId: string;
  readonly store: TripleStore;
  readonly parseSyncRequest: (bytes: Uint8Array) => SyncRequestEnvelope;
}
type Authorized = { readonly request: SyncRequestEnvelope; readonly assetUals: readonly string[]; readonly context: OperationContext };
class AuthorizedExactBatchContext {
  private consumed = false;
  constructor(private readonly owner: object, private readonly peerId: string, private readonly scope: Authorized) {}

  claim(owner: object, peerId: string, session: ExactBatchAgentSession): Authorized {
    if (owner !== this.owner || this.consumed) throw new Error('Exact batch response scope was not authorized');
    this.consumed = true;
    if (peerId !== this.peerId || session.windowSize !== EXACT_BATCH_STREAM_WINDOW_SIZE
      || JSON.stringify(session.assetUals) !== JSON.stringify(this.scope.assetUals)) {
      throw new Error('Exact batch response scope was not authorized');
    }
    session.signal.throwIfAborted();
    return this.scope;
  }
}
/** Responder-only diagnostics contain no request bytes, graph identifiers or raw errors. */
export function exactBatchResponderTransportOptions(timeoutMs: number,
  log: (level: 'info' | 'warn', message: string) => void): ExactBatchTransportOptions {
  return { ...exactBatchTransportOptions(timeoutMs),
    onInboundOpen: peer => log('info', `Exact batch inbound opened peer=${peer}`),
    onInboundFailure: ({ peerIdSuffix, stage, errorName, errorCode, signalAborted }) =>
      log('warn', `Exact batch inbound failed peer=${peerIdSuffix} stage=${stage} error=${errorName}${errorCode ? ` code=${errorCode}` : ''} aborted=${signalAborted}`) };
}

/** Bind directly to Core's explicit registerExperimentalExactBatchResponder. */
export function createExactBatchResponderBinding(options: ExactBatchResponderBindingOptions) {
  const authorizationOwner = {};
  const noteRefusal = (stage: 'authorization' | 'public-authority' | 'serving' | 'export', code: 'BUSY' | 'DENIED' | 'ASSET_MISSING'): void => {
    observeExactBatch(() => options.onRefusal?.(stage, code));
  };
  const refuse = (stage: 'authorization' | 'public-authority' | 'serving' | 'export', code: 'BUSY' | 'DENIED' | 'ASSET_MISSING'): never => {
    noteRefusal(stage, code);
    throw new ExactBatchResponderRefusal(code);
  };
  // Authorization and authority preserve their existing pressure refusals.
  // Response work has a cancellation fence: aborts must not become wire refusals.
  const rethrowAtStage = (stage: 'authorization' | 'public-authority' | 'export', error: unknown, signal?: AbortSignal): never => {
    if (signal?.aborted) throw error;
    if (stage === 'export' && error instanceof ExactBatchAssetMissingError) refuse(stage, 'ASSET_MISSING');
    if (isStoreSchedulerBusyError(error) || isStoreOperationTimeoutError(error)) refuse(stage, 'BUSY');
    throw error;
  };
  const readPublicAuthority = async (contextGraphId: string, signal: AbortSignal): Promise<boolean> => {
    try {
      const authority = await options.resolvePublicContextGraphAuthority(contextGraphId, signal);
      if (authority === 'unavailable') refuse('public-authority', 'BUSY');
      return authority === 'public';
    } catch (error) {
      return rethrowAtStage('public-authority', error);
    }
  };
  const requirePublicAuthority = async (contextGraphId: string, signal: AbortSignal): Promise<void> => {
    if (await readPublicAuthority(contextGraphId, signal)) return;
    refuse('public-authority', 'DENIED');
  };
  const authorizeRequest = async (bytes: Uint8Array, peerId: string, signal: AbortSignal): Promise<ExactBatchResponderAuthorization<AuthorizedExactBatchContext>> => {
    signal.throwIfAborted();
    if (bytes.byteLength < 1 || bytes.byteLength > 8192) throw new Error('Exact batch START request allowance exceeded');
    const request = options.parseSyncRequest(bytes);
    const selected = requireExactAssetUals(request.assetUals);
    if (selected.length !== request.assetUals?.length || request.includeSharedMemory || request.phase !== 'data'
      || request.offset !== 0 || request.sinceBatchId !== undefined || request.snapshotRef !== undefined || request.recovery) throw new Error('Exact batch START is outside the public exact profile');
    // Public CG reads use the unchanged unsigned pipe form on ordinary Edges.
    // Optional signed-envelope claims must still match the physical peers;
    // the normal authorizer owns signature/private-ACL semantics below.
    if ((request.targetPeerId !== undefined && request.targetPeerId !== options.localPeerId)
      || (request.requesterPeerId !== undefined && request.requesterPeerId !== peerId)) throw new Error('Exact batch START peer claims do not match the session');
    if (options.servingWithheld?.(request.contextGraphId)) refuse('serving', 'BUSY');
    return options.admission.withPreAuthorizationAdmission(peerId, signal, async () => {
    let authorized: boolean;
    try {
      authorized = await options.authorizeSyncRequest(request, peerId, { signal });
    } catch (error) {
      return rethrowAtStage('authorization', error);
    }
    if (!authorized) refuse('authorization', 'DENIED');
    signal.throwIfAborted();
    await requirePublicAuthority(request.contextGraphId, signal);
    signal.throwIfAborted();
    const assetUals = Object.freeze(selected);
    return Object.freeze({ assetUals, context: new AuthorizedExactBatchContext(authorizationOwner, peerId, {
      request: Object.freeze({ ...request, assetUals: [...assetUals] }), assetUals, context: createOperationContext('sync'),
    }) });
    });
  };

  const respond = async (authorized: AuthorizedExactBatchContext, session: ExactBatchAgentSession, _peerId: string): Promise<void> => {
    const { request, assetUals, context } = authorized.claim(authorizationOwner, _peerId, session);
    return options.admission.withAuthorizedResponseAdmission(_peerId, request.contextGraphId, session.signal, async () => {
    const window = new ExactBatchSendWindow({ assetCount: assetUals.length, windowSize: EXACT_BATCH_STREAM_WINDOW_SIZE });
    const send = async (frame: ExactBatchFrame) => { window.acceptSent(frame); await session.send(frame); };
    const readAck = async () => {
      const started = performance.now(); const acknowledged = await session.next();
      if (!acknowledged) throw new Error('Exact batch closed before commit ACK');
      window.acceptAck(acknowledged);
      observeExactBatch(() => options.onStage?.('ack-wait', acknowledged.assetIndex, performance.now() - started, context));
    };
    try {
      for (const [assetIndex, assetUal] of assetUals.entries()) {
        session.signal.throwIfAborted();
        if (options.servingWithheld?.(request.contextGraphId)) refuse('serving', 'BUSY');
        const awaitingCredit = !window.canStartAsset;
        // A long batch must stop before the next KA if normal CG authority
        // becomes private. This never enters the private/member join lane.
        await requirePublicAuthority(request.contextGraphId, session.signal);
        let lease: ExactAssetEncodedExportLease | null = null;
        const takeExport = async (): Promise<ExactAssetEncodedExportLease | null> => {
          for (let attempt = 1; ; attempt += 1) {
            const started = performance.now();
            try {
              const taken = await options.exportCache.acquireEncoded({ contextGraphId: request.contextGraphId, assetUal, readPriority: 'normal',
                signal: session.signal,
                // The source fence also protects the final ASSET_END.
                authorizeMissingAccessPolicy: () => readPublicAuthority(request.contextGraphId, session.signal),
                onStage: (stage, durationMs) => options.onStage?.(stage, assetIndex, durationMs, context),
                onFallback: (reason, budgetReason) => observeExactBatch(() => options.onFallback?.(reason, assetIndex, context, budgetReason)) });
              observeExactBatch(() => options.onStage?.('export', assetIndex,
                Math.max(0, performance.now() - started - (taken?.encodingDurationMs ?? 0)), context));
              return taken;
            } catch (error) {
              if (attempt >= EXPORT_ATTEMPTS || !isOvertakenByWrite(error)) throw error;
              session.signal.throwIfAborted();
            }
          }
        };
        try {
          let preparation: { kind: 'ready' } | { kind: 'failed'; error: unknown };
          try {
            // Prepare one bounded lease while prior assets await commit credit.
            lease = await takeExport();
            preparation = { kind: 'ready' };
          } catch (error) { preparation = { kind: 'failed', error }; }
          // Prepared bytes and explicit preparation failures both wait for wire credit.
          session.signal.throwIfAborted();
          while (!window.canStartAsset) await readAck();
          if (preparation.kind === 'failed') throw preparation.error;
          if (!lease) throw new ExactBatchResponderRefusal('RESOURCE_LIMIT');
          session.signal.throwIfAborted();
          if (awaitingCredit) {
            if (options.servingWithheld?.(request.contextGraphId)) refuse('serving', 'BUSY');
            await requirePublicAuthority(request.contextGraphId, session.signal);
            try {
              await lease.assertCurrent();
            } catch (error) {
              if (!isOvertakenByWrite(error)) throw error;
              lease.release(); lease = null;
              lease = await takeExport();
              if (!lease) throw new ExactBatchResponderRefusal('RESOURCE_LIMIT');
            }
            session.signal.throwIfAborted();
          }
          const prepared = lease;
          // Bounded observation cannot affect exporter ownership or response.
          if (prepared.wholePayloadExports !== undefined) {
            observeExactBatch(() => options.onExport?.(assetIndex, prepared.wholePayloadExports!, context));
          }
          // A lease owns the unchanged bounded gzip/plain representation. A
          // warm lease reuses only verified bytes, never cached read authority.
          const { body, plainBytes } = prepared;
          observeExactBatch(() => options.onStage?.('encode', assetIndex, prepared.encodingDurationMs, context));
          observeExactBatch(() => options.onPayload?.(assetIndex, plainBytes, body.byteLength, context));
          let started = performance.now();
          await send({ kind: K.META, assetIndex, sequence: 0, payload: prepared.metadata });
          let sequence = 0;
          for (let offset = 0; offset < body.byteLength; offset += EXACT_BATCH_MAX_FRAME_BYTES) {
            await send({ kind: K.DATA, assetIndex, sequence: sequence++, payload: body.subarray(offset, offset + EXACT_BATCH_MAX_FRAME_BYTES) });
          }
          observeExactBatch(() => options.onStage?.('send', assetIndex, performance.now() - started, context));
          started = performance.now();
          // A warm revisionless lease is an earlier independently verified
          // immutable assertion, not proof that present physical DATA remains
          // unchanged. Fresh metadata/public profile and available revisions
          // fence every serve. Receiver chain authentication remains required.
          await prepared.assertCurrent();
          session.signal.throwIfAborted();
          observeExactBatch(() => options.onStage?.('source-fence', assetIndex, performance.now() - started, context));
          await send({ kind: K.ASSET_END, assetIndex, sequence, payload: EMPTY });
        } finally { lease?.release(); }
      }
      await send({ kind: K.BATCH_END, assetIndex: EXACT_BATCH_BATCH_INDEX, sequence: assetUals.length, payload: EMPTY });
      while (window.acknowledgedCount < assetUals.length) await readAck();
      if (!window.complete) throw new Error('Exact batch responder did not reach commit completion');
    } catch (error) {
      // Core serializes all closed refusals on the same stream, including a
      // late refusal after DATA. Integrity and source-change errors abort.
      return rethrowAtStage('export', error, session.signal);
    } finally { window.close(); }
    });
  };
  return { authorizeRequest, respond };
}
