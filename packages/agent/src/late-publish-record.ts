// SPDX-License-Identifier: Apache-2.0

/**
 * #2976 — a publish, the first one or an update, whose transaction is mined
 * after this node stopped waiting for it (receipt timeout, restart).
 *
 * The named publish waits for its transaction in the request. When that wait
 * ends early, the transaction can still be mined and paid for. So the node
 * keeps each signed transaction hash together with the exact publish it carries,
 * written before the send, and asks the chain about it later: on the VM
 * reconcile timer, and first of all when the user publishes the asset again.
 * Only a final, canonical receipt for the same root, author and asset id
 * records the asset as published; the queued lane's recovery does that check
 * and the writes. Where this node has no record of the asset, as a curator has
 * none of a member's, `late-chain-recorded-publish.ts` does that.
 */

import { createRpcTimeoutError, type OnChainPublishResult } from '@origintrail-official/dkg-chain';
import {
  assertionLifecycleUri, contextGraphMetaUri, createGraphKnowledgeAssetScope, createOperationContext, knowledgeAssetLayerGraphUri, MemoryLayer,
  ASYNC_PUBLISH_FOREIGN_AUTHOR_CODE, type AssertionSeal,
} from '@origintrail-official/dkg-core';
import {
  VM_CURRENT_ASSERTION_PRED, assertionLifecycleWriteLockKey, isDefinitivePreAcceptanceSendFailure,
  readConfirmedGraphKnowledgeAssetMetadataEnvelope, replaceLocallyTrustedKnowledgeAssetControlEnvelope, withKeyedLocks,
  type DKGPublisher, type KnowledgeAssetVmPublishRequest, type PhaseCallback,
} from '@origintrail-official/dkg-publisher';
import { ethers } from 'ethers';
import { setTimeout as delay } from 'node:timers/promises';
import { ConfirmedCatalogObligationErrorV1 } from './confirmed-catalog-obligation-error.js';
import { resolveConfirmedGraphScopedVm } from './confirmed-graph-scoped-vm-resolver.js';
import type { DKGAgent } from './dkg-agent.js';
import { clearSharedCopyAfterConfirmedUpdate } from './queued-publish-finalization.js';
import { isSameCall, materializeDirectUpdate, signerOf, type DirectUpdateRequest } from './late-direct-update.js';
import { isChainRecorded, recordFromChain, type ChainRecordedRequest } from './late-chain-recorded-publish.js';
import { dropFromMemory, forgetTransaction, hasUnconfirmedPublish, keepTransaction, keepTransactionInMemory, readRecords, type DescribedRequest, type ShareGraph, type UnconfirmedPublish } from './late-publish-store.js';
import { bareRoot } from './internal/bare-root.js';
import type { FinalizedAssertionVmPublishOptions } from './internal/knowledge-asset-vm-publish-request.js';
import { recoveryInput } from './internal/late-record-recovery-input.js';
import { lookAgainAfter } from './internal/left-to-own-publish.js';
import { canBeMinedByNow } from './internal/mined-by-now.js';
import type { ChainSays } from './finish-confirmed-publish.js';
import { assertPrivatePartIsHere, isPrivatePartHere } from './internal/private-part-of-record.js';
import { succeedsWithin } from './internal/succeeds-within.js';
import { lookBesideOtherWork } from './internal/published-elsewhere-queue.js';
import { recordElsewhereThenForget } from './internal/settled-publish-look.js';
import { RunningPublishes } from './running-publishes.js';

export { bareRoot, hasUnconfirmedPublish, type UnconfirmedPublish };

/** The same direct update again is a repeat for this long after a late record: its caller may not know of that. */
const ANSWER_REPEAT_MS = 24 * 60 * 60 * 1000;
/** A confirmed direct update whose content is gone holds others back for this long. */
export const HOLD_BACK_WITHOUT_CONTENT_MS = 7 * 24 * 60 * 60 * 1000;
/** A transaction that no endpoint knows for this long was dropped. */
const FORGET_UNKNOWN_AFTER_MS = 7 * 24 * 60 * 60 * 1000;
/** A pending transaction holds back a repeat for this long; after that a second one costs gas at most. */
export const HOLD_BACK_PENDING_MS = 15 * 60 * 1000;
/** An endpoint can lag: "not found" says nothing about a transaction this young. */
const HOLD_BACK_NOT_FOUND_MS = 2 * 60 * 1000;
/** The send waits this long for the record, then goes on. */
const KEEP_WAIT_MS = 5_000;
const KEEP_RETRY_DELAY_MS = 1_000;
/** The timer asks about this many transactions per turn, and about old ones only every tenth turn. */
const MAX_SETTLED_PER_TURN = 20;
const OLD_AFTER_MS = 60 * 60 * 1000;
const OLD_EVERY_TURNS = 10;
const SIGNED_TRANSACTION_PHASE = /^chain:tx(?:signed|replaced):tx-(0x[0-9a-fA-F]+)$/;

type SealedContent = Pick<AssertionSeal, 'kaUal' | 'assertionVersion' | 'merkleRoot'>;

type Settlement =
  | { readonly state: 'recorded'; readonly publish: OnChainPublishResult }
  | { readonly state: 'pending'; readonly retryAtMs: number }
  | { readonly state: 'confirmed-only'; readonly error: ConfirmedOnlyError }
  /** Confirmed, but the chain has a newer version, which this node does not hold yet: this one is never recorded. */
  | { readonly state: 'overtaken'; readonly newestRoot: string; readonly error: Error }
  /** Nothing to wait for: never mined, or a newer version has replaced this one. `isOver`: nor to ask about ever again. */
  | { readonly state: 'gone'; readonly isOver: IsOver };
type IsOver = boolean | 'replaced';

/** The transaction is confirmed, and its content is not recorded as published yet. */
type ConfirmedOnlyError = Error & { readonly confirmedOnly: true };

