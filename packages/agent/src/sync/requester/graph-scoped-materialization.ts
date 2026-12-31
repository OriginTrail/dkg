import { prepareGraphScopedChainViewRead, validateGraphScopedChainEvidence, type GraphScopedChainEvidence, type VerifyContextGraphBinding } from './graph-scoped-chain-views.js';
import type { ExchangeChainViews } from './exchange-chain-views.js';
import { packKnowledgeAssetIdFromIdentity } from '../../ka-identity.js';
import { executeGraphScopedPublication, type GraphScopedPublicationResult, type HeldCopyPolicy } from './graph-scoped-publication.js';
import {
  parseDeterministicKnowledgeAssetUal,
} from '@origintrail-official/dkg-core';
import { withGroupedContractReads, type ChainAdapter } from '@origintrail-official/dkg-chain';
import {
  tryReplaceGraphAndSubjectAtomically,
  type AtomicAssetReplacement,
  type Quad,
  type QueryOptions,
  type TripleStore,
} from '@origintrail-official/dkg-storage';
import {
  overlayLocallyAuthenticatedGraphKnowledgeAssetMetadataV1,
  readGraphKnowledgeAssetConfirmationKindV1,
} from '@origintrail-official/dkg-publisher';
import {
  filterOversizedSyncQuads,
  type OversizeGuardHooks,
} from '../oversize-filter.js';
import { parseGraphScopedDescriptor, type GraphScopedDescriptor } from '../durable-integrity.js';
import {
  exactAssetCommitmentMatchesDescriptor,
  type ExactAssetCommitment,
} from '../exact-assets.js';

/**
 * Name the setting that grants the missing capability.
 *
 * The store refuses this write because its adapter reports no transactional
 * replacement. For an explicitly configured `sparql-http` endpoint that is the
 * `best-effort` default rather than a property of the server: the adapter
 * cannot know what is behind the URL, so the operator declares it. Without
 * this hint the failure reads as a product bug, which has cost real debugging
 * sessions on nodes whose endpoint did support the guarantee all along.
 */
const ATOMIC_REPLACE_UNSUPPORTED_MESSAGE_V1 = (capability: string): string => (
  `Graph-scoped durable sync requires ${capability} support. An explicitly `
  + 'configured sparql-http endpoint defaults to consistencyProfile '
  + '"best-effort"; set store.options.consistencyProfile to "atomic-update" '
  + '(or "atomic-readback" when the endpoint also guarantees read-after-write) '
  + 'if it provides that guarantee.'
);

const TRANSACTION_HASH = 'http://dkg.io/ontology/transactionHash';

export interface VerifiedGraphScopedAsset {
  /** Lower-case 32-byte root validated once with the descriptor. */
  readonly merkleRootHex: string;
  /** Named VM scope validated at the durable verification boundary. */
  subGraphName?: string;
  contextGraphId: string;
  ual: string;
  assertionVersion: bigint;
  assertionGraph: string;
  metaGraph: string;
  dataQuads: Quad[];
  metadataQuads: Quad[];
}

export interface AuthenticatedGraphScopedAsset {
  asset: VerifiedGraphScopedAsset;
  /** Null only for explicit no-chain development mode. */
  onChainContextGraphId: string | null;
}

export type { VerifyContextGraphBinding } from './graph-scoped-chain-views.js';

export type GraphScopedMaterializationOutcome =
  | 'applied'
  /** The store already held exactly this version's copy, so nothing was written. */
  | 'unchanged'
  | 'stale'
  | 'quarantined';

export interface ChallengePinnedGraphScopedAsset {
  readonly asset: VerifiedGraphScopedAsset;
  readonly privateRoots: readonly Uint8Array[];
}

/**
 * Authenticate historical proof material against the on-chain challenge pin
 * and the KA's current CG binding without treating it as the live assertion.
 * The caller consumes it ephemerally and never downgrades durable VM state.
 */
