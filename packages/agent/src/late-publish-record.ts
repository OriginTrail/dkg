// SPDX-License-Identifier: Apache-2.0

/**
 * #2976 — a first publish whose transaction is mined after this node stopped
 * waiting for it (receipt timeout, restart).
 *
 * The named publish waits for its transaction in the request. When that wait
 * ends early, the transaction can still be mined and paid for. So the node
 * keeps each signed transaction hash together with the exact publish it carries,
 * written before the send, and asks the chain about it later: on the VM
 * reconcile timer, and first of all when the user publishes the asset again.
 * Only a final, canonical receipt for the same root, author and asset id
 * records the asset as published; the queued lane's recovery does that check
 * and the writes.
 */

import { createRpcTimeoutError, type CanonicalFinalizationReceipt, type OnChainPublishResult } from '@origintrail-official/dkg-chain';
import { createOperationContext } from '@origintrail-official/dkg-core';
import type {
  AsyncKnowledgeAssetVmPublishRecoveryInput, KnowledgeAssetVmPublishRequest, PhaseCallback,
} from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { ConfirmedCatalogObligationErrorV1 } from './confirmed-catalog-obligation-error.js';
import type { DKGAgent } from './dkg-agent.js';
import type { FinalizedAssertionVmPublishOptions } from './internal/knowledge-asset-vm-publish-request.js';

/** Node-local: `urn:dkg:local:*` graphs are never served or synced. */
const GRAPH = 'urn:dkg:local:unconfirmed-publishes';
const UAL = `${GRAPH}:ual`;
const RECORD = `${GRAPH}:record`;
/** A transaction that no endpoint knows for this long was dropped. */
const FORGET_UNKNOWN_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
const SIGNED_TRANSACTION_PHASE = /^chain:tx(?:signed|replaced):tx-(0x[0-9a-fA-F]+)$/;

interface UnconfirmedPublish {
  readonly txHash: string;
  readonly signedAtMs: number;
  readonly request: KnowledgeAssetVmPublishRequest;
}

type Settlement =
  | { readonly state: 'recorded'; readonly publish: OnChainPublishResult }
  | { readonly state: 'pending' | 'gone' };

/** Per running agent: assets whose own publish still waits, and whether the store holds no record. */
const runtimeByAgent = new WeakMap<DKGAgent, { readonly publishing: Set<string>; storeIsEmpty: boolean }>();

function runtimeOf(agent: DKGAgent) {
  let runtime = runtimeByAgent.get(agent);
  if (!runtime) runtimeByAgent.set(agent, runtime = { publishing: new Set(), storeIsEmpty: false });
  return runtime;
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
const subjectOf = (txHash: string): string => `${GRAPH}:${txHash.toLowerCase()}`;

/** Run a first publish, keeping every transaction it signs until {@link forgetUnconfirmedPublishes}. */
export async function publishKeepingTransactions<T>(
  agent: DKGAgent,
  input: { contextGraphId: string; name: string; kaUal: string; opts?: FinalizedAssertionVmPublishOptions },
  publish: (onPhase: PhaseCallback) => Promise<T>,
): Promise<T> {
  const { contextGraphId, name, kaUal, opts } = input;
  const { publishing } = runtimeOf(agent);
  // Read beside the publish, so that it adds no wait before the send.
  const intent = agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name, opts)
    .then((request) => ({ request }), (error: unknown) => ({ error }));
  const keep = async (txHash: string): Promise<void> => {
    try {
      const read = await intent;
      if ('error' in read) throw read.error;
      await keepTransaction(agent, { txHash, signedAtMs: Date.now(), request: read.request });
    } catch (error) {
      agent['log'].warn(
        opts?.operationCtx ?? createOperationContext('publishFromSWM'),
        `Publish transaction ${txHash} of "${name}" is not kept; if it is mined after this publish stops `
          + `waiting, the asset is not recorded as published: ${errorText(error)}`,
      );
    }
  };
  // Only a signed transaction makes this wait: the publisher awaits that phase before it sends
  // (`createWriteAheadHook`) and calls every other one without awaiting it.
  const onPhase: PhaseCallback = (phase, status) => {
    const txHash = status === 'start' ? SIGNED_TRANSACTION_PHASE.exec(phase)?.[1] : undefined;
    return txHash ? keep(txHash).then(() => opts?.onPhase?.(phase, status)) : opts?.onPhase?.(phase, status);
  };
  publishing.add(kaUal);
  try {
    return await publish(onPhase);
  } finally {
    publishing.delete(kaUal);
  }
}

