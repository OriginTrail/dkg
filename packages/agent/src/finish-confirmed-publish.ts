// SPDX-License-Identifier: Apache-2.0
import { ethers } from 'ethers';
import type { ChainAdapter } from '@origintrail-official/dkg-chain';
import {
  GRAPH_KA_CONTENT_SCOPE_VERSION, MemoryLayer, assertSafeIri, assertionLifecycleUri, contextGraphAssertionUri, contextGraphMetaUri,
  createGraphKnowledgeAssetScope, knowledgeAssetLayerGraphUri, parseAssertionSealQuads, type AssertionSeal, type GraphKnowledgeAssetScope,
} from '@origintrail-official/dkg-core';
import {
  SWM_SHARE_COMPLETE_PRED, VM_CURRENT_ASSERTION_PRED, assertionLifecycleWriteLockKey, isVmPublishRunning, readAssertionLifecycleRecord,
  readConfirmedGraphKnowledgeAssetMetadataEnvelope, withKeyedLocks,
} from '@origintrail-official/dkg-publisher';
import { deleteByPatternWithoutCount, type TripleStore } from '@origintrail-official/dkg-storage';
import { stripLifecycleLiteral } from './assertion-finalize-lifecycle.js';
import { untilOperationAborted } from './bounded-operation.js';
import { bareRoot } from './internal/bare-root.js';
import { packKnowledgeAssetIdFromIdentity } from './ka-identity.js';
import type { PublishedNamedKaVmLifecycleInput, PublishedNamedKaVmLifecycleWriter } from './named-ka-vm-lifecycle.js';
import { isClaimedTwice } from './sync/own-asset-records.js';

interface NamedAsset { contextGraphId: string; name: string; agentAddress: string; subGraphName?: string }

interface PublishHost {
  store: TripleStore; writeLocks: Map<string, Promise<void>>; stampPublishedLifecycle: PublishedNamedKaVmLifecycleWriter;
}

/** What the chain has answered, or undefined once that no longer counts, because someone else has learned more since. */
type ChainAnswer = () => boolean | undefined;
type AskChain = (signal: AbortSignal) => Promise<ChainAnswer>;
/** What the chain answers to `ask`. `about` tells the questions apart: the same one is asked again only when its answer no longer counts. */
export type ChainSays = (about: string, ask: AskChain) => Promise<boolean>;

interface ElsewhereHost extends PublishHost {
  readonly publisher: object; readonly chain: Pick<ChainAdapter, 'readKnowledgeAssetVersionSnapshot'>;
  leaveToPublish(runsUnder: string): void; ownAuthors(): Iterable<string | undefined>;
  isPublishOpen(kaUal: string, whenRunning: () => void, chainSays: ChainSays): Promise<boolean>;
  /** The result says whether nobody has found a transaction of this node for the asset open or mined since. */
  watchTransactions(kaUal: string): () => boolean;
  /** Ends a question to the chain, because the node stops. The asset stays as it is then. */
  readonly signal: AbortSignal;
}

/** Who settles a transaction waits for the answer to each question. */
const CHAIN_ANSWER_TIMEOUT_MS = 10_000;

/** Leaves the lock of the asset with a question for the chain. */
class ChainQuestion extends Error {
  constructor(readonly about: string, readonly ask: AskChain) { super(`the chain was not asked about ${about}`); }
}

const lifecycleKey = ({ contextGraphId, name, agentAddress, subGraphName }: NamedAsset) =>
  assertionLifecycleWriteLockKey(contextGraphId, name, agentAddress, subGraphName);

/**
 * Run the last step of a publish that the chain confirmed, when the node stopped before it or its store was too busy:
 * mark the asset as published. Returns whether it did. Otherwise nothing is written. `forgetTransactions` drops what the
 * node keeps about transactions for this content: none is open any more.
 */