export async function authenticateChallengePinnedGraphScopedAsset(
  chain: ChainAdapter,
  asset: VerifiedGraphScopedAsset,
  commitment: ExactAssetCommitment,
  verifyContextGraphBinding?: VerifyContextGraphBinding,
  options: { signal?: AbortSignal } = {},
): Promise<ChallengePinnedGraphScopedAsset> {
  const descriptor = parseGraphScopedDescriptor(asset.ual, asset.metadataQuads);
  if (!exactAssetCommitmentMatchesDescriptor(commitment, descriptor)) {
    throw Object.assign(
      new Error(`Graph-scoped durable sync ${asset.ual} does not match the challenge pin`),
      { code: 'VM_CHALLENGE_COMMITMENT_MISMATCH' },
    );
  }
  if (chain.chainId === 'none' || !chain.getKAContextGraphId || !verifyContextGraphBinding) {
    throw Object.assign(
      new Error('Challenge-pinned durable sync requires chain context-graph verification'),
      { code: 'VM_CHAIN_VERIFICATION_UNSUPPORTED' },
    );
  }
  const identity = parseDeterministicKnowledgeAssetUal(asset.ual);
  if (identity.chainId !== chain.chainId) {
    throw new Error(
      `Graph-scoped durable sync UAL chain ${identity.chainId} does not match local chain ${chain.chainId}`,
    );
  }
  const kaId = packKnowledgeAssetIdFromIdentity(identity);
  const boundContextGraphId = await chain.getKAContextGraphId(kaId, {
    signal: options.signal,
  });
  if (
    boundContextGraphId <= 0n
    || !(await verifyContextGraphBinding(
      asset.contextGraphId,
      boundContextGraphId,
      options.signal,
    ))
  ) {
    throw Object.assign(
      new Error(
        `Graph-scoped durable sync ${asset.ual} challenge material has a different context graph`,
      ),
      { code: 'VM_CHAIN_CONTEXT_GRAPH_MISMATCH' },
    );
  }
  return Object.freeze({
    asset,
    privateRoots: Object.freeze(descriptor.privateRoot ? [descriptor.privateRoot] : []),
  });
}

/** Authority-owned authentication of an already content-proven descriptor. */
export async function authenticateHeldGraphScopedDescriptor(
  chain: ChainAdapter, copy: GraphScopedDescriptor, requiredBinding: string | undefined,
  verifyContextGraphBinding: VerifyContextGraphBinding, options: { signal?: AbortSignal } = {},
): Promise<GraphScopedChainEvidence> {
  const views = prepareGraphScopedChainViewRead(chain, copy.ual, {
    unsupported: 'A held graph-scoped asset check requires chain root, assertion-count, and context-graph views',
    wrongChain: () => `Held graph-scoped asset ${copy.ual} is not on local chain ${chain.chainId}`,
  }, options.signal);
  // A round checks many copies side by side: let their views share requests. What is asked about each stays the same.
  const evidence = await withGroupedContractReads(views.read);
  return validateGraphScopedChainEvidence({ ...copy, assertionVersion: BigInt(copy.assertionVersion),
    merkleRootHex: copy.claimedRootHex }, evidence, verifyContextGraphBinding, options.signal, requiredBinding);
}

/**
 * Bind the peer-verified payload to current chain truth before its structural
 * metadata can influence local assertion ordering. No-chain development keeps
 * the integrity-only behavior; production chains fail closed without the
 * required constant-size chain views. Local-id matching stays in the agent's
 * context-graph identity layer and is injected here as a focused verifier.
 */