/**
 * Before a publish is sent: what became of an earlier transaction for exactly
 * this content. Returns its on-chain result once the asset is recorded, throws
 * while it may still be mined, and returns undefined when a publish may be sent.
 */
export async function settleEarlierPublish(
  agent: DKGAgent, kaUal: string, merkleRoot: Uint8Array,
): Promise<OnChainPublishResult | undefined> {
  const root = ethers.hexlify(merkleRoot);
  let pending: string | undefined;
  for (const record of await readRecords(agent, kaUal)) {
    if (record.request.sealMerkleRoot.toLowerCase() !== root) continue;
    const settlement = await settle(agent, record);
    if (settlement.state === 'recorded') return settlement.publish;
    if (settlement.state === 'pending') pending = record.txHash;
  }
  if (!pending) return undefined;
  throw createRpcTimeoutError(
    `The publish transaction ${pending} that this node already sent for ${kaUal} is not confirmed yet. `
      + 'No second transaction was sent. The node records the asset as published once the chain confirms it.',
    { txHash: pending },
  );
}

/** Timer turn: settle what earlier publishes, also those before a restart, left open. Never throws. */
export async function settleUnconfirmedPublishes(agent: DKGAgent, signal?: AbortSignal): Promise<void> {
  const runtime = runtimeOf(agent);
  if (runtime.storeIsEmpty) return;
  const ctx = createOperationContext('publishFromSWM');
  try {
    const records = await readRecords(agent);
    // A record is written only while its asset is in `publishing`.
    if (records.length === 0 && runtime.publishing.size === 0) runtime.storeIsEmpty = true;
    for (const record of records) {
      if (signal?.aborted) return;
      if (runtime.publishing.has(record.request.kaUal!)) continue;
      try {
        await settle(agent, record, signal);
      } catch (error) {
        agent['log'].debug(ctx, `Publish transaction ${record.txHash} is asked about again: ${errorText(error)}`);
      }
    }
  } catch (error) {
    agent['log'].debug(ctx, `Unconfirmed publishes are read again: ${errorText(error)}`);
  }
}

/** The asset is recorded as published: no transaction of its first publish is open. */
export async function forgetUnconfirmedPublishes(agent: DKGAgent, kaUal: string): Promise<void> {
  if (runtimeOf(agent).storeIsEmpty) return;
  for (const { txHash } of await readRecords(agent, kaUal)) await forgetTransaction(agent, txHash);
}

async function settle(agent: DKGAgent, record: UnconfirmedPublish, signal?: AbortSignal): Promise<Settlement> {
  const { txHash, request } = record;
  const resolution = await agent['chain'].resolvePublishTransaction?.(txHash, { signal });
  if (!resolution) return { state: 'gone' };
  if (resolution.status === 'pending-mempool' || resolution.status === 'pending-awaiting-confirmation') {
    return { state: 'pending' };
  }
  if (resolution.status !== 'confirmed') {
    if (resolution.status === 'reverted' || Date.now() - record.signedAtMs > FORGET_UNKNOWN_AFTER_MS) {
      await forgetTransaction(agent, txHash);
    }
    return { state: 'gone' };
  }
  let receipt = resolution.canonicalReceipt;
  if (!receipt) {
    const canonical = await agent['chain'].resolveCanonicalFinalizationReceipt?.(txHash, { signal });
    if (canonical?.status !== 'confirmed') return { state: 'pending' };
    receipt = canonical.receipt;
  }
  try {
    await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(recoveryInput(record, receipt, signal));
  } catch (error) {
    // Published and recorded, with the catalog update still open: the caller learns exactly that.
    if (error instanceof ConfirmedCatalogObligationErrorV1) throw error;
    throw createRpcTimeoutError(
      `Publish transaction ${txHash} for ${request.kaUal} is confirmed, but the asset is not recorded as published `
        + `yet; the node tries again: ${errorText(error)}`,
      { txHash, cause: error },
    );
  }
  await clearConsumedShare(agent, request);
  await forgetTransaction(agent, txHash);
  return { state: 'recorded', publish: resolution.publish };
}