export async function finishConfirmedPublish(
  host: PublishHost & { forgetTransactions(kaUal: string, merkleRoot: string): Promise<void> }, asset: NamedAsset,
): Promise<boolean> {
  return withKeyedLocks(host.writeLocks, [lifecycleKey(asset)], async () => {
    const record = await readRecord(host.store, asset);
    if (!record.isShared) return false;
    const confirmed = await readConfirmed(host.store, asset, record);
    if (confirmed?.action !== 'finishShare' || await isSharedCopyHere(host.store, asset, confirmed.version)) return false;
    await markAsPublished(host, asset, confirmed.version);
    // The asset is marked, so this must not fail it. What stays is dropped by the timer.
    await host.forgetTransactions(confirmed.version.publishedUal, confirmed.version.merkleRoot).catch(() => undefined);
    return true;
  });
}

/**
 * Bring the author's record up to date with a publish that another node sent, once its version is confirmed here. An
 * asset that still is what was published is marked as published. If the author has gone on with a draft or another
 * share, or has discarded it, that stays, and the record only names the version, so the next one is numbered after it.
 * All that happens only if the chain has this version as the current one, and no other own asset claims it as well.
 * A publish that runs on this node records its own result, and must not find the lock taken for this: the asset is left
 * to it with `leaveToPublish`, by what it runs under, for when it ends without one. A publish whose wait has ended also
 * records its result, as long as its transaction can still be mined: it has more to do than this. When it was not that
 * transaction, whoever finds out comes back here. What is kept of it stays.
 *
 * The chain is asked without the lock. Its answer can take long, and meanwhile the author can change the asset, and a
 * publish that begins only now can record its result. So all is looked at anew once the answer is there. A publish that
 * begins after the last look, while this has the lock, did not send this version: it was here before. Its result waits
 * for the lock, and so comes after this.
 *
 * Returns `false` when there is something to record, and that is left to a publish that runs: until somebody has looked
 * again, it is not done. When no version is confirmed here, whoever brings one comes to the asset by itself.
 */
export async function recordPublishElsewhere(host: ElsewhereHost, asset: NamedAsset): Promise<boolean> {
  const key = lifecycleKey(asset);
  const isLeftToPublish = (): boolean => {
    const isRunning = isVmPublishRunning(host.publisher, key);
    if (isRunning) host.leaveToPublish(key);
    return isRunning;
  };
  const answers = new Map<string, ChainAnswer>();
  const chainSays: ChainSays = async (about, ask) => {
    const answer = answers.get(about)?.();
    if (answer === undefined) throw new ChainQuestion(about, ask);
    return answer;
  };
  while (!isLeftToPublish()) {
    try {
      return await withKeyedLocks(host.writeLocks, [key], async () => !isLeftToPublish() && await recordConfirmed(host, asset, chainSays));
    } catch (error) {
      if (!(error instanceof ChainQuestion)) throw error;
      const limit = AbortSignal.any([host.signal, AbortSignal.timeout(CHAIN_ANSWER_TIMEOUT_MS)]);
      // Once that is over, the adapter may go on, or say something. Nobody waits for that, and it is no answer.
      answers.set(error.about, await untilOperationAborted(error.ask(limit), limit));
    }
  }
  const confirmed = await readConfirmed(host.store, asset, await readRecord(host.store, asset));
  return (confirmed?.action ?? 'none') === 'none';
}

/** Under the asset's lock. Writes nothing before the last question is answered. `false` as for {@link recordPublishElsewhere}. */
async function recordConfirmed(host: ElsewhereHost, asset: NamedAsset, chainSays: ChainSays): Promise<boolean> {
  const record = await readRecord(host.store, asset);
  const confirmed = await readConfirmed(host.store, asset, record);
  if (!confirmed) return true;
  const { version, action } = confirmed;
  // An answer says nothing about a version that came here after the question, nor about one that the record has named since.
  const asOf = `${version.publishedUal}/${version.scope.assertionVersion}, ${version.merkleRoot}, after ${record.publishedRoots.join()}`;
  const ofVersion: ChainSays = (about, ask) => chainSays(`${about} of ${asOf}`, ask);
  const isCurrent = () => ofVersion('current version', async signal => {
    const isIt = await isNewest(host.chain, version, signal);
    return () => isIt;
  });
  // In this order: a transaction that isn't mined once the chain has the version did not bring it.
  const isMined: ChainSays = async (txHash, ask) => await isCurrent() && await ofVersion(txHash, ask);
  let isLeft = false;
  const whenRunning = () => { host.leaveToPublish(version.publishedUal); isLeft = true; };
  const noneFoundSince = host.watchTransactions(version.publishedUal);
  if (await host.isPublishOpen(version.publishedUal, whenRunning, isMined)) return !isLeft || action === 'none';
  if (action === 'none' || await isClaimedTwice(host.store, asset.contextGraphId, record.reservedUal!, host.ownAuthors)) return true;
  if (!await isCurrent()) return true;
  if (action === 'finishShare' && await isSharedCopyHere(host.store, asset, version)) return true;
  // The store was asked since the look at the transactions, and the timer can have found one mined meanwhile: look again.
  if (!noneFoundSince()) return recordConfirmed(host, asset, chainSays);
  if (action === 'finishShare') await markAsPublished(host, asset, version);
  else await host.stampPublishedLifecycle({ ...version, besideNewerContent: true });
  return true;
}