interface Runtime {
  /** How many of this node's own requests publish the asset right now. */
  readonly publishing: Map<string, number>;
  /** By asset: the publish that runs now, see {@link onePublishAtATime}. */
  readonly running: RunningPublishes<{
    /** The root of what it publishes, where that is known. */
    readonly root?: string;
    readonly graph?: ShareGraph; /** Retries of a refresh that waited for it. */ waited: number;
    /** Only a publish without a job has these: a second request for the same can take its result. */
    readonly shared?: { readonly content: string; readonly publisher: DKGPublisher; readonly result: Promise<unknown> };
  }>;
  /** By asset: its last confirmed direct update. `late`: it was recorded after its call had ended without a result. */
  readonly lastDirect: Map<string, { readonly request: DirectUpdateRequest; readonly publish: OnChainPublishResult; readonly atMs: number; readonly late: boolean }>;
  /**
   * The kept transactions that new content no longer waits for, by the last answer of the chain, see {@link openKeyOf}.
   * `isOver`: settled for good, and kept only until the version of another node is recorded. `isUnknown`: that, or open
   * for long enough when no endpoint knew it. A share does not wait for such a one.
   */
  readonly released: Map<string, { readonly isOver: IsOver; readonly isUnknown: boolean }>;
  storeIsEmpty: boolean;
  settling: boolean;
  turns: number;
  /** Where the last turn for old records ended; the next one goes on after it. */
  oldSeenUpToMs: number;
}
const runtimeByAgent = new WeakMap<DKGAgent, Runtime>();

function runtimeOf(agent: DKGAgent): Runtime {
  let runtime = runtimeByAgent.get(agent);
  if (!runtime) {
    runtime = { publishing: new Map(), running: new RunningPublishes(), lastDirect: new Map(), released: new Map(), storeIsEmpty: false, settling: false, turns: 0, oldSeenUpToMs: 0 };
    runtimeByAgent.set(agent, runtime);
  }
  return runtime;
}

const errorText = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** A publish that is signed again can have the hash of the earlier one, and is awaited anew. */
const openKeyOf = ({ txHash, signedAtMs }: UnconfirmedPublish): string => `${txHash} ${signedAtMs}`;
/** What a request publishes, and how: two that differ in this would pay for different publishes. */
const contentOf = (seal: SealedContent, opts?: FinalizedAssertionVmPublishOptions): string => [
  BigInt(seal.assertionVersion!), bareRoot(ethers.hexlify(seal.merkleRoot)),
  opts?.publishEpochs, opts?.pricingPolicy, opts?.publisherNodeIdentityIdOverride,
].join(' ');

/**
 * Publish an asset unless this node is publishing it already: two requests can wait for the same registration, or
 * arrive together, and each would sign a transaction. `publish` calls `claim` once it knows the content, before its
 * first step. A result there is that of the running publish of the same content with the same options, to be returned
 * as it is, also when it fails; anything else is refused for now.
 */
export async function onePublishAtATime<T>(
  agent: DKGAgent, graph: ShareGraph, opts: FinalizedAssertionVmPublishOptions | undefined,
  publish: (claim: (seal: SealedContent) => Promise<T> | undefined) => Promise<T>,
): Promise<T> {
  const { running } = runtimeOf(agent);
  const publisher = opts?.publisherOverride ?? agent.publisher;
  let claimed: string | undefined;
  const result: Promise<T> = publish((seal) => {
    const present = running.get(seal.kaUal!);
    if (!present) {
      claimed = seal.kaUal!;
      running.set(claimed, { graph, waited: 0, root: bareRoot(ethers.hexlify(seal.merkleRoot)), shared: { content: contentOf(seal, opts), publisher, result } });
      return undefined;
    }
    const other = present.shared;
    if (other?.content !== contentOf(seal, opts) || other.publisher !== publisher) throw publishInProgress(seal.kaUal!);
    return other.result as Promise<T>;
  });
  try {
    return await result;
  } finally {
    if (claimed) {
      running.delete(claimed);
      lookAgainAfter(agent, claimed);
    }
  }
}

export const runningPublishOf = (agent: DKGAgent, kaUal: string): { waited: number } | undefined => runtimeOf(agent).running.get(kaUal);
/** Run a queued publish or a direct update of an asset, unless this node publishes that asset already. */
export async function runQueuedPublish<T>(
  agent: DKGAgent, kaUal: string | undefined, publish: () => Promise<T>, { graph, merkleRoot }: { graph?: ShareGraph; merkleRoot?: string } = {},
): Promise<T> {
  if (kaUal === undefined) return publish();
  const { running } = runtimeOf(agent);
  if (running.has(kaUal)) throw publishInProgress(kaUal);
  running.set(kaUal, { graph, waited: 0, root: bareRoot(merkleRoot) });
  try {
    return await publish();
  } finally {
    running.delete(kaUal);
    lookAgainAfter(agent, kaUal);
  }
}

/**
 * Before a queued publish is prepared: a publish without a job may be running, or may have left its transaction open.
 * Once that is mined it is recorded here, and the job then finds the asset published. Throws while it is open.
 */
export async function settleBesideQueue(agent: DKGAgent, request: KnowledgeAssetVmPublishRequest): Promise<void> {
  const kaUal = request.kaUal!;
  if (runtimeOf(agent).running.has(kaUal)) throw publishInProgress(kaUal);
  if (!await hasUnconfirmedPublish(agent.store, kaUal)) return;
  try {
    await settleEarlierPublish(agent, kaUal, request.assertionVersion!, ethers.getBytes(request.sealMerkleRoot));
  } catch (error) {
    // The asset is recorded; its catalog update stays with the timer.
    if (error instanceof ConfirmedCatalogObligationErrorV1) return;
    if ((error as { code?: unknown }).code === 'PUBLISH_INTENT_STALE') throw error;
    // Also when the chain gave no answer: there is a transaction, so nothing else says that it is settled.
    throw publishInProgress(kaUal, errorText(error));
  }
}

/**
 * What this node publishes of the asset right now, or has sent without knowing what became of it, unless it has the
 * content `merkleRoot`. Reads only, also under the asset's lock.
 */
export async function readOtherPublishes(
  agent: DKGAgent, kaUal: string, merkleRoot?: string,
): Promise<{ readonly isRunning: boolean; readonly sent: readonly UnconfirmedPublish[] }> {
  const { running, storeIsEmpty, settling } = runtimeOf(agent);
  const isOther = (root?: string) => merkleRoot === undefined || bareRoot(root) !== bareRoot(merkleRoot);
  const present = running.get(kaUal);
  if (present && isOther(present.root)) return { isRunning: true, sent: [] };
  // During a timer turn the flag says nothing, see settleBeforeReplacing.
  const records = storeIsEmpty && !settling ? [] : await readRecords(agent.store, kaUal);
  return { isRunning: false, sent: records.filter(({ request }) => isOther(request.sealMerkleRoot)) };
}

