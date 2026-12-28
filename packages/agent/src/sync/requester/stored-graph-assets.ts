// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, contextGraphMetaUri, DEFAULT_MAX_READ_BYTES } from '@origintrail-official/dkg-core';
import { workspacePublicQuadsDigest, GRAPH_KNOWLEDGE_ASSET_STORED_ENVELOPE_PREDICATES, GRAPH_KNOWLEDGE_ASSET_REPLAY_CONTROL_PREDICATES, parseStoredGraphKnowledgeAssetMetadataEnvelope, type GraphKnowledgeAssetMetadataRead } from '@origintrail-official/dkg-publisher';
import { parseRdfLiteralTerm } from '@origintrail-official/dkg-rdf-utils';
import { assetsWhoseControlsMatchReplay } from './held-metadata-controls.js';
import { runBoundedOperation } from '../../bounded-operation.js';
import type { VerifiedContentAccess } from '../../internal/store-content-fence.js';
import type { TripleStore } from '@origintrail-official/dkg-storage';
import type { GraphScopedDescriptor } from '../durable-integrity.js';
import { verifyExactGraphContent, type ExactGraphContentVerification } from '../../exact-graph-content-verifier.js';
import { commitmentFromDescriptor, type CommittedGraphScopedDescriptor, type FinalizedVmAssetCommitment } from './finalized-vm-asset-commitment.js';

export type HeldGraphScopedAssetEvidence =
  | { readonly kind: 'confirmed'; readonly commitment: FinalizedVmAssetCommitment }
  | { readonly kind: 'integrity-only' };

/** Assets per store read: one VALUES list of exact metadata subjects. */
const HOLDINGS_READ_CHUNK = 200;
const AUTHENTICATED_SUB_GRAPH = 'http://dkg.io/ontology/authenticatedSubGraphName';

export interface HeldGraphScopedAssetsRequest<Descriptor = GraphScopedDescriptor> {
  readonly contextGraphId: string;
  readonly descriptors: readonly Descriptor[];
  /** Also take a copy that publish or finalization wrote here. Sync leaves this off and replays such a copy once. */
  readonly acceptLocalAttribution?: boolean;
  readonly signal?: AbortSignal;
}

/** Longest a check with limits goes on without finding one more asset, and longest once it knows that one is missing. */
export const HELD_CHECK_IDLE_LIMIT_MS = 30_000;
/** Longest a check with limits goes on while nothing is known to be missing. */
export const HELD_CHECK_LIMIT_MS = 60_000;
/** Content reads in a row that may fail before a check with limits leaves the rest for the next one. */
const HELD_CHECK_MAX_FAILURES = 3;

export interface HeldAssetsCheck {
  readonly held: Map<string, HeldGraphScopedAssetEvidence>;
  /** Their metadata is right, and the check ended before it could read their content: neither held nor missing. */
  readonly unchecked: ReadonlySet<string>;
  /** Assets whose content this check itself read to the end. */
  readonly contentReads: number;
  /** The rows of an asset are gone or changed although its metadata is right. */
  readonly lostContent: boolean;
}

export interface HeldAssetsCheckOptions {
  readonly chunkSize?: number;
  readonly confirmation?: 'confirmed' | 'integrity-only';
  /** Content already verified and unchanged since; what this check verifies is added. */
  readonly verified?: VerifiedContentAccess;
  /** End within the limits above and say what is left, instead of failing with the first read that doesn't end. */
  readonly limited?: boolean;
  /** With limits: end after the shorter one, also while assets are still being found. */
  readonly brief?: boolean;
}

/**
 * The assets of a verified META generation that this node already holds: a
 * graph-scoped copy (confirmed, or explicitly integrity-only in no-chain mode) at the descriptor's version, root, row counts,
 * graph and sub-graph, whose assertion graph still holds exactly the declared
 * number of public rows and hashes to the declared root, including any private
 * root commitment. Metadata and cardinality alone cannot prove a copy: a write
 * before this recovery (or a process restart) may have changed rows without
 * changing either. Read and verify one assertion at a time, bounded by its
 * declared size plus one row. Whether it is current on chain is checked next.
 */
export async function readHeldGraphScopedAssets(
  store: TripleStore,
  request: HeldGraphScopedAssetsRequest<CommittedGraphScopedDescriptor>,
  chunkSize = HOLDINGS_READ_CHUNK,
  confirmation: 'confirmed' | 'integrity-only' = 'confirmed',
): Promise<Map<string, HeldGraphScopedAssetEvidence>> {
  return (await checkHeldGraphScopedAssets(store, request, { chunkSize, confirmation })).held;
}

/**
 * {@link readHeldGraphScopedAssets} in two steps: the metadata of all assets, a few
 * reads that name what is missing or changed, then the content of the others.
 */