export async function authenticateVerifiedGraphScopedAsset(
  chain: ChainAdapter,
  asset: VerifiedGraphScopedAsset,
  verifyContextGraphBinding?: VerifyContextGraphBinding,
  receivedAt = new Date(),
  options: {
    signal?: AbortSignal;
    sharedViews?: ExchangeChainViews;
    /** The peer sent another version than the chain's latest, whose root is `latestRoot`. The asset is refused. */
    onOtherRoot?: (latestRoot: string) => void;
  } = {},
): Promise<AuthenticatedGraphScopedAsset> {
  const receivedAtMs = receivedAt.getTime();
  if (!Number.isFinite(receivedAtMs)) {
    throw new Error(`Graph-scoped durable sync ${asset.ual} has an invalid local receive time`);
  }
  // The timestamp is local receive time, not peer metadata. It is safe
  // for discovery ordering and keeps graph-scoped KAs visible without trusting
  // a peer-controlled dkg:publishedAt value. No-chain mode remains explicitly
  // tentative because it has integrity verification but no chain provenance.
  if (chain.chainId === 'none') {
    return {
      asset: {
        ...asset,
        metadataQuads: overlayLocallyAuthenticatedGraphKnowledgeAssetMetadataV1(asset.metadataQuads,
          { ual: asset.ual, metaGraph: asset.metaGraph, receivedAt, subGraphName: asset.subGraphName }, { status: 'tentative' }),
      },
      onChainContextGraphId: null,
    };
  }
  const views = prepareGraphScopedChainViewRead(chain, asset.ual, {
    unsupported: 'Graph-scoped durable sync requires chain root, assertion-count, and context-graph verification',
    wrongChain: identityChainId => `Graph-scoped durable sync UAL chain ${identityChainId} does not match local chain ${chain.chainId}`,
  }, options.signal);
  const { kaId } = views;
  // What the asset claims as provenance is fixed by its own metadata, so the
  // receipt of a first publish is requested with the views instead of after
  // them. Only the request moves: this is awaited after the checks on the
  // views, so a malformed claim and a failed receipt read are still reported
  // there, and the receipt is still consulted last. A check that fails before
  // that leaves it unawaited, so its rejection is observed here.
  const provenance = resolveProvenance(chain, asset, options.signal);
  provenance.catch(() => undefined);
  const compare = async (read: Awaited<ReturnType<typeof views.read>>) => ({
    latestRoot: read.latestRoot, boundContextGraphId: read.boundContextGraphId,
    evidence: await validateGraphScopedChainEvidence(asset, read, verifyContextGraphBinding, options.signal),
  });
  // A shared answer only accepts. One that does not match may be older than the asset, so the asset's own views decide.
  const shared = options.sharedViews && await options.sharedViews.viewsFor(kaId, options.signal);
  let compared = shared && await compare(shared);
  if (compared?.evidence.kind !== 'match') compared = await compare(await views.read());
  const { boundContextGraphId, evidence } = compared;
  if (evidence.kind === 'mismatch') {
    if (evidence.code === 'VM_CHAIN_ROOT_MISMATCH' && compared.latestRoot.length === 32) {
      options.onOtherRoot?.(`0x${Buffer.from(compared.latestRoot).toString('hex')}`);
    }
    throw Object.assign(new Error(evidence.message), { code: evidence.code });
  }
  const claimed = await provenance;

  let materializedBlock: number;
  let materializedTxIndex: number;
  if (claimed.kind === 'finalized-materialization') {
    // RFC-64 finalized VM materialization deliberately has no receipt claim:
    // it is reconstructed from a pinned finalized chain snapshot. A later
    // durable-sync requester must not trust the serving peer's local
    // materializedVersion, and the requester strips that field before this
    // boundary. The independently read current root, root count, KA->CG
    // binding, and local CG name binding above fully authenticate the exact
    // current assertion. Use a neutral LOCAL ordering stamp; assertionVersion
    // remains the authoritative stale-write guard for this receiptless lane.
    materializedBlock = 0;
    materializedTxIndex = 0;
  } else if (claimed.kind === 'publish') {
    const { transactionHash } = claimed;
    // "No such publish" from the early request may only mean the endpoint had
    // not seen the publish block yet when it was asked, while the views,
    // answered after it, already reflect that block. Ask once more now, which
    // is when the receipt was always read.
    const resolved = claimed.receipt ?? await claimed.readReceipt();
    const resolvedKaId = resolved?.kaId ?? resolved?.batchId;
    if (
      !resolved
      || resolvedKaId !== kaId
      || resolved.merkleRoot === undefined
      || Buffer.from(resolved.merkleRoot).toString('hex') !== asset.merkleRootHex
      || resolved.txHash.toLowerCase() !== transactionHash.toLowerCase()
    ) {
      throw Object.assign(
        new Error(`Graph-scoped durable sync ${asset.ual} publish provenance is not chain-valid`),
        { code: 'VM_CHAIN_PROVENANCE_MISMATCH' },
      );
    }
    materializedBlock = resolved.blockNumber;
    materializedTxIndex = resolved.txIndex ?? 0;
  } else {
    const { transactionHash } = claimed;
    if (!chain.verifyKAUpdate || !chain.getLatestMerkleRootPublisher) {
      throw Object.assign(
        new Error('Graph-scoped durable sync requires receipt-backed update verification'),
        { code: 'VM_CHAIN_PROVENANCE_UNSUPPORTED' },
      );
    }
    const publisherAddress = await chain.getLatestMerkleRootPublisher(kaId, {
      signal: options.signal,
    });
    const verified = await chain.verifyKAUpdate(
      transactionHash,
      kaId,
      publisherAddress,
      { signal: options.signal },
    );
    if (
      !verified.verified
      || verified.onChainMerkleRoot === undefined
      || Buffer.from(verified.onChainMerkleRoot).toString('hex') !== asset.merkleRootHex
      || (verified.merkleRootCount !== undefined
        && verified.merkleRootCount !== asset.assertionVersion)
      || verified.blockNumber === undefined
    ) {
      throw Object.assign(
        new Error(`Graph-scoped durable sync ${asset.ual} update provenance is not chain-valid`),
        { code: 'VM_CHAIN_PROVENANCE_MISMATCH' },
      );
    }
    materializedBlock = verified.blockNumber;
    materializedTxIndex = verified.txIndex ?? 0;
  }
  if (
    !Number.isSafeInteger(materializedBlock)
    || materializedBlock < 0
    || !Number.isSafeInteger(materializedTxIndex)
    || materializedTxIndex < 0
  ) {
    throw new Error(`Graph-scoped durable sync ${asset.ual} has invalid receipt ordering data`);
  }
  return {
    asset: {
      ...asset,
      metadataQuads: overlayLocallyAuthenticatedGraphKnowledgeAssetMetadataV1(asset.metadataQuads,
        { ual: asset.ual, metaGraph: asset.metaGraph, receivedAt, subGraphName: asset.subGraphName }, {
          status: 'confirmed', materializedVersion: { blockNumber: materializedBlock, txIndex: materializedTxIndex },
          confirmation: claimed.kind === 'finalized-materialization'
            ? { kind: 'finalized-materialization' }
            : { kind: 'transaction', transactionHash: claimed.transactionHash },
        }),
    },
    onChainContextGraphId: boundContextGraphId.toString(),
  };
}