/**
 * Whether this node can still record a publish of the asset by itself: one runs, or a transaction was sent that new
 * content still waits for. One that the chain wasn't asked about yet, or that is confirmed and not recorded, counts for
 * as long as a pending one can, and then only while the private part of what it published is missing here: once the
 * asset is recorded, {@link assertPrivatePartIsHere} no longer finds that out. So then `chainSays` is also asked again
 * about one that new content no longer waits for, unless a newer version has replaced it. Reads only, also under the
 * asset's lock. `whenRunning` is called while the publish that runs cannot end yet.
 */
export async function isPublishOpen(agent: DKGAgent, kaUal: string, whenRunning: () => void, chainSays: ChainSays): Promise<boolean> {
  const { released, running } = runtimeOf(agent);
  if (running.has(kaUal)) {
    whenRunning();
    return true;
  }
  const { sent } = await readOtherPublishes(agent, kaUal);
  for (const record of sent) {
    const key = openKeyOf(record);
    const release = released.get(key);
    if (!release && Date.now() - record.signedAtMs < HOLD_BACK_PENDING_MS) return true;
    // One that a newer version has replaced, or that the chain's version records, needs no private part.
    if (release?.isOver === 'replaced' || isChainRecorded(record.request) || await isPrivatePartHere(agent, record.request)) continue;
    if (!release) return true;
    if (!await chainSays(record.txHash, signal => canBeMinedByNow(agent['chain'], record.txHash, signal))) continue;
    released.set(key, { isOver: false, isUnknown: false }); // An endpoint knows it after all.
    return true;
  }
  return false;
}

export const runningPublishes = (agent: DKGAgent): Runtime['running'] => runtimeOf(agent).running;
export const isPublishRunning = (agent: DKGAgent, kaUal: string): boolean => runningPublishes(agent).has(kaUal);

/** No endpoint knew this transaction when it was last asked about, or it is settled for good. */
export const isUnknownTransaction = (agent: DKGAgent, record: UnconfirmedPublish): boolean => runtimeOf(agent).released.get(openKeyOf(record))?.isUnknown === true;

/** Whether a share of the asset has to wait for this transaction: not when nothing is to be expected of it any more. */
export const isTransactionAwaited = (agent: DKGAgent, record: UnconfirmedPublish): boolean =>
  !isUnknownTransaction(agent, record) && !holdsNobodyBack(record);

/** Ask the chain about such a transaction, and record what is confirmed: does new content still have to wait for it? Never throws. */
export async function holdsBackNewContent(agent: DKGAgent, record: UnconfirmedPublish, onlyWithoutResult = false): Promise<boolean> {
  let until = record.signedAtMs + HOLD_BACK_PENDING_MS;
  try {
    const settlement = await settle(agent, record);
    if (settlement.state === 'recorded' || settlement.state === 'gone') return false;
    if (settlement.state === 'pending') until = settlement.retryAtMs;
    else if (onlyWithoutResult) return false;
  } catch (error) {
    // The asset is recorded; its catalog update stays with the timer.
    if (error instanceof ConfirmedCatalogObligationErrorV1) return false;
  }
  return until > Date.now();
}

/** Nothing was sent for the request that gets this, and it may be made again. */
export const publishInProgress = (kaUal: string, openTransaction?: string): Error => Object.assign(
  new Error(openTransaction
    ?? `This node is publishing ${kaUal} right now. No second transaction was sent. Try again once that publish has ended.`),
  { code: 'KNOWLEDGE_ASSET_PUBLISH_IN_PROGRESS' as const });