/** The published share is used up, as after a publish in time; a share of newer content is not. */
async function clearConsumedShare(agent: DKGAgent, request: KnowledgeAssetVmPublishRequest): Promise<void> {
  const { contextGraphId, name, agentAddress, subGraphName } = request;
  if (!agentAddress) return;
  const history = await agent.assertion.history(contextGraphId, name, { agentAddress, subGraphName });
  const bare = (root?: string | null) => root?.toLowerCase().replace(/^0x/, '');
  const published = bare(request.sealMerkleRoot);
  if (bare(history?.vmCurrentAssertion) !== published) return;
  if (history?.swmCurrentAssertion && bare(history.swmCurrentAssertion) !== published) return;
  await agent.publisher.clearSwmShareComplete(contextGraphId, name, agentAddress, subGraphName);
}

function recoveryInput(
  { txHash, request }: UnconfirmedPublish, receipt: CanonicalFinalizationReceipt, signal?: AbortSignal,
): AsyncKnowledgeAssetVmPublishRecoveryInput {
  // The recovery refuses every value here that does not match the request's seal and reserved asset id.
  const evidence = {
    walletId: 'named-publish',
    request,
    job: { jobId: `named-publish-${txHash}`, status: 'broadcast' },
    lookup: { operationKind: 'create', txHash },
    recovery: {
      inclusion: { txHash: receipt.txHash, blockNumber: receipt.blockNumber, blockHash: receipt.blockHash },
      finalization: {
        mode: 'published', txHash: receipt.txHash, ual: request.kaUal, batchId: `${receipt.batchId}`,
        startKAId: `${receipt.startKAId}`, endKAId: `${receipt.endKAId}`, publisherAddress: receipt.publisherAddress,
      },
      publishProof: {
        merkleRoot: ethers.hexlify(receipt.merkleRoot), authorAddress: receipt.authorAddress ?? '',
        txIndex: receipt.txIndex, operationKind: 'create',
      },
    },
    signal,
  };
  return evidence as unknown as AsyncKnowledgeAssetVmPublishRecoveryInput;
}

async function keepTransaction(agent: DKGAgent, record: UnconfirmedPublish): Promise<void> {
  const subject = subjectOf(record.txHash);
  runtimeOf(agent).storeIsEmpty = false;
  // base64url: the request holds user text, and this needs no literal escaping.
  const encoded = Buffer.from(JSON.stringify(record), 'utf8').toString('base64url');
  await agent.store.insert([
    { graph: GRAPH, subject, predicate: UAL, object: `"${record.request.kaUal}"` },
    { graph: GRAPH, subject, predicate: RECORD, object: `"${encoded}"` },
  ]);
}

async function forgetTransaction(agent: DKGAgent, txHash: string): Promise<void> {
  await deleteByPatternWithoutCount(agent.store, { graph: GRAPH, subject: subjectOf(txHash) });
}

/** Newest first. */
async function readRecords(agent: DKGAgent, kaUal?: string): Promise<UnconfirmedPublish[]> {
  const found = await agent.store.query(
    `SELECT ?record WHERE { GRAPH <${GRAPH}> { ?tx <${RECORD}> ?record ; <${UAL}> ${kaUal ? `"${kaUal}"` : '?ual'} } }`,
    { source: 'agent.latePublish.records' },
  );
  if (found.type !== 'bindings') return [];
  return found.bindings
    .map((row) => JSON.parse(Buffer.from(row['record']!.split('"')[1]!, 'base64url').toString('utf8')) as UnconfirmedPublish)
    .sort((a, b) => b.signedAtMs - a.signedAtMs);
}