export interface GraphScopedMaterializationRequest {
  store: TripleStore;
  asset: VerifiedGraphScopedAsset;
  isCurrent?: () => boolean;
  shouldQuarantineCommitted?: () => boolean;
  /** Internal composition seam for callers that already hold this asset's shared lock. */
  lockAlreadyHeldByCaller?: boolean;
  options?: QueryOptions;
  oversizeHooks?: OversizeGuardHooks;
}

/** What the recovery of one asset did to the store. Only an applied write can have added or repaired content. */
export type GraphScopedRecoveryResult =
  | Extract<GraphScopedPublicationResult, { readonly outcome: 'applied' }>
  | { readonly outcome: Exclude<GraphScopedMaterializationOutcome, 'applied'>; readonly contentAdded: false };

/**
 * Materialize one already-verified V2 KA as the current version-independent
 * assertion graph and metadata subject. The per-KA lock and version gate make
 * retrying or racing durable pages idempotent, while exact graph replacement
 * heals replicas that were poisoned by the former insert-only path.
 */
export async function materializeVerifiedGraphScopedAsset(params: GraphScopedMaterializationRequest): Promise<GraphScopedMaterializationOutcome> {
  return (await writeVerifiedGraphScopedAsset(params, 'replace')).outcome;
}

/**
 * The same for a recovery, which may read again what this node already holds. A
 * same-version replay whose stored copy already is exactly the replacement
 * (metadata rows and assertion graph rows) is not written again: the outcome
 * is 'unchanged'. Any other copy, a poisoned one included, is still replaced.
 */
export async function recoverVerifiedGraphScopedAsset(params: GraphScopedMaterializationRequest): Promise<GraphScopedRecoveryResult> {
  return writeVerifiedGraphScopedAsset(params, 'keep-exact');
}

async function writeVerifiedGraphScopedAsset(
  params: GraphScopedMaterializationRequest, heldCopies: HeldCopyPolicy,
): Promise<GraphScopedRecoveryResult> {
  const {
    store,
    asset,
    isCurrent,
    shouldQuarantineCommitted,
    lockAlreadyHeldByCaller = false,
    options = {},
    oversizeHooks,
  } = params;
  const assertCurrent = () => {
    if (isCurrent?.() === false) {
      const error = new Error(`Graph-scoped materialization lifecycle for ${asset.ual} is no longer current`);
      error.name = 'AbortError';
      throw error;
    }
  };
  const nothingAdded = (outcome: Exclude<GraphScopedMaterializationOutcome, 'applied'>): GraphScopedRecoveryResult => ({ outcome, contentAdded: false });
  assertCurrent();
  const filtered = filterOversizedSyncQuads([
    ...asset.dataQuads,
    ...asset.metadataQuads,
  ]);
  if (filtered.dropped.length > 0) {
    oversizeHooks?.recordDrops(filtered.dropped, 'durable-sync:graph-scoped');
    return nothingAdded('quarantined');
  }

  const write = async (replacements: AtomicAssetReplacement[], commitOptions: QueryOptions, capability: string) => {
    const replacement = replacements[0]!;
    const replaced = await tryReplaceGraphAndSubjectAtomically(store, replacement.graphUri, replacement.graphQuads,
      replacement.metaGraphUri, replacement.metadataSubject, replacement.metadataQuads, commitOptions);
    if (!replaced) throw Object.assign(new Error(ATOMIC_REPLACE_UNSUPPORTED_MESSAGE_V1(capability)),
      { code: 'VM_ATOMIC_REPLACE_UNSUPPORTED' });
  };
  const result = await executeGraphScopedPublication({ store, assets: [asset], options, assertCurrent,
    shouldQuarantineCommitted, lockAlreadyHeldByCaller, requireCurrentMetadata: false, heldCopies,
    publish: (replacements, commitOptions) => write(replacements, commitOptions, 'atomic data/metadata replacement'),
    quarantine: (replacements, commitOptions) => write(replacements, commitOptions, 'atomic stale-binding quarantine'),
  });
  if (result.outcome !== 'applied') return nothingAdded(result.outcome);
  return isCurrent?.() === false ? nothingAdded('quarantined') : result;
}