/** Run a publish, keeping every transaction it signs until {@link forgetUnconfirmedPublishes}. */
export async function publishKeepingTransactions<T>(
  agent: DKGAgent,
  input: { contextGraphId: string; name: string; kaUal: string; assertionVersion: string | number | bigint; merkleRoot: Uint8Array; isUpdate: boolean; direct?: DirectUpdateRequest; opts?: FinalizedAssertionVmPublishOptions },
  publish: (onPhase: PhaseCallback) => Promise<T>,
): Promise<T> {
  const { contextGraphId, name, kaUal, merkleRoot, isUpdate, opts } = input;
  const { publishing } = runtimeOf(agent);
  // Read beside the publish, so that it adds no wait before the send. An update stages its content anew before it
  // signs, so there the read comes first.
  const chainRecorded = (): ChainRecordedRequest => ({
    contextGraphId, name, subGraphName: opts?.subGraphName, agentAddress: createGraphKnowledgeAssetScope(kaUal, input.assertionVersion).agentAddress,
    kaUal, assertionVersion: `${input.assertionVersion}`, sealMerkleRoot: ethers.hexlify(merkleRoot) as `0x${string}`, isUpdate, recordedFromChain: true });
  const readIntent = async (): Promise<UnconfirmedPublish['request']> => ({
    ...await (isUpdate ? readUpdateRequest(agent, input) : agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name, opts).catch((error: unknown) => {
      // This node has the share and the seal of another author, and no record of the asset.
      if ((error as { code?: unknown } | null)?.code === ASYNC_PUBLISH_FOREIGN_AUTHOR_CODE) return chainRecorded();
      throw error;
    })),
    kaUal,
  });
  const intent = readIntent().catch(() => undefined);
  if (isUpdate) await intent;
  const write = async (txHash: string, signedAtMs: number): Promise<void> => {
    // A read that failed says nothing about the next one.
    const request = await intent ?? await readIntent();
    if (bareRoot(request.sealMerkleRoot) !== bareRoot(ethers.hexlify(merkleRoot))) throw new Error('the asset has other content now');
    await keepTransaction(agent.store, { txHash, signedAtMs, request });
    runtimeOf(agent).storeIsEmpty = false;
  };
  const signed: { readonly txHash: string; written: Promise<void> }[] = [];
  const keep = async (txHash: string): Promise<void> => {
    const signedAtMs = Date.now();
    const first = write(txHash, signedAtMs);
    const entry = { txHash, written: first };
    signed.push(entry);
    if (await succeedsWithin(first, KEEP_WAIT_MS)) return;
    const keepInMemory = (request: UnconfirmedPublish['request']) => {
      keepTransactionInMemory(agent.store, { txHash, signedAtMs, request });
      runtimeOf(agent).storeIsEmpty = false;
    };
    // The send goes on now; a write that failed is tried once more beside it.
    if (!input.direct) keepInMemory(chainRecorded());
    const again = first
      .catch(async () => { await delay(KEEP_RETRY_DELAY_MS); await write(txHash, signedAtMs); })
      .then(() => dropFromMemory(agent.store, txHash))
      .catch(async (error: unknown) => {
        const known = await intent;
        const isSent = known && bareRoot(known.sealMerkleRoot) === bareRoot(ethers.hexlify(merkleRoot));
        if (isSent) keepInMemory(known);
        const isKept = isSent || !input.direct;
        agent['log'].warn(
          opts?.operationCtx ?? createOperationContext('publishFromSWM'),
          `Publish transaction ${txHash} of "${name}" is ${isKept ? 'kept in memory only' : 'not kept'}; if it is mined after this publish `
            + `stops waiting${isKept ? ' and this node has restarted' : ''}, the asset is not recorded as published: ${errorText(error)}`,
        );
      });
    entry.written = again;
    void agent['workLifetime']?.track(again);
  };
  /**
   * The queued lane's rule: a refusal for funds proves that no endpoint took the transaction, so a repeat need not
   * wait for it. In every other case, also with a speed-up or a second publish of the asset beside this one, it stays.
   */
  const forgetRefused = async (error: unknown): Promise<void> => {
    const [only, ...others] = signed;
    if (!only || others.length > 0 || !isDefinitivePreAcceptanceSendFailure(error)) return;
    if (!await succeedsWithin(only.written, KEEP_WAIT_MS) || publishing.get(kaUal) !== 1) return;
    // Two records of one hash: an earlier publish signed the same bytes, and this refusal says nothing about that one.
    const records = (await readRecords(agent.store, kaUal)).filter(({ txHash }) => txHash === only.txHash);
    if (records.length === 1) await forgetTransaction(agent.store, only.txHash);
  };
  // Only a signed transaction makes this wait: the publisher awaits that phase before it sends
  // (`createWriteAheadHook`) and calls every other one without awaiting it.
  const onPhase: PhaseCallback = (phase, status) => {
    const txHash = status === 'start' ? SIGNED_TRANSACTION_PHASE.exec(phase)?.[1] : undefined;
    return txHash ? keep(txHash).then(() => opts?.onPhase?.(phase, status)) : opts?.onPhase?.(phase, status);
  };
  publishing.set(kaUal, (publishing.get(kaUal) ?? 0) + 1);
  try {
    return await publish(onPhase);
  } catch (error) {
    // A record that cannot be removed only holds a repeat back for a while.
    await forgetRefused(error).catch(() => undefined);
    throw error;
  } finally {
    const others = publishing.get(kaUal)! - 1;
    if (others > 0) publishing.set(kaUal, others);
    else publishing.delete(kaUal);
  }
}

/**
 * What an update of the asset carries. It keeps the access of the published version, whatever the new share names; only
 * a direct update can name another one.
 */
async function readUpdateRequest(
  agent: DKGAgent,
  { contextGraphId, name, kaUal, direct, opts }: { contextGraphId: string; name: string; kaUal: string; direct?: DirectUpdateRequest; opts?: FinalizedAssertionVmPublishOptions },
): Promise<KnowledgeAssetVmPublishRequest | DirectUpdateRequest> {
  const request = direct ?? await agent.resolveFinalizedAssertionVmPublishIntent(contextGraphId, name, { ...opts, directUpdate: true });
  const scope = createGraphKnowledgeAssetScope(kaUal, request.assertionVersion!);
  const { accessPolicy, allowedPeers }: Pick<KnowledgeAssetVmPublishRequest, 'accessPolicy' | 'allowedPeers'> =
    await agent.publisher['resolveGraphScopedUpdateAccessMeta'](
      contextGraphMetaUri(contextGraphId), scope,
      { contextGraphId, subGraphName: request.subGraphName, quads: [], publisherPeerId: agent['node'].peerId.toString(),
        accessPolicy: direct?.accessPolicy, allowedPeers: direct?.allowedPeers && [...direct.allowedPeers] },
      (request.privateTripleCount ?? 0) > 0, direct ? signerOf(direct) : scope.agentAddress);
  return { ...request, accessPolicy, allowedPeers };
}

/**
 * Before a publish is sent: what became of an earlier transaction for the same
 * version of this asset. Returns its on-chain result once exactly this content
 * is recorded as published, throws while another transaction makes no sense
 * yet, and returns undefined when a publish may be sent.
 */