export async function checkHeldGraphScopedAssets(
  store: TripleStore,
  request: HeldGraphScopedAssetsRequest<CommittedGraphScopedDescriptor>,
  check: HeldAssetsCheckOptions = {},
): Promise<HeldAssetsCheck> {
  const { verified, limited = false, brief = false } = check;
  const startedAt = Date.now();
  const { eligible, confirmed } = limited
    ? await runBoundedOperation(signal => readMatchingMetadata(store, { ...request, signal }, check),
      { signal: request.signal, timeoutMs: HELD_CHECK_IDLE_LIMIT_MS, label: 'Held asset metadata check' })
    : await readMatchingMetadata(store, request, check);
  const held = new Map<string, HeldGraphScopedAssetEvidence>();
  const unchecked = new Set<string>();
  const hold = (descriptor: CommittedGraphScopedDescriptor, publicQuadsDigest: string) => {
    // Membership and cleanup authority are one result, including tentative no-chain copies.
    held.set(descriptor.ual, confirmed.has(descriptor.ual)
      ? { kind: 'confirmed', commitment: commitmentFromDescriptor(descriptor, publicQuadsDigest) }
      : { kind: 'integrity-only' });
  };
  const unread: CommittedGraphScopedDescriptor[] = [], unreadAgain: CommittedGraphScopedDescriptor[] = [];
  for (const descriptor of eligible) {
    const known = verified?.recall(request.contextGraphId, descriptor.assertionGraph, descriptor);
    if (known !== undefined) hold(descriptor, known);
    // A read that did not end must not keep the check from all assets behind it.
    else (verified?.wasUnfinished(descriptor.assertionGraph) ? unreadAgain : unread).push(descriptor);
  }
  let missing = request.descriptors.length - eligible.length;
  let lostContent = false, contentReads = 0, failures = 0, lastReadAt = Date.now();
  for (const descriptor of [...unread, ...unreadAgain]) {
    request.signal?.throwIfAborted();
    const left = Math.min(lastReadAt + HELD_CHECK_IDLE_LIMIT_MS,
      startedAt + (brief || missing > 0 ? HELD_CHECK_IDLE_LIMIT_MS : HELD_CHECK_LIMIT_MS)) - Date.now();
    if (limited && (left <= 0 || failures >= HELD_CHECK_MAX_FAILURES)) { unchecked.add(descriptor.ual); continue; }
    const read = (signal?: AbortSignal) => verifyExactGraphContent(store, {
      graphUri: descriptor.assertionGraph,
      publicTripleCount: descriptor.publicTripleCount,
      // Durable recovery permits one whole asset beyond its round budget. Each
      // accepted row fits a bounded wire response; the descriptor bounds how
      // many such rows this proof can retain. Do not inherit export defaults.
      readLimits: { maxQuadCount: descriptor.publicTripleCount,
        maxNQuadsBytes: Math.min(Number.MAX_SAFE_INTEGER, descriptor.publicTripleCount * DEFAULT_MAX_READ_BYTES) },
      privateMerkleRoot: descriptor.privateRoot,
      expectedMerkleRoot: Buffer.from(descriptor.claimedRootHex, 'hex'),
      source: 'agent.durableSync.heldAssetContent', queryOptions: { priority: 'background', signal },
    });
    let content: ExactGraphContentVerification;
    try {
      content = limited ? await runBoundedOperation(read, { signal: request.signal, timeoutMs: left, label: 'Held asset content check' })
        : await read(request.signal);
    } catch (error) {
      request.signal?.throwIfAborted();
      if (!limited) throw error;
      unchecked.add(descriptor.ual); verified?.noteUnfinished(descriptor.assertionGraph); failures += 1;
      continue;
    }
    request.signal?.throwIfAborted();
    contentReads += 1; failures = 0; lastReadAt = Date.now();
    if (content.status !== 'verified') { missing += 1; lostContent = true; continue; }
    const digest = workspacePublicQuadsDigest(content.quads);
    verified?.remember(request.contextGraphId, descriptor.assertionGraph, descriptor, digest);
    hold(descriptor, digest);
  }
  return { held, unchecked, contentReads, lostContent };
}

