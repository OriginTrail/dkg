import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { readPeerPromotions } from '../src/rfc64/catalog-promotion-activity.js';
import { describe, expect, it, vi } from 'vitest';
import {
  CONTEXT_GRAPH_POLICY_OBJECT_TYPE_V1,
  CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1,
  MEMBER_ROSTER_OBJECT_TYPE_V1,
  computeAuthorCatalogScopeDigestV1, projectCanonicalGraphScopedAuthorSealRowsV1,
  computeContextGraphPolicyObjectDigestV1,
  computeSwmAuthorInventoryScopeDigestV1,
  type ContextGraphPolicyV1,
  type MemberRosterV1,
  type TimestampMsV1,
} from '@origintrail-official/dkg-core';

import {
  AUTHOR,
  AUTHOR_WALLET, authorSealV1,
  CONTEXT_GRAPH_ID,
  NATIVE_DEPLOYMENT,
  NETWORK_ID,
  seedDurableWorkspaceAssetV1,
  startRepairAgentV1,
} from './support/rfc64-local-catalog-repair-fixture.js';

const THRESHOLD = 'DKG_RFC64_PAGED_INVENTORY_FROM_BYTES';
const PROVIDER = '12D3KooWRepairProvider';
const GOVERNANCE = Object.freeze({
  governanceChainId: '20430',
  governanceContractAddress: '0x1111111111111111111111111111111111111111',
} as const);
/** A registered private graph: its policy is final on chain, and only its owner reads it. */
const POLICY: ContextGraphPolicyV1 = {
  networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, ...GOVERNANCE,
  ownershipTransitionDigest: null, era: '0', version: '0', previousPolicyDigest: null,
  accessPolicy: 1, publishPolicy: 1, publishAuthority: null, publishAuthorityAccountId: '0',
  projectionId: CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1, administrativeDelegationDigest: null,
  source: {
    kind: 'finalized-chain', chainId: '20430', contractAddress: GOVERNANCE.governanceContractAddress,
    blockNumber: '120', blockHash: `0x${'76'.repeat(32)}`,
  },
  effectiveAt: '0', issuedAt: '0',
};
const SCOPE = Object.freeze({
  networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, ...GOVERNANCE, ownershipTransitionDigest: null,
  subGraphName: null, authorAddress: AUTHOR, era: '0',
} as const);
const INVENTORY_SCOPE_DIGEST = computeSwmAuthorInventoryScopeDigestV1(SCOPE);
const CATALOG_SCOPE_DIGEST = computeAuthorCatalogScopeDigestV1({ ...SCOPE, bucketCount: '1' });

/** The author's applied catalog, as the agent reads it before each catalog mutation. */
interface CatalogState {
  readRfc64CatalogMutationStateV1(persistence: unknown, scope: unknown): Promise<{
    readonly assets: ReadonlyArray<{ assertionCoordinate: string; seal: { kaUal?: string } }>;
  } | null>;
}

function envelope<T>(objectType: string, payload: T) {
  return {
    issuer: AUTHOR, objectType, payload,
    signatureEvidence: { kind: 'none' as const }, signatureSuite: 'eip191-personal-sign-digest-v1' as const,
  };
}

/** An author's node that accepted the graph's policy at start, and signs with the author's key. */
async function privateGraphAuthor() {
  const policyDigest = computeContextGraphPolicyObjectDigestV1(envelope(CONTEXT_GRAPH_POLICY_OBJECT_TYPE_V1, POLICY));
  const roster: MemberRosterV1 = {
    networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, ownershipTransitionDigest: null, era: '0', version: '0',
    previousRosterDigest: null, policyDigest, administrativeDelegationDigest: null,
    members: [{ agentAddress: AUTHOR, roles: ['holder', 'provider'] }], issuedAt: '0',
  };
  return startRepairAgentV1({
    name: 'paged-private-catalog-projection',
    nodeRole: 'core',
    catalogActivation: {
      deploymentProfile: NATIVE_DEPLOYMENT,
      accessPolicyAuthority: { localAgentAddress: AUTHOR, peerAgentBindings: [{ peerId: PROVIDER, agentAddress: AUTHOR }] },
      autoPublish: { catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1 },
      bootstrap: { acceptedPolicies: [{
        policyEnvelope: envelope(CONTEXT_GRAPH_POLICY_OBJECT_TYPE_V1, POLICY),
        rosterEnvelope: envelope(MEMBER_ROSTER_OBJECT_TYPE_V1, roster),
        targets: [], completeSwmProviders: [PROVIDER],
      }] },
    },
    beforeStart: (agent) => { vi.spyOn(agent, 'getCustodialAgentPrivateKey').mockReturnValue(AUTHOR_WALLET.privateKey); },
  });
}