export async function settleEarlierPublish(
  agent: DKGAgent, kaUal: string, assertionVersion: string | number | bigint, merkleRoot: Uint8Array, direct?: DirectUpdateRequest,
): Promise<OnChainPublishResult | undefined> {
  const root = bareRoot(ethers.hexlify(merkleRoot));
  let waiting: { txHash: string; retryAtMs: number } | undefined;
  const records = await readRecords(agent.store, kaUal);
  for (const record of records) {
    const ofDirectUpdate = record.request.name === undefined;
    // A publish by name is no repeat of a direct update: that leaves the asset's lifecycle alone, so the share is still
    // open after it, also when it is confirmed in time.
    const isEdited = bareRoot(record.request.sealMerkleRoot) !== root || (direct ? !isSameCall(direct, record.request) : ofDirectUpdate);
    // A direct update names no version, and the node may have taken the one that it repeats over from the chain already,
    // also under a higher number than the one it was sent with.
    const isTakenOver = direct !== undefined && !isEdited && BigInt(record.request.assertionVersion!) < BigInt(assertionVersion);
    if (BigInt(record.request.assertionVersion!) !== BigInt(assertionVersion) && !isTakenOver) continue;
    const settlement = await settle(agent, record).catch((error: unknown) => {
      // The asset is recorded, with a catalog update that the timer goes on with: no answer to a publish of other content.
      if (isEdited && error instanceof ConfirmedCatalogObligationErrorV1) return { state: 'recorded' as const, publish: undefined };
      throw error;
    });
    if (settlement.state === 'recorded') {
      if (!isEdited) return settlement.publish;
      if (direct) {
        throw staleError(`An earlier update of ${kaUal} is published with transaction ${record.txHash} by now. `
          + 'Nothing was sent. Send this update again to publish it as the next version.');
      }
      if (ofDirectUpdate) {
        // It has taken the place of the share, and its shared copy is cleared by now.
        throw staleError(`An update of ${kaUal} that was sent with /api/update is published with transaction ${record.txHash}. `
          + 'It has replaced the share, and nothing was sent. Create the asset under its name again, '
          + (bareRoot(record.request.sealMerkleRoot) === root
            ? 'open the published content with wm/pull-from (layer "vm") and edit it' : 'write the content that it should have')
          + ', then finalize, share and publish it as the next version.');
      }
      throw staleError(`An earlier version of ${kaUal} is published with transaction ${record.txHash}, so this newer `
        + 'content is an update of it. Re-open the shared copy with wm/pull-from (layer "swm"), then finalize, share '
        + 'and publish it.');
    }
    if (settlement.state === 'overtaken') {
      // This node sent the newest version itself: its own record brings it, nobody else has to.
      if (direct && records.some(({ request }) => bareRoot(request.sealMerkleRoot) === bareRoot(settlement.newestRoot))) continue;
      throw settlement.error;
    }
    if (settlement.state === 'confirmed-only') {
      if (!isEdited) throw settlement.error;
      if (holdsNobodyBack(record)) continue;
      if (direct || ofDirectUpdate) {
        throw staleError(`${settlement.error.message}. Nothing was sent. If this answer stays, send an update with the content and `
          + 'the access settings of that transaction: that records it without a new transaction. Then send this one again.');
      }
      throw staleError(`${settlement.error.message}. The asset was edited after that transaction was signed, so this node `
        + 'may no longer hold the published content. If this answer stays, you need your own copy of that content: save '
        + 'your edits elsewhere, then wm/pull-from (layer "swm"), wm/discard, wm/write the original content, finalize, '
        + 'share and publish it. That records the asset without a new transaction. Then publish your edits as an update.');
    }
    if (settlement.state === 'pending' && settlement.retryAtMs > Math.max(Date.now(), waiting?.retryAtMs ?? 0)) {
      waiting = { txHash: record.txHash, retryAtMs: settlement.retryAtMs };
    }
  }
  if (!waiting) return undefined;
  throw createRpcTimeoutError(
    `The publish transaction ${waiting.txHash} that this node already signed for ${kaUal} is not confirmed yet. `
      + 'No second transaction was sent. The node records that version as published once the chain confirms it. '
      + `If that does not happen, publish again after ${new Date(waiting.retryAtMs).toISOString()}.`,
    { txHash: waiting.txHash },
  );
}

/**
 * Before a direct update stages its content: `done` is its result if exactly this update, with the same
 * access settings, is on the chain already. `recordStaged` is there if its transaction is confirmed and only the content
 * is missing here. The call brings that along, so it is recorded once it is staged, and nothing is sent. Throws as
 * {@link settleEarlierPublish} does.
 */
export async function settleBeforeDirectUpdate(
  agent: DKGAgent, request: DirectUpdateRequest, arrivedAtMs: number,
): Promise<{ readonly done?: OnChainPublishResult; readonly recordStaged?: () => Promise<OnChainPublishResult> }> {
  const settleEarlier = () =>
    settleEarlierPublish(agent, request.kaUal, request.assertionVersion, ethers.getBytes(request.sealMerkleRoot), request);
  try {
    const done = await settleEarlier();
    const last = runtimeOf(agent).lastDirect.get(request.kaUal);
    // The node holds the version of the last update by now, so its repeat looks like the next version. It is one if it
    // came while that update still ran, or if that one was recorded late. A late one not beside another open
    // transaction: that one can still replace what it brought.
    const isRepeat = last && BigInt(last.request.assertionVersion) + 1n === BigInt(request.assertionVersion)
      && bareRoot(last.request.sealMerkleRoot) === bareRoot(request.sealMerkleRoot) && isSameCall(request, last.request)
      && (last.late ? Date.now() - last.atMs < ANSWER_REPEAT_MS : arrivedAtMs < last.atMs);
    return { done: done ?? (isRepeat && !(last.late && await hasUnconfirmedPublish(agent.store, request.kaUal)) ? last.publish : undefined) };
  } catch (error) {
    if (!(error as Partial<ConfirmedOnlyError>).confirmedOnly) throw error;
    return {
      recordStaged: async () => {
        const recorded = await settleEarlier();
        if (!recorded) throw error;
        return recorded;
      },
    };
  }
}

/** A direct update is confirmed and written: nothing of it is open. Never throws, the timer settles what is left here. */
export async function closeDirectUpdate(agent: DKGAgent, request: DirectUpdateRequest, publish: OnChainPublishResult): Promise<void> {
  runtimeOf(agent).lastDirect.set(request.kaUal, { request, publish, atMs: Date.now(), late: false });
  try {
    await forgetUnconfirmedPublishes(agent, request.kaUal, request.sealMerkleRoot);
  } catch (error) {
    agent['log'].warn(createOperationContext('update'),
      `The record of update transaction ${publish.txHash} of ${request.kaUal} is still there: ${errorText(error)}`);
  }
}

/**
 * Before the content of an asset is replaced: what became of its open transactions. Only the content that a mined
 * transaction carries can record it, so that must still be here then. Returns whether an open transaction is recorded
 * as published now, and throws while that is open.
 */
