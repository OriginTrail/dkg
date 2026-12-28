// SPDX-License-Identifier: Apache-2.0
import { assertSafeIri, createGraphKnowledgeAssetScope, type GraphKnowledgeAssetScope } from '@origintrail-official/dkg-core';
import { LOCAL_TRUSTED_KA_CONTROLS_GRAPH, deleteByPatternWithoutCount, type PrivateContentStore, type TripleStore } from '@origintrail-official/dkg-storage';
import type { AccessPolicy } from './access-handler.js';
import { rdfLiteralLexicalValue } from './graph-metadata-envelope.js';
import { inheritedAccessPolicy, storedPrivateContent } from './inherited-access-policy.js';
import {
  readLocalControlEntry,
  readLocalControls,
  replaceLocalControls,
  type LocallyTrustedKnowledgeAssetControlEnvelope,
} from './metadata.js';

const DKG = 'http://dkg.io/ontology/';

/** Who may read private content. */
export type PrivateContentAccess = LocallyTrustedKnowledgeAssetControlEnvelope;

/** One version of a Knowledge Asset in the context graph that this node stores it for. */
export interface PrivateContentVersion {
  readonly contextGraphId: string;
  readonly scope: GraphKnowledgeAssetScope;
  readonly subGraphName?: string;
}

/** A Knowledge Asset, whichever version. */
export interface PrivateContentAsset extends Omit<PrivateContentVersion, 'scope'> {
  readonly ual: string;
}

/** Whether a new version takes nothing over from the version before, given the authors that the asset's metadata names. */
export type StartsAnew = (authors: readonly string[]) => Promise<boolean>;

/** What a caller names. Everything left out is worked out. */
export interface NamedAccess {
  readonly accessPolicy?: AccessPolicy;
  readonly publisherPeerId?: string;
  readonly allowedPeers?: readonly string[];
}

/**
 * Who may read the private part of a Knowledge Asset version, as this node recorded it when it shared, published or
 * updated the version.
 *
 * The access policy in an asset's metadata describes the asset as a whole, including how its public part travels.
 * Requests for the private part follow this record instead. It is in the node's own settings graph, under the name of
 * the graph that holds the private part, so each version has its own.
 */
export class PrivateContentAccessRecords {
  constructor(
    private readonly store: TripleStore,
    private readonly privateStore: PrivateContentStore,
  ) {}

  /** Record the access of a version in place of an earlier record. Belongs before the write that makes it available. */
  async record(version: PrivateContentVersion, access: PrivateContentAccess): Promise<void> {
    await replaceLocalControls(this.store, this.subject(version), access, {
      source: 'publisher.privateContentAccess.record',
    });
  }

  /** Remove the record of a version that gets other content: the share of that content names its access anew. */
  async forget(version: PrivateContentVersion): Promise<void> {
    await deleteByPatternWithoutCount(this.store, { graph: LOCAL_TRUSTED_KA_CONTROLS_GRAPH, subject: this.subject(version) });
  }

  /**
   * Record the access of a version that is shared: what the caller of the share names, else what `resolve` finds.
   *
   * The policy that a share takes over from its context graph is not a named one. It says how the draft travels.
   */
  async recordShare(
    version: PrivateContentVersion, metaGraph: string, named: NamedAccess, startsAnew?: StartsAnew,
  ): Promise<void> {
    const { contextGraphId, scope: { ual }, subGraphName } = version;
    const access = await this.resolve({ contextGraphId, ual, subGraphName }, metaGraph, true, named, startsAnew);
    await this.record(version, access.accessPolicy === 'allowList' && access.allowedPeers.length === 0
      ? { ...access, accessPolicy: 'ownerOnly' }
      : access);
  }

  /**
   * The same for a version that was shared before, when the caller names no access now: what was recorded then stays.
   *
   * A share by an earlier release has no record, only the policy it was announced with. A "public" among those can be
   * the one of the context graph, so it does not count as named.
   */
  async keepShare(
    version: PrivateContentVersion, metaGraph: string, announced: NamedAccess, startsAnew?: StartsAnew,
  ): Promise<void> {
    if (await this.read(version)) return;
    await this.recordShare(version, metaGraph, announced.accessPolicy === 'public'
      ? { publisherPeerId: announced.publisherPeerId }
      : announced, startsAnew);
  }

  /** Whether this node holds the private part of a version. Only the node that wrote the content does. */
  async holds(version: PrivateContentVersion): Promise<boolean> {
    return this.store.hasGraph(this.subject(version), { source: 'publisher.privateContentAccess.holds' });
  }

  /**
   * The recorded access of a version, or undefined if there is none: then nobody has access.
   *
   * @param metaGraph The graph with the asset's metadata, for a published version. Releases before this record kept
   * the access of a published version under its content root, which is read from there.
   */
  async read(version: PrivateContentVersion, metaGraph?: string): Promise<PrivateContentAccess | undefined> {
    const options = { source: 'publisher.privateContentAccess.read' };
    const recorded = await readLocalControls(this.store, this.subject(version), options);
    if (recorded || metaGraph === undefined) return recorded;
    const { ual, assertionVersion } = version.scope;
    const stored = await this.store.query(
      `SELECT DISTINCT ?root WHERE { GRAPH <${assertSafeIri(metaGraph)}> { <${assertSafeIri(ual)}> <${DKG}merkleRoot> ?root } } LIMIT 2`,
      options,
    );
    const [row, conflicting] = stored.type === 'bindings' ? stored.bindings : [];
    const root = lexical(row?.['root'])?.replace(/^0x/i, '');
    if (conflicting || !root || !/^[0-9a-f]{64}$/i.test(root)) return undefined;
    return readLocalControlEntry(this.store, ual, assertionVersion, root, options);
  }

