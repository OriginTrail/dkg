// SPDX-License-Identifier: Apache-2.0

import {
  createOperationContext,
  isRfc64LegacySwmBoundaryRetirementInProgressError,
  PROTOCOL_SWM_UPDATE_BATCH,
} from '@origintrail-official/dkg-core';
import {
  createPromoteRetryableFailure,
  type PublisherAssertionPromoteOptions,
  type PromoteSwmWriteBatch,
} from '@origintrail-official/dkg-publisher';

import {
  isRetryableContextGraphAuthorityUnavailableError as isRetryableAuthorityUnavailable,
} from '../context-graph-authority/context-graph-authority.js';
import { isTransientInventorySignerFailure } from './share-inventory-signing-capability.js';
import type { DKGAgent } from '../../dkg-agent.js';
import type { ContextGraphMetaProjection } from '../../context-graph-meta-projection.js';
import type { AssertionPromoteOptions } from '../../dkg-agent-types.js';
import { SwmUpdateBatcher } from '../../swm/swm-update-batch.js';
type GossipSigner = Awaited<
  ReturnType<DKGAgent['resolveWorkspaceGossipSigningAgent']>
>;

type AssertionPromotePreCommitOptions = Pick<
  AssertionPromoteOptions,
  | 'subGraphName'
  | 'authorAgentAddress'
  | 'awaitCuratorAck'
  | 'curatorAckTimeoutMs'
  | 'accessPolicy'
  | 'allowedPeers'
>;

type AssertionPromotePreCommitHostMethod =
  | 'resolveWorkspaceGossipSigningAgent'
  | 'buildCuratorAckConfirmer'
  | 'resolveWorkspaceRecipientsGated'
  | 'getContextGraphOnChainPolicy'
  | 'readLocalAccessPolicyEnum';

type AssertionPromotePreCommitHost = {
  [Method in AssertionPromotePreCommitHostMethod]: OmitThisParameter<DKGAgent[Method]>;
};

interface AssertionPromotePreCommitInput {
  contextGraphId: string;
  publisherPeerId: string;
  options?: AssertionPromotePreCommitOptions;
}

type AssertionPromotePreCommitResult = {
  gossipSigner: GossipSigner;
  publisherOptions: PublisherAssertionPromoteOptions;
};

export interface QueuedShareBatch {
  readonly swmWrites?: PromoteSwmWriteBatch;
  readonly batcher?: SwmUpdateBatcher;
  prepare(input: AssertionPromotePreCommitInput): Promise<AssertionPromotePreCommitResult>;
}

/** Join overlapping reads only. Each attempt still creates its own curator confirmer and operation ID. */
export function createQueuedShareBatch(agent: DKGAgent, projection: ContextGraphMetaProjection,
  candidates: ReadonlyMap<string, number>): QueuedShareBatch {
  const authorityRevision = (contextGraphId: string) => [
    projection?.readAuthorityFactsRevision,
    projection?.recipientKeyRouteFence.revision,
    projection?.peerGateRevision.read(contextGraphId),
  ].join(':');
  function shareRead<T>(read: (contextGraphId: string) => Promise<T>): (contextGraphId: string) => Promise<T> {
    const inFlight = new Map<string, Promise<T>>();
    return async (contextGraphId) => {
      const revision = authorityRevision(contextGraphId);
      const key = JSON.stringify([contextGraphId, revision]);
      const existing = inFlight.get(key);
      if (existing) {
        const result = await existing;
        return authorityRevision(contextGraphId) === revision ? result : read(contextGraphId);
      }
      const pending = read(contextGraphId).finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
      return pending;
    };
  }

  const resolveRecipients = shareRead(contextGraphId => agent.resolveWorkspaceRecipientsGated({ contextGraphId }));
  const host: AssertionPromotePreCommitHost = {
    resolveWorkspaceGossipSigningAgent: shareRead(contextGraphId => agent.resolveWorkspaceGossipSigningAgent(contextGraphId)),
    buildCuratorAckConfirmer: agent.buildCuratorAckConfirmer.bind(agent),
    resolveWorkspaceRecipientsGated: ({ contextGraphId }) => resolveRecipients(contextGraphId),
    getContextGraphOnChainPolicy: shareRead(contextGraphId => agent.getContextGraphOnChainPolicy(contextGraphId)),
    readLocalAccessPolicyEnum: shareRead(contextGraphId => agent.readLocalAccessPolicyEnum(contextGraphId)),
  };
  const batcher = new SwmUpdateBatcher(agent.messenger, async peerId =>
    (await agent.getPeerProtocols(peerId)).includes(PROTOCOL_SWM_UPDATE_BATCH));
  return {
    swmWrites: agent.publisher.createPromoteSwmWriteBatch(candidates),
    batcher,
    prepare: input => prepareAssertionPromote(host, input, undefined, batcher),
  };
}

/**
 * Retry translation belongs to these concrete agent prerequisite callbacks;
 * which reasons are retryable is the shared authority classification.
 */
async function resolvePromoteAuthority<T>(resolve: () => Promise<T>): Promise<T> {
  try {
    return await resolve();
  } catch (error) {
    if (isRetryableAuthorityUnavailable(error)) {
      throw createPromoteRetryableFailure(error);
    }
    throw error;
  }
}

/**
 * The same translation for the root promote's boundary companion, which the
 * publisher prepares synchronously. Only the retirement fence is transient:
 * every other refusal from the prepare (unavailable persistence, the head
 * limit, invalid input) is a hard failure and passes through unchanged.
 */
export function translateLegacySwmRetirementFence<T>(prepare: () => T): T {
  try {
    return prepare();
  } catch (error) {
    if (isRfc64LegacySwmBoundaryRetirementInProgressError(error)) {
      throw createPromoteRetryableFailure(error);
    }
    throw error;
  }
}