export async function settleBeforeReplacing(agent: DKGAgent, kaUal: string): Promise<boolean> {
  const { storeIsEmpty, settling } = runtimeOf(agent);
  // During a timer turn the flag says nothing: the turn sets it before it reads.
  if (storeIsEmpty && !settling) return false;
  let open: UnconfirmedPublish | undefined;
  for (const record of await readRecords(agent.store, kaUal)) {
    const settlement = await settle(agent, record).catch((error: unknown) => {
      // The asset is recorded; its catalog update stays open, and the timer goes on with it.
      if (error instanceof ConfirmedCatalogObligationErrorV1) return { state: 'recorded' as const };
      throw error;
    });
    // Newest first: an open update still needs the content when only the version before it is recorded.
    if (settlement.state === 'recorded' && BigInt(open?.request.assertionVersion ?? 0) <= BigInt(record.request.assertionVersion!)) return true;
    if (settlement.state === 'confirmed-only' && !holdsNobodyBack(record)) throw settlement.error;
    if (settlement.state === 'pending') open ??= record;
  }
  if (!open) return false;
  throw createRpcTimeoutError(
    `The publish transaction ${open.txHash} that this node already signed for ${kaUal} is not confirmed yet, so the asset `
      + 'keeps its content for now. Try again later.',
    { txHash: open.txHash },
  );
}

/** What is missing here to record this one may never come, so after a while nothing waits for that. */
const holdsNobodyBack = ({ request, signedAtMs }: UnconfirmedPublish): boolean =>
  (request.name === undefined || isChainRecorded(request)) && Date.now() - signedAtMs > HOLD_BACK_WITHOUT_CONTENT_MS;

const staleError = (message: string): Error => Object.assign(new Error(message), { code: 'PUBLISH_INTENT_STALE' });

/** Timer turn: settle what earlier publishes, also those before a restart, left open. Never throws. */
export async function settleUnconfirmedPublishes(agent: DKGAgent, signal?: AbortSignal): Promise<void> {
  const runtime = runtimeOf(agent);
  if (runtime.settling || runtime.storeIsEmpty) return;
  runtime.settling = true;
  const ctx = createOperationContext('publishFromSWM');
  const withOld = runtime.turns++ % OLD_EVERY_TURNS === 0;
  try {
    // Set before the read: a record written meanwhile sets it back.
    runtime.storeIsEmpty = true;
    const records = await readRecords(agent.store);
    if (records.length > 0) runtime.storeIsEmpty = false;
    const kept = new Set(records.map(openKeyOf));
    for (const key of runtime.released.keys()) if (!kept.has(key)) runtime.released.delete(key);
    const due = records.reverse()
      .filter(({ signedAtMs, request }) => (withOld || Date.now() - signedAtMs < OLD_AFTER_MS)
        && !runtime.publishing.has(request.kaUal))
      .sort((a, b) => withOld ? Number(a.signedAtMs <= runtime.oldSeenUpToMs) - Number(b.signedAtMs <= runtime.oldSeenUpToMs) : 0)
      .slice(0, MAX_SETTLED_PER_TURN);
    if (withOld) runtime.oldSeenUpToMs = due.at(-1)?.signedAtMs ?? 0;
    for (const record of due) {
      if (signal?.aborted) return;
      const problem = await settle(agent, record, { signal })
        .then((settlement) => settlement.state === 'confirmed-only' ? settlement.error : undefined, (error: unknown) => error);
      if (problem) {
        agent['log'].debug(ctx, `Publish transaction ${record.txHash} is asked about again: ${errorText(problem)}`);
      }
    }
  } catch (error) {
    runtime.storeIsEmpty = false;
    agent['log'].debug(ctx, `Unconfirmed publishes are read again: ${errorText(error)}`);
  } finally {
    runtime.settling = false;
  }
}

/** The asset is recorded as published: no transaction for this content is open, replaced ones included. */
export async function forgetUnconfirmedPublishes(agent: DKGAgent, kaUal: string, merkleRoot: string): Promise<void> {
  if (runtimeOf(agent).storeIsEmpty) return;
  for (const { txHash, request } of await readRecords(agent.store, kaUal)) {
    if (bareRoot(request.sealMerkleRoot) === bareRoot(merkleRoot)) await forgetTransaction(agent.store, txHash);
  }
}

/** Once new content no longer waits for it, another one may have published the asset. The timer doesn't wait until that is recorded. */
async function settle(agent: DKGAgent, record: UnconfirmedPublish, timer?: { readonly signal?: AbortSignal }): Promise<Settlement> {
  const settlement = await settleTransaction(agent, record, timer?.signal);
  const isAwaited = settlement.state === 'pending' ? settlement.retryAtMs > Date.now() : settlement.state !== 'gone';
  const { released } = runtimeOf(agent);
  const key = openKeyOf(record);
  if (isAwaited) {
    released.delete(key);
    return settlement;
  }
  const isOver = settlement.state === 'gone' && settlement.isOver;
  released.set(key, { isOver, isUnknown: !!isOver || (settlement.state === 'gone' && Date.now() - record.signedAtMs >= HOLD_BACK_PENDING_MS) });
  const look = () => recordElsewhereThenForget(agent, record, () => !!released.get(key)?.isOver, agent['workLifetime'].signal);
  if (!timer) await look();
  // One that is still kept is settled again.
  else lookBesideOtherWork(agent, key, () => look().catch((error: unknown) => {
    agent['log'].debug(createOperationContext('publishFromSWM'), `Publish transaction ${record.txHash} is asked about again: ${errorText(error)}`);
  }));
  return settlement;
}