  /**
   * The access of a new version, field by field: what the caller names, else what the version before it has, else the
   * default for its content (`inheritedAccessPolicy` has the exact rule for the policy).
   *
   * The version before is read from this node's own record first and from the asset's metadata second. A "public" that
   * only the metadata has is not passed on to private content. Conflicting or invalid stored policies (an interrupted
   * write) fail closed to 'ownerOnly'. An owner that is neither named nor stored without doubt is 'unknown'.
   */
  async resolve(
    asset: PrivateContentAsset,
    metaGraph: string,
    hasPrivateContent: boolean,
    named: NamedAccess,
    startsAnew: StartsAnew = async () => false,
  ): Promise<PrivateContentAccess> {
    const { ual, contextGraphId, subGraphName } = asset;
    const safeUal = assertSafeIri(ual);
    const existing = await this.store.query(
      `SELECT ?policy ?privateCount ?peer ?allowed ?version ?author WHERE { GRAPH <${assertSafeIri(metaGraph)}> {
        { <${safeUal}> <${DKG}accessPolicy> ?policy }
        UNION { <${safeUal}> <${DKG}privateTripleCount> ?privateCount }
        UNION { <${safeUal}> <${DKG}publisherPeerId> ?peer }
        UNION { <${safeUal}> <${DKG}allowedPeer> ?allowed }
        UNION { <${safeUal}> <${DKG}assertionVersion> ?version }
        UNION { <${safeUal}> <http://www.w3.org/ns/prov#wasAttributedTo> ?author }
      } }`,
      { source: 'publisher.privateContentAccess.resolve' },
    );
    const recorded = existing.type === 'bindings' ? existing.bindings : [];
    const authors = recorded.flatMap((row) => /^did:dkg:agent:(0x[0-9a-f]{40})$/i.exec(row['author'] ?? '')?.[1] ?? []);
    const rows = recorded.length > 0 && await startsAnew(authors) ? [] : recorded;
    const stored = (name: string): string[] => [...new Set(
      rows
        .map((row) => lexical(row[name]))
        .filter((value): value is string => Boolean(value)),
    )];
    const [previous, otherPrevious] = stored('version');
    // A record under the number of a version without a private part belongs to other content, which was not published.
    const counts = stored('privateCount');
    const hadPrivatePart = counts.length === 0 || counts.some((count) => Number(count) !== 0);
    const own = hadPrivatePart && previous && !otherPrevious && /^[1-9]\d*$/.test(previous)
      ? await this.read({ contextGraphId, scope: createGraphKnowledgeAssetScope(ual, previous), subGraphName }, metaGraph)
      : undefined;

    const policies = stored('policy');
    const storedPolicy = policies.length === 1 && isAccessPolicy(policies[0]) ? policies[0]
      : policies.length > 0 ? 'ownerOnly' : undefined;
    const accessPolicy = named.accessPolicy ?? inheritedAccessPolicy({
      accessPolicy: own?.accessPolicy ?? (storedPolicy === 'public' ? undefined : storedPolicy),
      hasPrivateContent: storedPrivateContent(counts),
    }, hasPrivateContent);

    // Distinct real stored owner ids are ambiguous — treat as absent so a
    // non-public update must name the owner explicitly instead of guessing.
    const owners = (own ? [own.publisherPeerId] : stored('peer')).filter((peer) => peer !== 'unknown');
    const allowedPeers = named.allowedPeers
      ? [...new Set(named.allowedPeers.map((peer) => peer.trim()).filter(Boolean))]
      : accessPolicy !== 'allowList' ? [] : own ? own.allowedPeers : stored('allowed');
    return {
      accessPolicy,
      publisherPeerId: named.publisherPeerId?.trim() || (owners.length === 1 ? owners[0]! : 'unknown'),
      allowedPeers,
    };
  }

  private subject(version: PrivateContentVersion): string {
    return this.privateStore.knowledgeAssetPrivateGraphUri(version.contextGraphId, version.scope, version.subGraphName);
  }
}

/** Refuse an update whose access is incomplete or contradictory. */
export function assertUpdateAccess(access: PrivateContentAccess): PrivateContentAccess {
  const { accessPolicy, publisherPeerId, allowedPeers } = access;
  if (accessPolicy !== 'public' && publisherPeerId === 'unknown') {
    throw new Error(
      `Update rejected: accessPolicy "${accessPolicy}" requires a non-empty "publisherPeerId" ` +
        '(none supplied and no unambiguous stored owner to preserve)',
    );
  }
  if (accessPolicy === 'allowList' && allowedPeers.length === 0) {
    throw new Error('Update rejected: accessPolicy "allowList" requires non-empty "allowedPeers"');
  }
  if (accessPolicy !== 'allowList' && allowedPeers.length > 0) {
    throw new Error('Update rejected: "allowedPeers" is only valid when accessPolicy is "allowList"');
  }
  return access;
}

function lexical(object: string | undefined): string | undefined {
  return object === undefined ? undefined : rdfLiteralLexicalValue(object) ?? object;
}

function isAccessPolicy(value: string | undefined): value is AccessPolicy {
  return value === 'public' || value === 'ownerOnly' || value === 'allowList';
}
