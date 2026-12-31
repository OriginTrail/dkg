// SPDX-License-Identifier: Apache-2.0

/**
 * A share that arrives after its author's list has brought it.
 *
 * A node refuses shares while it applies a list, and their senders try again
 * about half a minute later. By then the list can have brought the same share.
 * Each received share leaves a marker: the author's lists do not name it yet.
 * The next list that is applied takes the marker away. After the last list
 * nothing would, and the node would go on calling a complete graph incomplete.
 *
 * So a share leaves no marker when the applied list names its very seal and
 * content, and a node ends up the same whichever of the two comes first. The
 * list is looked up while the preparation of the share is open. No list is
 * applied during that time, so the answer still holds when the share is written.
 */
import {
  assertCanonicalDeterministicUalV1, assertContextGraphIdV1, computeAuthorCatalogScopeDigestV1, computeCanonicalGraphScopedAuthorSealDigestV1,
  computeKaProjectionDigestV1, createGraphKnowledgeAssetScope, encodeCanonicalCgSharedPublicRootProjectionV1, parseCanonicalGraphScopedAuthorSealV1,
  type AuthorCatalogScopeV1, type CountV1, type Digest32V1, type NetworkIdV1,
} from '@origintrail-official/dkg-core';
import type { DurableRootAtomicCompanion, DurableRootMaterializationIdentity } from '@origintrail-official/dkg-publisher';
import type { Quad } from '@origintrail-official/dkg-storage';

import { readRfc64AppliedCatalogV1 } from '../rfc64/applied-catalog-authority-transition-v1.js';
import type { Rfc64PersistenceV1 } from '../rfc64/persistence-v1.js';
import type { Rfc64PublicCatalogServiceV1 } from '../rfc64/public-catalog-service-v1.js';

/** Lists whose shares are remembered. A list has at most 1,024. */
const LISTS_REMEMBERED = 32;

type Share = Readonly<DurableRootMaterializationIdentity>;
/** The digest of the content of each share on a list, by the digest of its seal. */
type ListedShares = ReadonlyMap<Digest32V1, Digest32V1>;

export interface AppliedListsNodeV1 {
  readonly persistence: () => Pick<Rfc64PersistenceV1, 'inventory' | 'controlObjects'> | undefined;
  readonly service: () => Pick<Rfc64PublicCatalogServiceV1, 'acceptedPolicySnapshot'> | undefined;
  readonly warn: (message: string) => void;
}

export class SharesAfterTheirListV1 {
  /** By the scope of the list, the one that was asked for last at the end. */
  readonly #lists = new Map<string, Readonly<{ headDigest: string; shares: Promise<ListedShares> }>>();

  constructor(private readonly node: AppliedListsNodeV1) {}

  /** The companion of a received share, which leaves its marker only if the author's applied list does not name the share. */
  markUnlessListed(share: Share, marker: Readonly<DurableRootAtomicCompanion>): Readonly<DurableRootAtomicCompanion> {
    return Object.freeze({
      ...marker,
      isNeededFor: async (quads: readonly Quad[]) => {
        try {
          return !await this.#names(share, quads);
        } catch (error) {
          // With the marker, the next list looks at the asset once more.
          this.node.warn(`The author's list could not be compared with the share of ${share.kaUal}: ${error instanceof Error ? error.message : String(error)}`);
          return true;
        }
      },
    });
  }

  async #names({ contextGraphId, kaUal, assertionVersion, authorSeal }: Share, quads: readonly Quad[]): Promise<boolean> {
    if (authorSeal === undefined || authorSeal.length === 0) return false;
    const shares = await this.#appliedList(contextGraphId, kaUal);
    if (shares === undefined) return false;
    const seal = parseCanonicalGraphScopedAuthorSealV1(authorSeal);
    // Nothing has compared the two yet: the seal of another asset, or of another version, says nothing about this share.
    const sealed = createGraphKnowledgeAssetScope(seal.kaUal, seal.assertionVersion);
    const shared = createGraphKnowledgeAssetScope(kaUal, assertionVersion);
    if (sealed.ual !== shared.ual || sealed.assertionVersion !== shared.assertionVersion) return false;
    const listedContent = shares.get(computeCanonicalGraphScopedAuthorSealDigestV1(seal));
    return listedContent !== undefined && listedContent === computeKaProjectionDigestV1(encodeCanonicalCgSharedPublicRootProjectionV1(quads));
  }

  /** The shares on the list of the asset's author that this node has applied under the graph's current policy. */
  #appliedList(contextGraphId: string, kaUal: string): Promise<ListedShares> | undefined {
    const persistence = this.node.persistence();
    assertContextGraphIdV1(contextGraphId, 'the graph of a received share');
    const { chainId, agentAddress: authorAddress } = assertCanonicalDeterministicUalV1(kaUal);
    const policy = this.node.service()?.acceptedPolicySnapshot(chainId as NetworkIdV1, contextGraphId)?.policy;
    if (persistence === undefined || policy === undefined) return undefined;
    const { networkId, governanceChainId, governanceContractAddress, ownershipTransitionDigest, era } = policy;
    const scope = computeAuthorCatalogScopeDigestV1({
      networkId, contextGraphId, governanceChainId, governanceContractAddress, ownershipTransitionDigest,
      subGraphName: null, authorAddress, era, bucketCount: '1' as CountV1,
    } as AuthorCatalogScopeV1);
    const appliedHead = persistence.inventory.readAppliedCatalogHeadV1(scope, authorAddress);
    if (appliedHead === null) return undefined;
    const known = this.#lists.get(scope);
    this.#lists.delete(scope);
    const headDigest = appliedHead.currentCatalogHeadDigest;
    const list = known?.headDigest === headDigest ? known : {
      headDigest,
      shares: readRfc64AppliedCatalogV1({ controlObjects: persistence.controlObjects, appliedHead })
        .then(({ readRows }) => readRows())
        .then(rows => new Map(rows.map(({ sealDigest, projectionDigest }) => [sealDigest, projectionDigest]))),
    };
    this.#lists.set(scope, list);
    if (list !== known) {
      for (const oldest of this.#lists.keys()) {
        if (this.#lists.size <= LISTS_REMEMBERED) break;
        this.#lists.delete(oldest);
      }
      // A list that could not be read is read again for the next share.
      list.shares.catch(() => { if (this.#lists.get(scope) === list) this.#lists.delete(scope); });
    }
    return list.shares;
  }
}