type PublishReceipt = Awaited<ReturnType<NonNullable<ChainAdapter['resolvePublishByTxHash']>>>;

/** A verified asset's provenance claim and, for a first publish, the receipt it names. */
type Provenance =
  | { readonly kind: 'finalized-materialization' }
  | { readonly kind: 'update'; readonly transactionHash: string }
  | {
    readonly kind: 'publish';
    readonly transactionHash: string;
    /** What the receipt resolved to when it was requested with the views. */
    readonly receipt: PublishReceipt;
    /** The same read, again. */
    readonly readReceipt: () => Promise<PublishReceipt>;
  };

/**
 * Read what the asset's own metadata claims as its provenance and, for a
 * first publish, request the receipt that claim names. It is started before
 * the views have answered and awaited after their checks, so everything it
 * rejects with is reported where it always was: a malformed claim, a chain
 * that cannot resolve a publish, a failed receipt read. Nothing is requested
 * for any other asset.
 */
async function resolveProvenance(
  chain: ChainAdapter,
  asset: VerifiedGraphScopedAsset,
  signal: AbortSignal | undefined,
): Promise<Provenance> {
  const transactionHashes = asset.metadataQuads
    .filter((quad) => quad.predicate === TRANSACTION_HASH)
    .map((quad) => parseTransactionHashLiteral(quad.object));
  if (transactionHashes.length > 1) {
    throw Object.assign(
      new Error(
        `Graph-scoped durable sync ${asset.ual} allows at most one receipt transaction hash, `
          + `got ${transactionHashes.length}`,
      ),
      { code: 'VM_CHAIN_PROVENANCE_MISMATCH' },
    );
  }
  if (readGraphKnowledgeAssetConfirmationKindV1(asset.metadataQuads) === 'finalized-materialization') {
    if (transactionHashes.length !== 0) {
      throw Object.assign(
        new Error(
          `Graph-scoped durable sync ${asset.ual} finalized materialization must not claim a receipt`,
        ),
        { code: 'VM_CHAIN_PROVENANCE_MISMATCH' },
      );
    }
    return { kind: 'finalized-materialization' };
  }
  if (transactionHashes.length !== 1) {
    throw Object.assign(
      new Error(
        `Graph-scoped durable sync ${asset.ual} receipt-backed confirmation requires one transaction hash`,
      ),
      { code: 'VM_CHAIN_PROVENANCE_MISMATCH' },
    );
  }
  const transactionHash = transactionHashes[0]!;
  if (asset.assertionVersion !== 1n) return { kind: 'update', transactionHash };
  const { resolvePublishByTxHash } = chain;
  if (!resolvePublishByTxHash) {
    throw Object.assign(
      new Error('Graph-scoped durable sync requires receipt-backed publish verification'),
      { code: 'VM_CHAIN_PROVENANCE_UNSUPPORTED' },
    );
  }
  // Only the receipt's batch, root, hash and ordering are consumed, so the
  // adapter's unused block-header lookup for `blockTimestamp` is skipped.
  const readReceipt = () => resolvePublishByTxHash.call(chain, transactionHash, {
    signal,
    skipBlockTimestamp: true,
  });
  return { kind: 'publish', transactionHash, receipt: await readReceipt(), readReceipt };
}

function parseTransactionHashLiteral(raw: string): string {
  const lexical = parseRdfLiteral(raw) ?? raw;
  if (!/^0x[0-9a-f]{64}$/i.test(lexical)) {
    throw new Error('Graph-scoped durable sync transactionHash must be a 32-byte hex literal');
  }
  return lexical;
}

function parseRdfLiteral(raw: string): string | undefined {
  const encoded = /^("(?:\\.|[^"\\])*")/.exec(raw)?.[1];
  if (encoded === undefined) return undefined;
  try {
    return JSON.parse(encoded);
  } catch {
    return undefined;
  }
}