async function settleTransaction(agent: DKGAgent, record: UnconfirmedPublish, signal?: AbortSignal): Promise<Settlement> {
  const { txHash, signedAtMs } = record;
  let { request } = record;
  const resolution = await agent['chain'].resolvePublishTransaction?.(txHash, { signal }) ?? { status: 'not-found' as const };
  const pending = { state: 'pending', retryAtMs: signedAtMs + HOLD_BACK_PENDING_MS } as const;
  if (resolution.status === 'pending-mempool' || resolution.status === 'pending-awaiting-confirmation') return pending;
  // The adapter knows a final transaction that created no asset as "unrecognized": for an update, that is its answer.
  const isUpdate = isChainRecorded(request) ? request.isUpdate : request.name === undefined || request.vmCurrentAssertion !== undefined;
  const minedUpdate = isUpdate && resolution.status === 'unrecognized';
  if (resolution.status !== 'confirmed' && !minedUpdate) {
    if (resolution.status === 'not-found' && Date.now() - signedAtMs < HOLD_BACK_NOT_FOUND_MS) {
      return { state: 'pending', retryAtMs: signedAtMs + HOLD_BACK_NOT_FOUND_MS };
    }
    return { state: 'gone', isOver: resolution.status === 'reverted' || Date.now() - signedAtMs > FORGET_UNKNOWN_AFTER_MS };
  }
  let receipt = resolution.status === 'confirmed' ? resolution.canonicalReceipt : undefined;
  if (!receipt) {
    const canonical = await agent['chain'].resolveCanonicalFinalizationReceipt?.(txHash, { signal, includeKnowledgeAssetUpdates: isUpdate });
    if (minedUpdate && canonical?.status === 'rejected' && Date.now() >= pending.retryAtMs) {
      // The endpoint that answered has no state of that block, so it cannot prove which version the update wrote. Such
      // an answer does not move on to the next endpoint: hold nothing back for that.
      return { state: 'gone', isOver: Date.now() - signedAtMs > FORGET_UNKNOWN_AFTER_MS };
    }
    if (canonical?.status !== 'confirmed') return pending;
    receipt = canonical.receipt;
  }
  // Another update of this node that was sent beside it was mined first, so this one wrote a later version.
  if (request.name === undefined && receipt.assertionVersion !== undefined && receipt.assertionVersion > BigInt(request.assertionVersion)) {
    request = { ...request, assertionVersion: `${receipt.assertionVersion}` };
  }
  let openObligation: ConfirmedCatalogObligationErrorV1 | undefined;
  try {
    if (await isReplacedByNewerVersion(agent, request, receipt.kaId, signal)) {
      agent['log'].info(createOperationContext('publishFromSWM'),
        `Publish transaction ${txHash} is no longer kept: a newer version of ${request.kaUal} is published`);
      return { state: 'gone', isOver: 'replaced' };
    }
    if (!isChainRecorded(record.request)) await assertPrivatePartIsHere(agent, record.request);
    if (isChainRecorded(request)) {
      const isHeld = () => holdsVersion(agent, record.request, { rootCount: BigInt(record.request.assertionVersion!), latestRoot: record.request.sealMerkleRoot });
      await recordFromChain(agent, request, receipt, isHeld, signal);
    } else if (request.name === undefined) {
      await materializeDirectUpdate(agent, request, record.request.assertionVersion!, receipt, signal);
      if (!await holdsVersion(agent, request, { rootCount: BigInt(request.assertionVersion), latestRoot: request.sealMerkleRoot })) {
        throw new Error('this node does not hold the published version yet');
      }
      runtimeOf(agent).lastDirect.set(request.kaUal, { request, publish: { ...receipt, blockTimestamp: 0 }, atMs: Date.now(), late: true });
    } else {
      try {
        await agent.finalizeRecoveredQueuedKnowledgeAssetVmPublish(recoveryInput(txHash, request, receipt, signal));
      } catch (error) {
        // Only the catalog update is still open: the caller learns exactly that once the asset is recorded.
        if (!(error instanceof ConfirmedCatalogObligationErrorV1)) throw error;
        openObligation = error;
      }
      await recordAsPublished(agent, request, receipt.kaId);
    }
    if (!isChainRecorded(request)) await keepAccessSettings(agent, request);
    if (request.name === undefined) await clearSharedCopy(agent, request, record.request.assertionVersion!);
  } catch (error) {
    const newest = await agent['chain'].readKnowledgeAssetVersionSnapshot?.(receipt.kaId, { signal }).catch(() => null);
    if (newest && newest.rootCount > BigInt(request.assertionVersion!)) {
      const isHere = await holdsVersion(agent, request, newest);
      if (!isHere && Date.now() - signedAtMs > FORGET_UNKNOWN_AFTER_MS) await forgetTransaction(agent.store, txHash);
      return isHere ? { state: 'gone', isOver: 'replaced' } : { state: 'overtaken', newestRoot: newest.latestRoot, error: staleError(
        `Version ${request.assertionVersion} of ${request.kaUal} is confirmed with transaction ${txHash}, but the chain already `
          + `has version ${newest.rootCount}, which this node does not hold yet. Nothing was sent. Once the node has that version, `
          + (request.name === undefined ? 'send your content as the next one.' : 'finalize, share and publish your content as the next one.')) };
    }
    return { state: 'confirmed-only', error: Object.assign(createRpcTimeoutError(
      `Publish transaction ${txHash} for ${request.kaUal} is confirmed, but its content is not recorded as published `
        + `yet; the node tries again: ${errorText(error)}`,
      { txHash, cause: error },
    ), { confirmedOnly: true as const }) };
  }
  if (openObligation) throw openObligation;
  await forgetUnconfirmedPublishes(agent, request.kaUal, request.sealMerkleRoot);
  if (isChainRecorded(request)) await agent.recordVersionConfirmed({ contextGraphId: request.contextGraphId, ual: request.kaUal });
  // The receipt of an update names no block time, and nobody reads it from this result.
  return { state: 'recorded', publish: resolution.status === 'confirmed' ? resolution.publish : { ...receipt, blockTimestamp: 0 } };
}

/** Is a newer version than the request's recorded as published here, and does the chain have it too? */
async function isReplacedByNewerVersion(
  agent: DKGAgent, request: UnconfirmedPublish['request'], kaId: bigint, signal?: AbortSignal,
): Promise<boolean> {
  const { contextGraphId, name, subGraphName, agentAddress } = request;
  let published: string | undefined;
  if (name !== undefined) {
    const history = await agent.assertion.history(contextGraphId, name, { agentAddress, subGraphName });
    published = bareRoot(history?.vmCurrentAssertion);
    if (published === undefined || published === bareRoot(request.sealMerkleRoot)) return false;
  }
  const local = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(agent.store, { contextGraphId, ual: request.kaUal });
  if (local.state !== 'confirmed') return false;
  if (published !== undefined && bareRoot(ethers.hexlify(local.envelope.merkleRoot)) !== published) return false;
  if (BigInt(local.envelope.assertionVersion) <= BigInt(request.assertionVersion!)) return false;
  const onChain = await agent['chain'].readKnowledgeAssetVersionSnapshot?.(kaId, { signal });
  return !!onChain && await holdsVersion(agent, request, onChain);
}