/** The assets whose stored metadata names exactly the wanted version, content, route and controls. */
async function readMatchingMetadata(
  store: TripleStore,
  request: HeldGraphScopedAssetsRequest<CommittedGraphScopedDescriptor>,
  { chunkSize = HOLDINGS_READ_CHUNK, confirmation = 'confirmed' }: HeldAssetsCheckOptions,
): Promise<{ eligible: CommittedGraphScopedDescriptor[]; confirmed: Set<string> }> {
  const metaGraph = assertSafeIri(contextGraphMetaUri(request.contextGraphId));
  // The publisher's stored projection is what its parser reads or refuses; the route and replay controls are ours.
  const predicates = [AUTHENTICATED_SUB_GRAPH, ...GRAPH_KNOWLEDGE_ASSET_STORED_ENVELOPE_PREDICATES, ...GRAPH_KNOWLEDGE_ASSET_REPLAY_CONTROL_PREDICATES].map((predicate) => `<${predicate}>`).join(' ');
  const options = { priority: 'background' as const, signal: request.signal };
  const eligible: CommittedGraphScopedDescriptor[] = [];
  const confirmed = new Set<string>();
  for (let start = 0; start < request.descriptors.length; start += chunkSize) {
    request.signal?.throwIfAborted();
    const chunk = request.descriptors.slice(start, start + chunkSize);
    const subjects = chunk.map((descriptor) => `<${assertSafeIri(descriptor.ual)}>`).join(' ');
    // sparql-scan-allow: R4 -- exact meta graph; subjects and predicates are bound by finite VALUES lists
    const result = await store.query(
      `SELECT ?ual ?predicate ?object WHERE { GRAPH <${metaGraph}> { VALUES ?ual { ${subjects} } VALUES ?predicate { ${predicates} } ?ual ?predicate ?object } }`,
      { ...options, source: 'agent.durableSync.heldAssets' },
    );
    if (result.type !== 'bindings') throw new Error('Held asset metadata SELECT expected a bindings result');
    const rowsBySubject = new Map<string, Array<{ predicate: string; object: string }>>();
    for (const { ual, predicate, object } of result.bindings) {
      if (ual === undefined || predicate === undefined || object === undefined) {
        throw new Error('Held asset metadata SELECT returned an incomplete binding');
      }
      const rows = rowsBySubject.get(ual) ?? [];
      rows.push({ predicate, object });
      rowsBySubject.set(ual, rows);
    }
    const matching = chunk.filter(descriptor => {
      const rows = rowsBySubject.get(descriptor.ual) ?? [];
      const stored = parseStoredGraphKnowledgeAssetMetadataEnvelope(
        rows.map(row => ({ ...row, graph: metaGraph })),
        { contextGraphId: request.contextGraphId, ual: descriptor.ual });
      if (stored.state === 'confirmed') confirmed.add(descriptor.ual);
      // Authenticated replay restores this receiver-owned route. A named copy
      // without it can be complete in storage yet invisible to scoped queries.
      const routes = rows.filter(row => row.predicate === AUTHENTICATED_SUB_GRAPH);
      const expectedRoute = stored.state === 'confirmed' ? descriptor.subGraphName : undefined;
      const routingMatches = expectedRoute === undefined ? routes.length === 0
        : routes.length === 1 && parseRdfLiteralTerm(routes[0]!.object)?.value === expectedRoute;
      return routingMatches && holdsDescriptor(descriptor, stored, confirmation);
    });
    const sameControls = await assetsWhoseControlsMatchReplay(store, metaGraph,
      new Map(matching.map(({ ual }) => [ual, rowsBySubject.get(ual) ?? []])), options, request.acceptLocalAttribution);
    eligible.push(...matching.filter(({ ual }) => sameControls.has(ual)));
  }
  return { eligible, confirmed };
}

/** The holdings reader a recovery host gives graph-owned rounds. */
export function heldGraphScopedAssetsReader(
  store: TripleStore,
  confirmation: () => 'confirmed' | 'integrity-only' = () => 'confirmed',
): (request: HeldGraphScopedAssetsRequest) => Promise<Set<string>> {
  return async (request) => new Set((await readHeldGraphScopedAssets(store, request, undefined, confirmation())).keys());
}

function holdsDescriptor(
  descriptor: CommittedGraphScopedDescriptor,
  stored: GraphKnowledgeAssetMetadataRead,
  confirmation: 'confirmed' | 'integrity-only',
): boolean {
  if (stored.state !== 'confirmed' && !(confirmation === 'integrity-only' && stored.state === 'tentative')) return false;
  const { envelope } = stored;
  return BigInt(envelope.assertionVersion) === BigInt(descriptor.assertionVersion)
    && Buffer.from(envelope.merkleRoot).toString('hex') === descriptor.claimedRootHex
    && envelope.assertionGraph === descriptor.assertionGraph
    && envelope.publicTripleCount === descriptor.publicTripleCount
    && envelope.privateTripleCount === descriptor.privateTripleCount
    && (envelope.privateMerkleRoot === undefined
      ? undefined
      : Buffer.from(envelope.privateMerkleRoot).toString('hex')) === descriptor.privateRootHex
    && envelope.subGraphName === descriptor.subGraphName;
}