/**
 * Whether the chain has this version as the current one. The store can still have a version from before the one that the
 * record names, and the record names only its root, not its number. When it names none, that is no proof that there was
 * none before: a write that replaces the old root by the new one can stop between the two. So the chain decides. It takes
 * the number and the root of one and the same view: a later version can have the content of an earlier one again.
 *
 * Without an answer this throws, and the record stays as it is until the chain is asked again, by the next sync or the
 * timer. That is so too when the adapter cannot give one, and when the view does not have the version, because its
 * endpoint is behind or on another fork: the version was confirmed here. Only a view with a later version says "no".
 */
async function isNewest(
  chain: Pick<ChainAdapter, 'readKnowledgeAssetVersionSnapshot'>, { packedKaId, merkleRoot, scope }: ConfirmedVersion, signal: AbortSignal,
): Promise<boolean> {
  if (!chain.readKnowledgeAssetVersionSnapshot) throw new Error('the chain adapter of this node cannot tell which version is the current one');
  const current = await chain.readKnowledgeAssetVersionSnapshot(packedKaId, { signal });
  if (!current) throw new Error('the chain did not tell which version is the current one');
  const version = BigInt(scope.assertionVersion);
  if (current.rootCount > version) return false;
  if (current.rootCount < version || bareRoot(current.latestRoot) !== bareRoot(merkleRoot)) {
    throw new Error(`the chain does not have version ${version} with this content yet`);
  }
  return true;
}

/** The asset is not marked as published until it is gone: whoever clears it away comes back to the asset. */
async function isSharedCopyHere(store: TripleStore, { contextGraphId, subGraphName }: NamedAsset, { scope }: ConfirmedVersion): Promise<boolean> {
  const sharedCopy = assertSafeIri(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, scope, subGraphName));
  const resident = await store.query(`ASK { GRAPH <${sharedCopy}> { ?s ?p ?o } }`, { source: 'agent.finishConfirmedPublish.sharedCopy' });
  return resident.type !== 'boolean' || resident.value;
}

async function markAsPublished(
  host: PublishHost, { contextGraphId, name, agentAddress, subGraphName }: NamedAsset, version: ConfirmedVersion,
): Promise<void> {
  // First, because the marked asset is not looked at here again: its share is used up.
  await deleteByPatternWithoutCount(host.store, {
    graph: contextGraphMetaUri(contextGraphId), subject: assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName),
    predicate: SWM_SHARE_COMPLETE_PRED,
  });
  await host.stampPublishedLifecycle(version);
}

type LifecycleRecord = Awaited<ReturnType<typeof readRecord>>;
type ConfirmedVersion = PublishedNamedKaVmLifecycleInput & {
  readonly publishedUal: string; readonly packedKaId: bigint; readonly scope: GraphKnowledgeAssetScope;
};

