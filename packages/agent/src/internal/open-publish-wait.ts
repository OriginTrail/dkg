// SPDX-License-Identifier: Apache-2.0

/**
 * New content of an asset while an earlier publish of it is open.
 *
 * Only a confirmed version counts the version number up. Content that is
 * finalized while a transaction with other content waits for the chain would
 * get the number of that transaction: other nodes would drop it once that is
 * confirmed, and it would replace the private part that is being published. So
 * it waits for the result, and then gets the number after it.
 *
 * The look is taken under the asset's lifecycle lock, right before the number
 * is given. The wait is outside: the publish needs that lock to record its
 * result.
 */

import { ASSERTION_SEAL_PREDICATES, parseDeterministicKnowledgeAssetUal, writeAnswerTimeLeftMs, type AssertionSeal } from '@origintrail-official/dkg-core';
import {
  ANY_JOB_WITH_TRANSACTION, readConfirmedGraphKnowledgeAssetMetadataEnvelope, readOpenQueuedTransactions, resolveKnowledgeAssetWorkspaceHead, swmKaWriteLockKey, withKeyedLocks,
  workspacePublicQuadsDigest, type KnowledgeAssetVmPublishRequest,
} from '@origintrail-official/dkg-publisher';
import { GraphManager, tryReplaceSubjectAtomically, type Quad, type TripleStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { setTimeout as delay } from 'node:timers/promises';
import type { DKGAgent } from '../dkg-agent.js';
import { clearSharesLockKey } from './clear-shares-beside-publish.js';
import { HOLD_BACK_PENDING_MS, bareRoot, holdsBackNewContent, isPublishRunning, isTransactionAwaited, publishInProgress, readOtherPublishes } from '../late-publish-record.js';
import { recordOf, recordsInMemory, recordsPattern, type ShareGraph } from '../late-publish-store.js';
import { assetsOfRecords, recordAndSealPattern } from '../sync/own-asset-records.js';

/** The daemon answers a write within 25 s, and clients give it 30 s. What follows the wait needs the rest. */
export const openPublishWait = { timeoutMs: 20_000, answerWithinMs: 25_000, askEveryMs: 1_000 };

/** The asset that gets new content; without `merkleRoot` any open publish of it counts. */
export interface NewContent {
  readonly contextGraphId: string;
  readonly name: string;
  readonly agentAddress: string;
  readonly subGraphName?: string;
  readonly kaUal: string;
  readonly merkleRoot?: Uint8Array;
}

/** What a share gets when its draft is gone once it has the lock: another call that waited as well has shared it, or it was discarded. */
export class NoDraftLeft extends Error {}

class OtherPublishOpen extends Error {
  constructor(readonly content: NewContent) { super(`Another publish of ${content.kaUal} is open`); }
}

/** What is open for other content, without the transactions that hold nobody back any more. */
async function readOpen(agent: DKGAgent, content: NewContent, settled: ReadonlySet<string>) {
  const root = content.merkleRoot && ethers.hexlify(content.merkleRoot);
  const { isRunning, sent: kept } = await readOtherPublishes(agent, content.kaUal, root);
  if (isRunning) return { isRunning, sent: [], queued: [] };
  let sent = kept.filter(({ txHash }) => !settled.has(txHash));
  let queued = (await readRecentlyQueued(agent, content)).filter(({ merkleRoot }) => root === undefined || merkleRoot?.toLowerCase() !== root);
  if (sent.length > 0 || queued.length > 0) {
    // The asset is marked as published, and only the note of the transaction or the job is not done yet.
    const { contextGraphId, name, agentAddress, subGraphName } = content;
    const published = (await agent.assertion.history(contextGraphId, name, { agentAddress, subGraphName }))?.vmCurrentAssertion;
    const isOpen = (merkleRoot?: string) => !published || bareRoot(merkleRoot) !== bareRoot(published);
    sent = sent.filter(({ request }) => isOpen(request.sealMerkleRoot));
    queued = queued.filter(({ merkleRoot }) => isOpen(merkleRoot));
  }
  return { isRunning, sent, queued };
}

/** The queue finds out by itself what became of its transactions. One that was dropped can stay open there for good. */
const readRecentlyQueued = async (agent: DKGAgent, asset: Pick<NewContent, 'contextGraphId' | 'name' | 'agentAddress' | 'subGraphName'>) =>
  (await readOpenQueuedTransactions(agent.store, asset)).filter(({ sentAtMs }) => Date.now() - sentAtMs < HOLD_BACK_PENDING_MS);

/**
 * Whether a publish of the asset, whoever its author is, runs on this node or has sent a transaction whose result is not
 * known. One that no endpoint knows after 15 minutes does not count. Throws when the store gives no answer.
 *
 * Every share asks that is to replace another one, so this takes one look at the store, and none while the publish runs.
 * It is always taken: what this process remembers says nothing about the time before its start. Only where the queue has
 * a job that can have sent a transaction, the jobs of the asset are read as well.
 */
export async function isAnyPublishOpen(agent: DKGAgent, contextGraphId: string, ual: string): Promise<boolean> {
  if (isPublishRunning(agent, ual)) return true;
  // Before the store is read: the record of a transaction can go from here into the store meanwhile.
  const inMemory = recordsInMemory(agent.store, ual);
  const found = await agent.store.query(
    `SELECT ?record ?asset ?job WHERE { { ${recordsPattern(ual)} } UNION { ${recordAndSealPattern(contextGraphId, ual)} } UNION ${ANY_JOB_WITH_TRANSACTION} }`,
    { source: 'agent.openPublish.ofAsset' },
  );
  if (found.type !== 'bindings') throw new Error(`Cannot read whether a publish of ${ual} is open`);
  const inStore = found.bindings.flatMap(({ record }) => record ? [recordOf(record)] : []);
  if ([...inMemory, ...inStore].some((record) => isTransactionAwaited(agent, record))) return true;
  if (!found.bindings.some(({ job }) => job)) return false;
  // Jobs are kept by the name of the asset.
  const assets = assetsOfRecords(contextGraphId, found.bindings.map(({ asset }) => asset), [parseDeterministicKnowledgeAssetUal(ual).agentAddress]);
  return (await Promise.all(assets.map((asset) => readRecentlyQueued(agent, asset)))).flat().length > 0;
}

/**
 * For a publish that others can tell is running, before it reads its content: a share that was checked before that is
 * written first, and one that is checked from now on waits for the result. A clear of the graph's shares ends first, too.
 */
export async function afterSharesBeingWritten(
  agent: DKGAgent, { contextGraphId, subGraphName, kaUal }: Pick<NewContent, 'contextGraphId' | 'subGraphName' | 'kaUal'>,
): Promise<void> {
  // One after the other: a share can take long, and must not hold up the other publishes of the graph.
  await withKeyedLocks(agent['writeLocks'], [swmKaWriteLockKey(contextGraphId, subGraphName, kaUal)], async () => {});
  await afterClearOfShares(agent, { contextGraphId, subGraphName });
}

/** A clear of the graph's shares that has begun ends first. One that begins from now on sees the running publish. */
export async function afterClearOfShares(agent: DKGAgent, graph: ShareGraph): Promise<void> {
  await withKeyedLocks(agent['writeLocks'], [clearSharesLockKey(graph)], async () => {});
}

/** For a queued publish, whose content was read before that: throws when that share is not here any more, or another one has taken its place since. */
export async function assertShareIsStored(agent: DKGAgent, request: KnowledgeAssetVmPublishRequest, publicQuads: readonly Quad[]): Promise<void> {
  const { contextGraphId, subGraphName, kaUal, assertionVersion, shareOperationId, privateMerkleRoot } = request;
  if (kaUal === undefined) return;
  await afterSharesBeingWritten(agent, { contextGraphId, subGraphName, kaUal });
  const head = await resolveKnowledgeAssetWorkspaceHead({ store: agent.store, graphManager: new GraphManager(agent.store), contextGraphId, kaUal, subGraphName });
  // The queue found the head with this version and this share right before, so whatever else is here came after that.
  if (head && BigInt(head.assertionVersion) === BigInt(assertionVersion!)) {
    if (head.shareOperationIds.includes(shareOperationId)) return;
    if (bareRoot(head.privateMerkleRoot) === bareRoot(privateMerkleRoot)
      && head.publicQuadsDigest === workspacePublicQuadsDigest(publicQuads.map((quad) => ({ ...quad, graph: '' })))) return;
  }
  throw Object.assign(new Error(`The share of ${kaUal} that this publish was queued for is gone: it was cleared, or a later share has taken its place. Nothing was sent.`),
    { code: 'PUBLISH_INTENT_STALE' as const });
}

type Question = { readonly answer: Promise<unknown>; keepUntilMs: number };
const questionsByAgent = new WeakMap<DKGAgent, Map<string, Question>>();

/**
 * Many can wait for the same result: they share the question that is running, and its answer until the next one is due.
 * Only an answer that `keep` accepts is shared after it has come: one that ends the wait is looked at again under the lock.
 * A question that does not end is asked anew after a while, so that it holds nobody back who comes later.
 */
function askTogether<T>(agent: DKGAgent, about: string, ask: () => Promise<T>, keep: (answer: T) => boolean): Promise<T> {
  const questions = questionsByAgent.get(agent) ?? new Map<string, Question>();
  questionsByAgent.set(agent, questions);
  const now = Date.now();
  for (const [key, { keepUntilMs }] of questions) if (keepUntilMs <= now) questions.delete(key);
  const present = questions.get(about);
  if (present) return present.answer as Promise<T>;
  const answer = ask();
  const question: Question = { answer, keepUntilMs: now + openPublishWait.askEveryMs * 5 };
  questions.set(about, question);
  // A little less than the time between two questions, so that one who waits alone gets a new answer each time.
  const end = (isKept: boolean) => { question.keepUntilMs = isKept ? now + openPublishWait.askEveryMs * 0.9 : 0; };
  void answer.then((value) => end(keep(value)), () => end(false));
  return answer;
}

const readOpenTogether = (agent: DKGAgent, content: NewContent) => {
  const { contextGraphId, name, agentAddress, subGraphName, kaUal, merkleRoot } = content;
  return askTogether(agent, JSON.stringify([contextGraphId, name, agentAddress, subGraphName, kaUal, merkleRoot && ethers.hexlify(merkleRoot)]),
    () => readOpen(agent, content, new Set()), ({ isRunning, sent, queued }) => isRunning || sent.length > 0 || queued.length > 0);
};

/** Returns once nothing is open; throws the retryable answer at `endsAt`. */
async function waitForResult(agent: DKGAgent, content: NewContent, settled: Set<string>, endsAt: number): Promise<void> {
  // The answer of a slow store or endpoint may come later than the client can wait; what the chain says is then recorded all the same.
  const inTime = <T>(answer: Promise<T>) => Promise.race([answer, delay(Math.max(0, endsAt - Date.now()), undefined, { ref: false })]);
  for (;;) {
    const open = await inTime(readOpenTogether(agent, content));
    const sent = open?.sent.filter(({ txHash }) => !settled.has(txHash)) ?? [];
    await inTime(Promise.all(sent.map(async (record) => {
      // Before anything is written: the content can be the one that a mined transaction still needs to be recorded.
      const onlyWithoutResult = content.merkleRoot === undefined;
      if (!await askTogether(agent, `${record.txHash} ${onlyWithoutResult}`,
        () => holdsBackNewContent(agent, record, onlyWithoutResult), Boolean)) settled.add(record.txHash);
    })));
    if (open && !open.isRunning && open.queued.length === 0 && sent.every(({ txHash }) => settled.has(txHash))) return;
    const left = endsAt - Date.now();
    if (left <= 0) {
      const transaction = sent.find(({ txHash }) => !settled.has(txHash))?.txHash;
      throw Object.assign(publishInProgress(content.kaUal,
        `This node is publishing an earlier version of ${content.kaUal}${transaction ? ` with transaction ${transaction}` : ''}, and the `
          + 'result is not known yet. New content gets the version after it, so it waits for that. Nothing was changed. Try again in a few seconds.'),
      { retryable: true });
    }
    await delay(Math.min(left, openPublishWait.askEveryMs));
  }
}

/** When a wait that counts from `from` ends. */
export const waitEnd = (from = Date.now()): number => {
  const { timeoutMs, answerWithinMs } = openPublishWait;
  return Date.now() + Math.max(0, Math.min(from + timeoutMs - Date.now(), (writeAnswerTimeLeftMs() ?? Infinity) - (answerWithinMs - timeoutMs)));
};

/**
 * Run `finalize`, which calls `assertFree` under the asset's lock before it writes anything. When a publish of other
 * content is open, it is run again once that has its result.
 */
export async function afterOpenPublish<T>(
  agent: DKGAgent, finalize: (assertFree: (content: NewContent) => Promise<void>) => Promise<T>,
): Promise<T> {
  const settled = new Set<string>();
  let endsAt: number | undefined;
  for (;;) {
    try {
      return await finalize(async (content) => {
        const { isRunning, sent, queued } = await readOpen(agent, content, settled);
        if (isRunning || sent.length > 0 || queued.length > 0) throw new OtherPublishOpen(content);
      });
    } catch (error) {
      if (!(error instanceof OtherPublishOpen)) throw error;
      endsAt ??= waitEnd();
      await waitForResult(agent, error.content, settled, endsAt);
    }
  }
}

/** For a caller that writes content before it finalizes: wait first, so that the retryable answer leaves the draft as it was. */
export const waitForOpenPublish = (agent: DKGAgent, content: NewContent): Promise<void> =>
  waitForResult(agent, content, new Set(), waitEnd());

/**
 * The number of a draft that was finalized before: its own, or the next one if other content was published with that
 * number since. The number is not signed, so the seal stays valid.
 */
export async function numberOfSealedDraft(store: TripleStore, contextGraphId: string, seal: AssertionSeal): Promise<string> {
  const published = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual: seal.kaUal! });
  if (published.state !== 'confirmed') return seal.assertionVersion!;
  const { assertionVersion, merkleRoot } = published.envelope;
  const isUsedUp = BigInt(assertionVersion) >= BigInt(seal.assertionVersion!) && ethers.hexlify(merkleRoot) !== ethers.hexlify(seal.merkleRoot);
  return isUsedUp ? `${BigInt(assertionVersion) + 1n}` : seal.assertionVersion!;
}

/** Give a seal another number, in one step where the store can: a seal without a number is of no use. */
export async function renumberSeal(store: TripleStore, graph: string, sealQuads: readonly Quad[], assertionVersion: string): Promise<void> {
  const quads = sealQuads.map((quad) => ({ ...quad, graph, object: quad.predicate === ASSERTION_SEAL_PREDICATES.ASSERTION_VERSION
    ? `"${assertionVersion}"^^<http://www.w3.org/2001/XMLSchema#integer>` : quad.object }));
  const { subject } = quads[0]!;
  if (await tryReplaceSubjectAtomically(store, graph, subject, quads)) return;
  await store.deleteByPattern({ graph, subject });
  await store.insert(quads);
}