/** Is the version that the chain names the one this node holds as published? */
async function holdsVersion(
  agent: DKGAgent, { contextGraphId, kaUal }: UnconfirmedPublish['request'], version: { rootCount: bigint; latestRoot: string },
): Promise<boolean> {
  const local = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(agent.store, { contextGraphId, ual: kaUal });
  return local.state === 'confirmed' && BigInt(local.envelope.assertionVersion) === version.rootCount
    && bareRoot(ethers.hexlify(local.envelope.merkleRoot)) === bareRoot(version.latestRoot);
}

/**
 * Take the shared copy of a recorded direct update away, as after one that is confirmed in time: otherwise the name of
 * an earlier share stays taken. A share with other content stays, also one with the number under which the update was
 * staged. Never throws: the version is recorded.
 */
async function clearSharedCopy(agent: DKGAgent, request: DirectUpdateRequest, stagedVersion: string): Promise<void> {
  const { contextGraphId, subGraphName, kaUal, privateMerkleRoot } = request;
  const ctx = createOperationContext('update');
  try {
    const scope = createGraphKnowledgeAssetScope(kaUal, request.assertionVersion);
    const published = await agent.store.query(`CONSTRUCT { ?s ?p ?o } WHERE { GRAPH <${
      knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.VerifiableMemory, scope, subGraphName)}> { ?s ?p ?o } }`);
    if (published.type !== 'quads') throw new Error('the published content could not be read');
    await clearSharedCopyAfterConfirmedUpdate(agent, agent.publisher, agent['log'], ctx, {
      contextGraphId, subGraphName, kaUal, assertionVersion: stagedVersion, label: kaUal,
      sharedMemoryScope: { kind: 'named-lifecycle', identity: { agentAddress: scope.agentAddress, kaNumber: BigInt(scope.kaNumber) } },
      confirmed: { publicQuads: published.quads, privateMerkleRoot: privateMerkleRoot && ethers.getBytes(privateMerkleRoot) },
    });
  } catch (error) {
    agent['log'].warn(ctx, `The shared copy of ${kaUal} is still there after its late update: ${errorText(error)}`);
  }
}

/**
 * Keep the access settings of the recorded version among the node's own, as a publish or an update in time does. They
 * come from the request that was kept with the transaction.
 */
async function keepAccessSettings(agent: DKGAgent, request: DescribedRequest): Promise<void> {
  const { kaUal, assertionVersion, sealMerkleRoot, accessPolicy, allowedPeers = [] } = request;
  const isList = accessPolicy === 'allowList' && allowedPeers.length > 0;
  // A share names the policy of its context graph when nobody chose one. A first publish with a private part does not
  // take a "public" over from it, also in time.
  const isFirst = request.name !== undefined && request.vmCurrentAssertion === undefined;
  const isPublic = accessPolicy === 'public' && !(isFirst && (request.privateTripleCount ?? 0) > 0);
  await replaceLocallyTrustedKnowledgeAssetControlEnvelope(
    agent.store, kaUal, { assertionVersion: assertionVersion!, merkleRoot: ethers.getBytes(sealMerkleRoot) },
    { accessPolicy: isList || isPublic ? accessPolicy : 'ownerOnly',
      allowedPeers: isList ? [...allowedPeers] : [], publisherPeerId: agent.peerId });
}

/**
 * Make sure the asset's lifecycle names the confirmed root as published. The
 * recovery leaves the lifecycle alone when the asset was re-opened or shared
 * again since; then only the published pointer is set beside the newer draft,
 * which is how an edited published asset looks, so its next publish is an update.
 * An update takes the place of the version it was made for, and names it as its origin.
 */
async function recordAsPublished(
  agent: DKGAgent, request: KnowledgeAssetVmPublishRequest & Pick<UnconfirmedPublish['request'], 'kaUal'>, kaId: bigint,
): Promise<void> {
  const { contextGraphId, name, subGraphName, sealMerkleRoot } = request;
  const owner = request.agentAddress!;
  const root = bareRoot(sealMerkleRoot)!;
  const prior = bareRoot(request.vmCurrentAssertion);
  const lockKey = assertionLifecycleWriteLockKey(contextGraphId, name, owner, subGraphName);
  const shareIsUsedUp = await withKeyedLocks(agent['writeLocks'], [lockKey], async () => {
    const history = await agent.assertion.history(contextGraphId, name, { agentAddress: owner, subGraphName });
    if (!history) throw new Error('this node has no lifecycle record of the asset');
    const [draft, shared, published] = [history.wmCurrentAssertion, history.swmCurrentAssertion, history.vmCurrentAssertion]
      .map(bareRoot);
    const identity = { contextGraphId, name, subGraphName, agentAddress: history.agentAddress };
    const stamp = () => agent['publishedNamedKaVmLifecycleWriter']({
      ...identity, publishedUal: request.kaUal, merkleRoot: root, packedKaId: kaId, priorAssertion: prior });
    if (published === prior) {
      const copy = await resolveConfirmedGraphScopedVm(agent.store, {
        contextGraphId, ual: request.kaUal, assertionVersion: BigInt(request.assertionVersion!),
        merkleRoot: ethers.getBytes(sealMerkleRoot), kaId, batchId: kaId, subGraphName,
      });
      if (copy.status !== 'verified') throw new Error('this node does not hold a verified copy of the published version');
      await assertPrivatePartIsHere(agent, request);
      if (history.state === 'promoted' && shared === root && (draft ?? root) === root) {
        await stamp();
      } else {
        await agent._stampPointer(assertionLifecycleUri(contextGraphId, history.agentAddress, name, subGraphName),
          VM_CURRENT_ASSERTION_PRED, root, contextGraphMetaUri(contextGraphId));
      }
    } else if (published !== root) {
      throw new Error('the asset is recorded with another published version');
    } else if (prior !== undefined && history.state === 'published' && (draft ?? root) === root) {
      // The recovery names the new version only.
      await stamp();
    }
    return (shared ?? root) === root;
  });
  // As after a publish in time. A share of newer content stays. Outside the lock, which this takes itself.
  if (shareIsUsedUp) await agent.publisher.clearSwmShareComplete(contextGraphId, name, owner, subGraphName);
}