async function readRecord(store: TripleStore, { contextGraphId, name, agentAddress, subGraphName }: NamedAsset) {
  const { bindings, reservedUal } = await readAssertionLifecycleRecord(store, contextGraphId, agentAddress, name, subGraphName);
  const states = new Set(bindings.filter(({ p }) => p === 'http://dkg.io/ontology/state').map(({ o }) => stripLifecycleLiteral(o)));
  const publishedRoots = bindings.filter(({ p }) => p === VM_CURRENT_ASSERTION_PRED).map(({ o }) => bareRoot(stripLifecycleLiteral(o)));
  return {
    reservedUal,
    /** The asset counts as shared, also when a store that takes the rows one by one stopped before it removed that state. */
    isShared: states.has('promoted') && [...states].every(state => state === 'promoted' || state === 'published'),
    isPublished: states.size === 1 && states.has('published'),
    /** What it names as published: one version, or none. */
    publishedRoots,
    /** The value of a field that has just one. */
    only: (field: string): string | undefined => {
      const rows = bindings.filter(row => row.p === `http://dkg.io/ontology/${field}`);
      return rows.length === 1 ? stripLifecycleLiteral(rows[0]!.o) : undefined;
    },
  };
}

/**
 * The version of the asset that is confirmed here. The confirmed record is written only after the confirmation, so this
 * version is the published one.
 */
async function readConfirmed(store: TripleStore, asset: NamedAsset, record: LifecycleRecord): Promise<{
  readonly version: ConfirmedVersion;
  /** What there is left to do for the record, if the version is the current one. */
  readonly action:
    /** The asset counts as shared, and its active seal commits to this very version: mark it as published. */
    | 'finishShare'
    /**
     * Nothing. The record names this version as published, or a later one that was sealed here. Or the author has since
     * shared under a higher number, and a publish of that share may be queued against what the record names now: a direct
     * update leaves the record as it was.
     */
    | 'none'
    /** Name this version, beside whatever else the author has now. */
    | 'nameVersion';
} | undefined> {
  const { contextGraphId, name, agentAddress, subGraphName } = asset;
  const { reservedUal } = record;
  if (!reservedUal) return undefined;
  const subject = assertSafeIri(contextGraphAssertionUri(contextGraphId, agentAddress, name, subGraphName));
  const confirmed = await readConfirmedGraphKnowledgeAssetMetadataEnvelope(store, { contextGraphId, ual: reservedUal });
  if (confirmed.state !== 'confirmed' || confirmed.envelope.subGraphName !== subGraphName) return undefined;
  const root = ethers.hexlify(confirmed.envelope.merkleRoot);
  const scope = createGraphKnowledgeAssetScope(reservedUal, confirmed.envelope.assertionVersion);

  const bare = bareRoot(root)!;
  const { publishedRoots } = record;
  const before = publishedRoots.length === 1 ? publishedRoots[0] : undefined;
  // The number is that of the version that was sealed last. For an asset that counts as published this is the published
  // one, and for one that counts as shared it is the share. Otherwise it can be a draft that was given up, and says nothing.
  const isPast = Number(record.only('assertionVersion')) > Number(scope.assertionVersion)
    && (record.isPublished || (record.isShared && before !== undefined));
  // The share goes first: its root can be on record already, after a write that stopped before the state.
  const isShare = record.isShared && await isActiveSeal(store, contextGraphMetaUri(contextGraphId), subject, scope, root);
  return {
    version: {
      ...asset, scope, publishedUal: scope.ual, merkleRoot: root, packedKaId: packKnowledgeAssetIdFromIdentity(scope),
      priorAssertion: before && /^[0-9a-f]{64}$/.test(before) && before !== bare ? before : undefined,
    },
    action: isShare ? 'finishShare' : before === bare || isPast ? 'none' : 'nameVersion',
  };
}

async function isActiveSeal(store: TripleStore, graph: string, subject: string, scope: GraphKnowledgeAssetScope, root: string): Promise<boolean> {
  const sealRows = await store.query(
    `CONSTRUCT { <${subject}> ?p ?o } WHERE { GRAPH <${assertSafeIri(graph)}> { <${subject}> ?p ?o } }`,
    { source: 'agent.finishConfirmedPublish.seal' },
  );
  let seal: AssertionSeal | undefined | null;
  try {
    seal = parseAssertionSealQuads(sealRows.type === 'quads' ? sealRows.quads : [], subject);
  } catch { /* A seal that cannot be read proves nothing. */ }
  return seal?.contentScopeVersion === GRAPH_KA_CONTENT_SCOPE_VERSION && seal.kaUal === scope.ual
    && seal.assertionVersion !== undefined && String(seal.assertionVersion) === String(scope.assertionVersion)
    && ethers.hexlify(seal.merkleRoot) === root;
}
