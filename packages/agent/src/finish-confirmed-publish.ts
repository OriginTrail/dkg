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
import { bareRoot } from './internal/bare-root.js';
import { packKnowledgeAssetIdFromIdentity } from './ka-identity.js';
import type { PublishedNamedKaVmLifecycleInput, PublishedNamedKaVmLifecycleWriter } from './named-ka-vm-lifecycle.js';

interface NamedAsset { contextGraphId: string; name: string; agentAddress: string; subGraphName?: string }

interface PublishHost {
  store: TripleStore; writeLocks: Map<string, Promise<void>>; stampPublishedLifecycle: PublishedNamedKaVmLifecycleWriter;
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
    if (!confirmed?.isShare || !await markAsPublished(host, asset, confirmed.version)) return false;
    // The asset is marked, so this must not fail it. What stays is dropped by the timer.
    await host.forgetTransactions(confirmed.version.publishedUal, confirmed.version.merkleRoot).catch(() => undefined);
    return true;
  });
}

/**
 * Bring the author's record up to date with a publish that another node sent, once its version is confirmed here. An
 * asset that still is what was published is marked as published. If the author has gone on with a draft or another
 * share, or has discarded it, that stays, and the record only names the version, so the next one is numbered after it.
 * When the record names another version already, or did, that happens only if the chain has this one as the current one.
 * A publish that runs on this node records its own result, and must not find the lock taken for this: the asset is left
 * to it with `leaveToPublish`, by what it runs under, for when it ends without one. A publish whose wait has ended also
 * records its result, as long as its transaction can still be mined: it has more to do than this. When it was not that
 * transaction, whoever finds out comes back here. What is kept of it stays.
 */
export async function recordPublishElsewhere(
  host: PublishHost & {
    readonly publisher: object; readonly chain: Pick<ChainAdapter, 'readKnowledgeAssetVersionSnapshot'>;
    leaveToPublish(runsUnder: string): void; isPublishOpen(kaUal: string, whenRunning: () => void): Promise<boolean>;
  }, asset: NamedAsset,
): Promise<void> {
  const key = lifecycleKey(asset);
  const isLeftToPublish = (): boolean => {
    const isRunning = isVmPublishRunning(host.publisher, key);
    if (isRunning) host.leaveToPublish(key);
    return isRunning;
  };
  if (isLeftToPublish()) return;
  await withKeyedLocks(host.writeLocks, [key], async () => {
    if (isLeftToPublish()) return;
    const record = await readRecord(host.store, asset);
    const confirmed = await readConfirmed(host.store, asset, record);
    if (!confirmed) return;
    const { publishedUal } = confirmed.version;
    if (await host.isPublishOpen(publishedUal, () => host.leaveToPublish(publishedUal))) return;
    if (confirmed.isNamed && !confirmed.isShare) return;
    if (confirmed.mayBePast && !await isNewest(host.chain, confirmed.version)) return;
    if (confirmed.isShare) await markAsPublished(host, asset, confirmed.version);
    else await host.stampPublishedLifecycle({ ...confirmed.version, besideNewerContent: true });
  });
}

/** Whoever wants to change the asset waits for its lock meanwhile. */
const CURRENT_VERSION_TIMEOUT_MS = 10_000;

/**
 * Whether the chain has this version as the current one. The record names the root of what is published, but not its
 * number, and the store can still have a version from before that. So the chain decides between two, and without its
 * answer the record stays as it is until the next sync. It takes the number and the root of one and the same view: a
 * later version can have the content of an earlier one again.
 */
async function isNewest(
  chain: Pick<ChainAdapter, 'readKnowledgeAssetVersionSnapshot'>, { packedKaId, merkleRoot, scope }: ConfirmedVersion,
): Promise<boolean> {
  if (!chain.readKnowledgeAssetVersionSnapshot) return false;
  const current = await chain.readKnowledgeAssetVersionSnapshot(packedKaId, { signal: AbortSignal.timeout(CURRENT_VERSION_TIMEOUT_MS) });
  if (!current) throw new Error('the chain did not tell which version is the current one');
  return current.rootCount === BigInt(scope.assertionVersion) && bareRoot(current.latestRoot) === bareRoot(merkleRoot);
}