/** Waits before each repeat of a promote's recipient read. */
export const PROMOTE_RECIPIENT_RETRY_DELAYS_MS: readonly number[] = Object.freeze([100, 300, 700]);

/**
 * No repeat starts later than this after the first read began. It sits below
 * the chain authority read deadline, so a read that ran into that deadline is
 * reported at once instead of being asked again.
 */
export const PROMOTE_RECIPIENT_RETRY_BUDGET_MS = 2_000;

/** The clock and sleep of the recipient repeat, replaceable in tests. */
export interface PromoteRecipientRetryTiming {
  now(): number;
  sleep(delayMs: number): Promise<void>;
}

const REAL_PROMOTE_RECIPIENT_RETRY_TIMING: PromoteRecipientRetryTiming = Object.freeze({
  now: () => performance.now(),
  sleep: (delayMs: number) => new Promise<void>((resolve) => { setTimeout(resolve, delayMs); }),
});

/**
 * Repeat a promote's recipient read while it fails with a retryable authority
 * outage and the bound allows.
 *
 * The recipient read accepts its roster only while the facts it depends on
 * stand still, and it gives up after a few attempts. For a private roster those
 * are the roster, the peer allowlist and the members' keys and routes (GH#3067);
 * the other kinds also watch the node-wide authority facts revision. Work that
 * has nothing to do with this promote moves that revision: after a Context
 * Graph is registered the node reconciles the new graph's gossip subscription
 * several times within a few hundred milliseconds. A share of one of the other
 * kinds sent straight after a registration can therefore use up those attempts
 * and report the roster as temporarily unavailable, although no fact changed
 * and the same read succeeds moments later.
 *
 * Repeating it is safe. It only reads authority and recipient keys, it fails
 * closed every time, and the publisher asks for it before the attempt claims
 * an operation id or writes Shared Memory. The bound is short on purpose: each
 * repeat costs chain reads, and a failure that outlasts the bound is reported
 * to the caller, which retries the whole promote.
 */
export async function resolvePromoteRecipientsWithinBound<T>(
  resolve: () => Promise<T>,
  timing: PromoteRecipientRetryTiming = REAL_PROMOTE_RECIPIENT_RETRY_TIMING,
): Promise<T> {
  const startedAt = timing.now();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await resolve();
    } catch (error) {
      const delayMs = PROMOTE_RECIPIENT_RETRY_DELAYS_MS[attempt];
      if (
        delayMs === undefined
        || !isRetryableAuthorityUnavailable(error)
        || timing.now() - startedAt + delayMs > PROMOTE_RECIPIENT_RETRY_BUDGET_MS
      ) {
        throw error;
      }
      await timing.sleep(delayMs);
    }
  }
}

/**
 * Resolve agent prerequisites without access to the committing publisher.
 * The publisher receives concrete, pre-wrapped recipient and curator callbacks,
 * not a policy that it could apply to arbitrary commit/finalization failures.
 */
export async function prepareAssertionPromote(
  host: AssertionPromotePreCommitHost,
  input: AssertionPromotePreCommitInput,
  recipientRetryTiming?: PromoteRecipientRetryTiming,
  batcher?: SwmUpdateBatcher,
): Promise<AssertionPromotePreCommitResult> {
  return resolvePromoteAuthority(async () => {
    const gossipSigner = await host.resolveWorkspaceGossipSigningAgent(input.contextGraphId).catch(error => {
      // Account discovery is read-only and precedes curator dispatch and publisher mutation.
      if (isTransientInventorySignerFailure(error)) throw createPromoteRetryableFailure(error);
      throw error;
    });
    const confirmBeforeCommit = await host.buildCuratorAckConfirmer(
      input.contextGraphId,
      gossipSigner,
      {
        awaitCuratorAck: input.options?.awaitCuratorAck,
        curatorAckTimeoutMs: input.options?.curatorAckTimeoutMs,
      },
      createOperationContext('share'),
      ...(batcher ? [{ sender: batcher, subGraphName: input.options?.subGraphName ?? null }] : []),
    );

    let shareAccessPolicy = input.options?.accessPolicy;
    if (shareAccessPolicy === undefined) {
      const graphPolicy = await host.getContextGraphOnChainPolicy(input.contextGraphId);
      if (graphPolicy.accessPolicy === 1) shareAccessPolicy = 'ownerOnly';
      else if (graphPolicy.accessPolicy === 0) shareAccessPolicy = 'public';
      else if (await host.readLocalAccessPolicyEnum(input.contextGraphId) === 1) {
        shareAccessPolicy = 'ownerOnly';
      }
    }

    return {
      gossipSigner,
      publisherOptions: {
        ...(input.options?.subGraphName !== undefined
          ? { subGraphName: input.options.subGraphName }
          : {}),
        publisherPeerId: input.publisherPeerId,
        authorAgentAddress: input.options?.authorAgentAddress,
        senderAgentAddress: gossipSigner?.agentAddress,
        confirmBeforeCommit: confirmBeforeCommit === undefined
          ? undefined
          : (message, payload) => resolvePromoteAuthority(() => confirmBeforeCommit(message, payload)),
        resolveWorkspaceRecipients: (request) => resolvePromoteAuthority(
          () => resolvePromoteRecipientsWithinBound(
            () => host.resolveWorkspaceRecipientsGated(request),
            recipientRetryTiming,
          ),
        ),
        ...(shareAccessPolicy !== undefined ? { accessPolicy: shareAccessPolicy } : {}),
        ...(input.options?.allowedPeers !== undefined
          ? { allowedPeers: [...input.options.allowedPeers] }
          : {}),
      },
    };
  });
}