describe('the catalog of a registered private graph whose share inventory moved to pages', () => {
  it('projects every shared asset from the paged inventory into the applied catalog', async () => {
    const agent = await privateGraphAuthor();
    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    const paged = () => agent.rfc64PersistenceV1!.swmAuthorInventory.pagedInventory!;
    const shared: Array<Awaited<ReturnType<typeof seedDurableWorkspaceAssetV1>>> = [];
    const share = async (n: number) => {
      const seeded = await seedDurableWorkspaceAssetV1(agent, `paged-${n}`, BigInt(300 + n), 'ownerOnly');
      await expect(agent.recordRfc64SwmAuthorInventoryShadowV1({
        contextGraphId: CONTEXT_GRAPH_ID,
        assertionCoordinate: seeded.assertionCoordinate,
        lifecycleAgentAddress: AUTHOR,
        shareOperationId: seeded.shareOperationId,
      })).resolves.toMatchObject({ status: 'applied' });
      shared.push(seeded);
    };

    // Three shares fit the flat head; from the fourth, a 1-byte threshold moves the inventory to pages.
    for (const n of [1, 2, 3]) await share(n);
    expect(paged().state(INVENTORY_SCOPE_DIGEST, AUTHOR)).toBe('none');
    vi.stubEnv(THRESHOLD, '1');
    try {
      for (const n of [4, 5]) await share(n);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(paged().state(INVENTORY_SCOPE_DIGEST, AUTHOR)).toBe('active');
    expect(paged().catalogEvidence(INVENTORY_SCOPE_DIGEST, AUTHOR)?.head.payload.root?.count).toBe(shared.length);
    // The flat copy is gone, and the flat snapshot read refuses: only the pages answer for this inventory now.
    let flatRead: unknown;
    try {
      flatRead = agent.readRfc64SwmAuthorInventorySnapshotV1({ inventoryScopeDigest: INVENTORY_SCOPE_DIGEST, authorAddress: AUTHOR });
    } catch (refusal) {
      flatRead = refusal;
    }
    expect(flatRead).toMatchObject({ code: 'swm-inventory-paged-authority' });

    await agent.whenRfc64SwmCatalogProjectionSupervisorIdleV1();
    const reconciled = await agent.reconcileRfc64PublicCatalogFromSwmInventoryV1({
      contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR,
    });
    expect(reconciled?.inventoryHeadObjectDigest)
      .toBe(paged().catalogEvidence(INVENTORY_SCOPE_DIGEST, AUTHOR)?.head.objectDigest);
    expect(agent.readRfc64AppliedCatalogHeadV1({ catalogScopeDigest: CATALOG_SCOPE_DIGEST, authorAddress: AUTHOR }))
      .toMatchObject({ inventoryRowCount: String(shared.length) });
    const catalog = await (agent as unknown as CatalogState).readRfc64CatalogMutationStateV1(
      agent.rfc64PersistenceV1, { ...SCOPE, bucketCount: '1' });
    const held = (assets: ReadonlyArray<{ assertionCoordinate: string; seal: { kaUal?: string } }>) =>
      assets.map(({ assertionCoordinate, seal }) => `${assertionCoordinate} ${seal.kaUal}`).sort();
    expect(held(catalog?.assets ?? [])).toEqual(held(shared));
    // Model a receiver of the same signed head with only a subset shared
    // locally. The real paged inventory must supply every local comparison.
    const live = agent.rfc64PersistenceV1!;
    const remote = shared[0]!.seal.kaUal;
    const lookup = vi.fn((...args: Parameters<typeof live.swmAuthorInventory.readSwmAuthorInventoryRowV1>) => {
      const row = live.swmAuthorInventory.readSwmAuthorInventoryRowV1(...args);
      return args[2] === remote ? null : row;
    });
    // Receiver storage uses the canonical projection. The author fixture
    // seeds a legacy working copy at a different placement.
    const received = new OxigraphStore();
    try {
      for (const [i, asset] of shared.entries()) {
        await received.insert([...projectCanonicalGraphScopedAuthorSealRowsV1(await authorSealV1(BigInt(301 + i)), {
          contextGraphId: CONTEXT_GRAPH_ID, authorAddress: AUTHOR, subGraphName: null,
          assertionCoordinate: asset.assertionCoordinate as never,
        })]);
      }
      const events = await readPeerPromotions({
        peerId: agent.peerId, store: received, query: async () => ({ bindings: [] }),
        resolveContextGraphReadAuthority: async () => ({
          outcome: 'allowed', source: 'legacy-local', reason: 'local-agent-allowlist', grantScope: 'caller', metadataBootstrap: 'eligible',
        }),
        resolveSharedMemoryReadAdmission: async () => ({ outcome: 'allowed' }),
        assertSharedMemoryQueryReadinessV1: () => {},
      }, {
        ...live, inventory: { ...live.inventory, isStagedCatalogHeadV1: () => false,
          readAppliedCatalogHeadsSnapshotV1: () => live.inventory.readAppliedCatalogHeadsSnapshotV1() },
        swmAuthorInventory: { ...live.swmAuthorInventory, readSwmAuthorInventoryRowV1: lookup },
      }, CONTEXT_GRAPH_ID, AUTHOR);
      expect(lookup).toHaveBeenCalledTimes(shared.length);
      expect(events.map(event => event.subjectUri)).toEqual([remote]);
    } finally { await received.close(); }
  }, 60_000);
});