/** Not while the shared copy is there: whoever clears it away comes back to the asset. */
async function markAsPublished(
  host: PublishHost, { contextGraphId, name, agentAddress, subGraphName }: NamedAsset, version: ConfirmedVersion,
): Promise<boolean> {
  const { scope } = version;
  const sharedCopy = assertSafeIri(knowledgeAssetLayerGraphUri(contextGraphId, MemoryLayer.SharedWorkingMemory, scope, subGraphName));
  const resident = await host.store.query(`ASK { GRAPH <${sharedCopy}> { ?s ?p ?o } }`, { source: 'agent.finishConfirmedPublish.sharedCopy' });
  if (resident.type !== 'boolean' || resident.value) return false;
  // First, because the marked asset is not looked at here again: its share is used up.
  await deleteByPatternWithoutCount(host.store, {
    graph: contextGraphMetaUri(contextGraphId), subject: assertionLifecycleUri(contextGraphId, agentAddress, name, subGraphName),
    predicate: SWM_SHARE_COMPLETE_PRED,
  });
  await host.stampPublishedLifecycle(version);
  return true;
}

type LifecycleRecord = Awaited<ReturnType<typeof readRecord>>;
type ConfirmedVersion = PublishedNamedKaVmLifecycleInput & {
  readonly publishedUal: string; readonly packedKaId: bigint; readonly scope: GraphKnowledgeAssetScope;
};

async function readRecord(store: TripleStore, { contextGraphId, name, agentAddress, subGraphName }: NamedAsset) {
  const { bindings, reservedUal } = await readAssertionLifecycleRecord(store, contextGraphId, agentAddress, name, subGraphName);
  const states = new Set(bindings.filter(({ p }) => p === 'http://dkg.io/ontology/state').map(({ o }) => stripLifecycleLiteral(o)));
  const published = bindings.filter(({ p }) => p === VM_CURRENT_ASSERTION_PRED).map(({ o }) => bareRoot(stripLifecycleLiteral(o)));
  return {
    reservedUal,
    /** The asset counts as shared, also when a store that takes the rows one by one stopped before it removed that state. */
    isShared: states.has('promoted') && [...states].every(state => state === 'promoted' || state === 'published'),
    isPublished: states.size === 1 && states.has('published'),
    /** The root of the published version that it names, when that is just one. */
    publishedRoot: published.length === 1 ? published[0] : undefined,
    /**
     * Whether it names another published version than the one with this root, or did: a store that takes the rows one by
     * one removes the old root before it writes the new one, and can stop between the two. The UAL is there by then.
     */
    mayNameOther: (root: string): boolean => (
      published.length > 0 ? published.some(named => named !== root) : bindings.some(({ p }) => p === 'http://dkg.io/ontology/publishedUal')
    ),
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
  /** The asset counts as shared, and its active seal commits to this very version. */
  readonly isShare: boolean;
  /** The record names this version as published, or a later one that was sealed here. */
  readonly isNamed: boolean;
  /** The record names another version as published, or did, and nothing here tells which of the two is the later one. */
  readonly mayBePast: boolean;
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
  const before = record.publishedRoot;
  // The number is that of the version that was sealed last. For an asset that counts as published this is the published
  // one. Otherwise it can be a draft that was given up, and says nothing.
  const isPast = record.isPublished && Number(record.only('assertionVersion')) > Number(scope.assertionVersion);
  return {
    version: {
      ...asset, scope, publishedUal: scope.ual, merkleRoot: root, packedKaId: packKnowledgeAssetIdFromIdentity(scope),
      priorAssertion: before && /^[0-9a-f]{64}$/.test(before) && before !== bare ? before : undefined,
    },
    isShare: record.isShared && await isActiveSeal(store, contextGraphMetaUri(contextGraphId), subject, scope, root),
    isNamed: before === bare || isPast,
    mayBePast: record.mayNameOther(bare),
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
