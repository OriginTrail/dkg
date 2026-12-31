import type { Rfc64PersistenceV1 } from '../../src/rfc64/persistence-v1.js';
import { verifyControlEnvelopeIssuerSignatureV1 } from '@origintrail-official/dkg-chain';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
  assertCanonicalDigest, assertSignedAuthorCatalogHeadEnvelopeV1, deriveAuthorCatalogScopeFromHeadV1,
  assertUnsignedContextGraphPolicyEnvelopeV1,
  computeNetworkId,
  computeAuthorCatalogScopeDigestV1,
  type TimestampMsV1,
  type CatalogSealDeploymentProfileV1,
  type ContextGraphIdV1,
  type EvmAddressV1,
  type NetworkIdV1,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';

import { computeRfc64AppliedInventoryDigestV1 } from
  '../../src/rfc64/public-catalog-inventory-completeness-v1.js';
import { DKGAgent } from '../../src/index.js';
import {
  buildOpenOwnerContextGraphPolicyV1,
  unsignedOpenContextGraphPolicyEnvelopeV1,
} from '../../src/rfc64/open-catalog-policy-v1.js';
import type { Rfc64PublicCatalogActivationInputV1 } from
  '../../src/rfc64/public-catalog-activation-config-v1.js';

export const RFC64_ROLLOUT_AUTHOR_WALLET = new ethers.Wallet(`0x${'64'.repeat(32)}`);
export const RFC64_ROLLOUT_AUTHOR = RFC64_ROLLOUT_AUTHOR_WALLET.address
  .toLowerCase() as EvmAddressV1;
export const RFC64_ROLLOUT_NETWORK_ID = 'otp:20430' as NetworkIdV1;
export const RFC64_ROLLOUT_CONTEXT_GRAPH_ID = (
  `${RFC64_ROLLOUT_AUTHOR}/rollout-authority`
) as ContextGraphIdV1;
export const RFC64_ROLLOUT_KAV10 = (
  '0x4444444444444444444444444444444444444444'
) as EvmAddressV1;
export const RFC64_ROLLOUT_DEPLOYMENT = Object.freeze({
  networkId: RFC64_ROLLOUT_NETWORK_ID,
  assertedAtChainId: '20430',
  assertedAtKav10Address: RFC64_ROLLOUT_KAV10,
}) as CatalogSealDeploymentProfileV1;

export function rfc64RolloutPolicyEnvelope(ownerAddress: EvmAddressV1 = RFC64_ROLLOUT_AUTHOR,
  contextGraphId = RFC64_ROLLOUT_CONTEXT_GRAPH_ID) {
  const envelope = unsignedOpenContextGraphPolicyEnvelopeV1(buildOpenOwnerContextGraphPolicyV1({
    networkId: RFC64_ROLLOUT_NETWORK_ID,
    contextGraphId, ownerAddress,
  }));
  assertUnsignedContextGraphPolicyEnvelopeV1(envelope);
  return envelope;
}

export function rfc64RolloutActivation(
  mode: 'legacy' | 'shadow' | 'catalog',
  killSwitch = false,
  { policies, retryIntervalMs = 1_000 }: {
    policies?: readonly ReturnType<typeof rfc64RolloutPolicyEnvelope>[];
    retryIntervalMs?: number;
  } = {},
): Rfc64PublicCatalogActivationInputV1 {
  const envelopes = policies ?? [rfc64RolloutPolicyEnvelope()];
  return {
    deploymentProfile: RFC64_ROLLOUT_DEPLOYMENT,
    rollout: {
      killSwitch,
      contextGraphModes: Object.fromEntries(envelopes.map(({ payload }) => [payload.contextGraphId, mode])),
    },
    bootstrap: {
      acceptedPublicPolicies: envelopes.map(policyEnvelope => ({ policyEnvelope, targets: [] })),
      retryIntervalMs,
    },
  };
}

export interface Rfc64RolloutStartAgentOptions {
  readonly name: string;
  readonly activation?: Rfc64PublicCatalogActivationInputV1;
  readonly dataDir?: string;
  readonly persistentStorePath?: string;
  readonly beforeStart?: (agent: DKGAgent) => void | Promise<void>;
  readonly config?: Partial<Parameters<typeof DKGAgent.create>[0]>;
}

export function createRfc64RolloutAgentHarness() {
  const agents = new Set<DKGAgent>();
  const tempDirs = new Set<string>();

  const createDataDir = async (label: string): Promise<string> => {
    const dataDir = await mkdtemp(join(tmpdir(), `dkg-rfc64-${label}-`));
    tempDirs.add(dataDir);
    return dataDir;
  };

  const startAgent = async (
    options: Rfc64RolloutStartAgentOptions,
  ): Promise<DKGAgent> => {
    const {
      name,
      activation: activationInput,
      persistentStorePath,
      beforeStart,
      config = {},
    } = options;
    const dataDir = options.dataDir ?? await createDataDir(name);
    const agent = await DKGAgent.create({
      name,
      dataDir,
      listenHost: '127.0.0.1',
      listenPort: 0,
      bootstrapPeers: [],
      nodeRole: 'edge',
      store: new OxigraphStore(persistentStorePath),
      syncSharedMemoryOnConnect: false,
      syncReconcilerEnabled: false,
      vmReconcilerEnabled: false,
      syncOnConnectEnabled: false,
      durableSyncEnabled: false,
      agentProfileHeartbeatMs: 0,
      syncContextGraphs: activationInput?.bootstrap?.acceptedPublicPolicies.map(
        ({ policyEnvelope }) => policyEnvelope.payload.contextGraphId,
      ) ?? [],
      networkIdentity: {
        networkId: await computeNetworkId(),
        chainId: RFC64_ROLLOUT_NETWORK_ID,
      },
      rfc64PublicCatalogActivation: activationInput,
      ...config,
    });
    agents.add(agent);
    await beforeStart?.(agent);
    await agent.start();
    for (const contextGraphId of config.syncContextGraphs
      ?? activationInput?.bootstrap?.acceptedPublicPolicies.map(
        ({ policyEnvelope }) => policyEnvelope.payload.contextGraphId,
      )
      ?? []) {
      agent.subscribeToContextGraph(contextGraphId);
    }
    return agent;
  };

  const stopAgent = async (agent: DKGAgent): Promise<void> => {
    await agent.stop();
    agents.delete(agent);
  };

  const restartAgent = async (
    previous: DKGAgent,
    options: Rfc64RolloutStartAgentOptions,
  ): Promise<DKGAgent> => {
    await stopAgent(previous);
    return startAgent(options);
  };

  const cleanup = async (): Promise<void> => {
    for (const agent of agents) {
      try { await agent.stop(); } catch { /* best effort */ }
    }
    agents.clear();
    await Promise.all([...tempDirs].map(
      (path) => rm(path, { recursive: true, force: true }),
    ));
    tempDirs.clear();
  };

  return { createDataDir, startAgent, stopAgent, restartAgent, cleanup };
}

export async function applyOpenReplayGenesis(provider: DKGAgent) {
  const signer = Object.freeze({
    address: RFC64_ROLLOUT_AUTHOR,
    signMessage: (digest: Uint8Array) => RFC64_ROLLOUT_AUTHOR_WALLET.signMessage(digest),
  });
  const publication = await provider.publishOpenAuthorCatalogGenesisV1({
    networkId: RFC64_ROLLOUT_NETWORK_ID,
    contextGraphId: RFC64_ROLLOUT_CONTEXT_GRAPH_ID,
    author: signer,
    peers: [],
    issuedAt: '1773900000000' as TimestampMsV1,
    catalogIssuerDelegationEffectiveAt: '1773899999000' as TimestampMsV1,
    catalogIssuerDelegationExpiresAt: '1893456000000' as TimestampMsV1,
  });
  const { rfc64PersistenceV1: persistence } = provider as unknown as { rfc64PersistenceV1?: Rfc64PersistenceV1 };
  if (!persistence) throw new Error('test provider has no RFC-64 persistence');
  const stored = await persistence.controlObjects.getVerifiedObject({
    objectDigest: publication.headObjectDigest, signatureVariantDigest: publication.announcement.signatureVariantDigest,
    verifyIssuerSignature: verifyControlEnvelopeIssuerSignatureV1,
  });
  if (!stored) throw new Error('published genesis missing from control object store');
  assertSignedAuthorCatalogHeadEnvelopeV1(stored.envelope);
  assertCanonicalDigest(stored.envelope.objectDigest);
  const head = stored.envelope.payload;
  const scope = deriveAuthorCatalogScopeFromHeadV1(head);
  const { totalRows } = head;
  if (totalRows !== '0') throw new Error('expected an empty genesis');
  const catalogScopeDigest = computeAuthorCatalogScopeDigestV1(scope);
  const applied = persistence.inventory.compareAndSwapAppliedCatalogHeadV1({
    catalogScopeDigest,
    authorAddress: scope.authorAddress,
    expectedCurrentCatalogHeadDigest: null,
    currentCatalogHeadDigest: stored.envelope.objectDigest,
    appliedInventoryDigest: computeRfc64AppliedInventoryDigestV1({
      catalogScopeDigest,
      rows: [],
    }),
    catalogVersion: head.version,
    inventoryRowCount: totalRows,
  }).snapshot;
  return Object.freeze({ provider, persistence, publication, scope, applied });
}
