// SPDX-License-Identifier: Apache-2.0

/**
 * What a member of a private graph reads after the head of a former owner was
 * applied: the former owner's catalog still has a row for the asset, while the
 * chain names a version of the new owner, which the member already holds.
 */
import {
  CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1, MemoryLayer, computeAuthorCatalogScopeDigestV1, contextGraphLayerUri,
  type AuthorCatalogScopeV1, type ContextGraphPolicyV1, type Digest32V1, type EvmAddressV1, type MemberRosterV1,
} from '@origintrail-official/dkg-core';
import { computeFlatKCRootV10, generateGraphKnowledgeAssetMetadata, swmKaWriteLockKey } from '@origintrail-official/dkg-publisher';
import { DKGQueryEngine } from '@origintrail-official/dkg-query';
import type { Quad } from '@origintrail-official/dkg-storage';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { parseNQuads } from '../src/dkg-agent-utils.js';
import { createRfc64CatalogAppliedHeadCoordinatorV1 } from '../src/rfc64/catalog-applied-head-coordinator-v1.js';
import { createRfc64FinalizedVmAgentPrecommitV1 } from '../src/rfc64/finalized-vm-agent-precommit-v1.js';
import type { Rfc64PublicCatalogNativeBeforeAppliedHeadCommitHandlerV1 } from '../src/rfc64/public-catalog-native-receiver-v1.js';
import { createNativeGate1FixtureOwner } from './helpers/native-gate1-fixture.js';
import {
  AUTHOR, CONTEXT_GRAPH_ID, GOVERNANCE_CONTRACT, KAV10, KA_ID, KA_NUMBER, NETWORK_ID, POLICY_DIGEST, PROJECTION, UAL,
} from './helpers/native-gate1-fixture-values.js';
import { createFinalizedVmLoopbackRpcV1 } from './support/rfc64-finalized-vm-loopback-fixture.js';
import { createLoopbackJsonRpcTestHarness, sendJsonRpcError, sendJsonRpcResult } from '../../chain/test/loopback-rpc-harness.js';

const fixtureOwner = createNativeGate1FixtureOwner();
const rpcHarness = createLoopbackJsonRpcTestHarness();
afterEach(async () => {
  await fixtureOwner.dispose();
  await rpcHarness.stopAll();
});

const NEW_OWNER = `0x${'77'.repeat(20)}` as EvmAddressV1;
const KA_STORAGE = `0x${'44'.repeat(20)}` as EvmAddressV1;
const BLOCK_HASH = `0x${'77'.repeat(32)}` as Digest32V1;
const SHARED = contextGraphLayerUri(CONTEXT_GRAPH_ID, MemoryLayer.SharedWorkingMemory, AUTHOR, Number(KA_NUMBER));
const VERIFIED = contextGraphLayerUri(CONTEXT_GRAPH_ID, MemoryLayer.VerifiableMemory, AUTHOR, Number(KA_NUMBER));
const NAME = 'https://schema.org/name';
const FORMER = '"Alice"';
const named = (name: string): Quad[] => [{ subject: 'https://example.org/alice', predicate: NAME, object: `"${name}"`, graph: '' }];

/** A member that has the author's empty first head and holds the new owner's published version. */
async function memberNode() {
  const fixture = await fixtureOwner.setupLiveReceiver();
  const store = fixture.receiverStore;
  const root = computeFlatKCRootV10(named('Published by the new owner'), []);
  const rpc = createFinalizedVmLoopbackRpcV1({
    accessPolicy: 1, active: true, assertedAtChainId: '20430', assertedAtKav10Address: KAV10,
    knowledgeAssetStorageAddress: KA_STORAGE,
    assets: [{
      assertionRoot: ethers.hexlify(root).toLowerCase() as Digest32V1, assertionVersion: '2', authorAddress: NEW_OWNER,
      kaId: KA_ID, publisherAddress: `0x${'66'.repeat(20)}` as EvmAddressV1,
    }],
    blockHash: BLOCK_HASH, blockNumberQuantity: '0x7c', contextGraphStorageAddress: GOVERNANCE_CONTRACT,
    nameHash: ethers.keccak256(ethers.toUtf8Bytes(CONTEXT_GRAPH_ID)) as Digest32V1, networkId: NETWORK_ID,
    onChainContextGraphId: '14', ownerAddress: AUTHOR, publishPolicy: 1,
  });
  const server = await rpcHarness.start((call, response) => {
    try {
      sendJsonRpcResult(response, call, rpc.respond(call.method, call.params));
    } catch (cause) {
      sendJsonRpcError(response, call, -32602, cause instanceof Error ? cause.message : String(cause));
    }
  });

  const { ownershipTransitionDigest } = fixture.governedScope;
  const policy = {
    networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, governanceChainId: '20430',
    governanceContractAddress: GOVERNANCE_CONTRACT, ownershipTransitionDigest, era: '0', version: '0',
    previousPolicyDigest: null, accessPolicy: 1, publishPolicy: 1, publishAuthority: null, publishAuthorityAccountId: '0',
    projectionId: CONTEXT_GRAPH_SHARED_PROJECTION_ID_V1, administrativeDelegationDigest: null,
    source: {
      kind: 'finalized-chain', chainId: '20430', contractAddress: GOVERNANCE_CONTRACT, blockNumber: '123', blockHash: BLOCK_HASH,
    },
    effectiveAt: '1773900000000', issuedAt: '1773900000000',
  } satisfies ContextGraphPolicyV1;
  const roster = {
    networkId: NETWORK_ID, contextGraphId: CONTEXT_GRAPH_ID, ownershipTransitionDigest, era: '0', version: '0',
    previousRosterDigest: null, policyDigest: POLICY_DIGEST, administrativeDelegationDigest: null,
    members: [{ agentAddress: AUTHOR, roles: ['provider'] }], issuedAt: '1773900000000',
  } satisfies MemberRosterV1;
  const acceptedPolicySnapshotForCatalogScope = (_scope: Readonly<AuthorCatalogScopeV1>) =>
    Object.freeze({ policy, policyDigest: POLICY_DIGEST, roster });

  const coordinator = createRfc64CatalogAppliedHeadCoordinatorV1({
    acceptedPolicySnapshotForCatalogScope,
    finalizedPolicyPrecommit: async () => { throw new Error('a private graph has its own precommit'); },
    finalizedVmPrecommit: createRfc64FinalizedVmAgentPrecommitV1({
      acceptedPolicySnapshotForCatalogScope,
      rpcEndpoints: [server.url],
      getOnChainContextGraphId: async () => '14',
      getEvmChainId: async () => 20_430n,
      getKnowledgeAssetStorageAddress: async () => KA_STORAGE,
      getKnowledgeAssetsLifecycleAddress: async () => KAV10,
      store,
    }),
    store,
    writeLocks: new Map(),
    retire: async () => { throw new Error('nothing was published from this catalog'); },
  });
  const checks = coordinator as unknown as Rfc64PublicCatalogNativeBeforeAppliedHeadCommitHandlerV1;
  let afterChecks = async (): Promise<void> => {};
  const writeLocks = new Map<string, Promise<void>>();
  const receiver = fixture.createReceiver(
    fixture.receiverPersistence.inventory, undefined, undefined, store,
    Object.assign(async (...args: Parameters<typeof checks>) => {
      const lifecycle = await checks(...args);
      await afterChecks();
      return lifecycle;
    }, checks.admit === undefined ? {} : { admit: checks.admit }),
    undefined, undefined, undefined, undefined, writeLocks,
  );

  await store.insert(named('Published by the new owner').map((quad) => ({ ...quad, graph: VERIFIED })));
  await store.insert([...generateGraphKnowledgeAssetMetadata({
    contextGraphId: CONTEXT_GRAPH_ID, ual: UAL, merkleRoot: root, publisherPeerId: 'peer', accessPolicy: 'ownerOnly',
    allowedPeers: [], timestamp: new Date('2026-07-22T08:00:00.000Z'), assertionVersion: '2', authorAddress: NEW_OWNER,
    publicTripleCount: 1, privateTripleCount: 0, assertionGraph: VERIFIED,
  }, {
    status: 'confirmed',
    confirmation: {
      kind: 'finalized-materialization',
      provenance: { batchId: BigInt(KA_ID), materializedVersion: { blockNumber: 123, txIndex: 0 } },
    },
  })]);
  await fixture.bootstrapGoverned(receiver);

  const engine = new DKGQueryEngine(store);
  const names = async (scope: Parameters<typeof engine.query>[1]) => (await engine.query(
    `SELECT ?name WHERE { ?asset <${NAME}> ?name }`, { contextGraphId: CONTEXT_GRAPH_ID, ...scope },
  )).bindings.map(({ name }) => name).sort();
  return {
    writeLocks,
    /** Runs when the head's rows are in shared memory and checked, right before those of other owners are taken out. */
    whenChecked: (run: () => Promise<void>) => { afterChecks = run; },
    replaceShared: async (quads: readonly Quad[]) => {
      await store.dropGraph(SHARED);
      await store.insert(quads.map((quad) => ({ ...quad, graph: SHARED })));
    },
    share: (quads: readonly Quad[]) => store.insert(quads.map((quad) => ({ ...quad, graph: SHARED }))),
    applyHead: () => fixture.synchronizeGoverned(receiver),
    appliedHead: () => fixture.receiverPersistence.inventory.readAppliedCatalogHeadV1(
      computeAuthorCatalogScopeDigestV1(fixture.governedScope), AUTHOR,
    )?.currentCatalogHeadDigest,
    nextHead: fixture.governedSuccessor.head.objectDigest,
    readShared: () => names({ view: 'shared-working-memory' }),
    readCombined: () => names({ includeSharedMemory: true }),
    /** All of shared memory, the author's seals beside it included. */
    everything: () => store.query('SELECT * WHERE { GRAPH ?g { ?s ?p ?o } } ORDER BY ?g ?s ?p ?o'),
  };
}

describe('a reader of a private graph, after the head of an asset\'s former owner was applied', () => {
  it('gets the new owner\'s version and not the former owner\'s', async () => {
    const node = await memberNode();
    const before = await node.everything();

    const evidence = await node.applyHead();

    expect(evidence.appliedHeadStatus).toBe('applied');
    expect(node.appliedHead()).toBe(node.nextHead);
    expect(await node.readShared()).toEqual([]);
    expect(await node.readCombined()).toEqual(['"Published by the new owner"']);
    expect(await node.everything()).toEqual(before);
  }, 30_000);

  it('still gets it after the same head was applied once more', async () => {
    const node = await memberNode();
    await node.applyHead();

    const evidence = await node.applyHead();

    expect(evidence.appliedHeadStatus).toBe('existing');
    expect(await node.readShared()).toEqual([]);
    expect(await node.readCombined()).toEqual(['"Published by the new owner"']);
  }, 30_000);

  it('keeps a newer version which the new owner shared', async () => {
    const node = await memberNode();
    await node.share(named('Shared by the new owner'));
    const before = await node.everything();

    await node.applyHead();

    expect(node.appliedHead()).toBe(node.nextHead);
    expect(await node.readShared()).toEqual(['"Shared by the new owner"']);
    expect(await node.readCombined()).toEqual(['"Published by the new owner"', '"Shared by the new owner"']);
    expect(await node.everything()).toEqual(before);
  }, 30_000);

  it('no longer gets the former owner\'s version which was in shared memory before', async () => {
    const node = await memberNode();
    await node.share(parseNQuads(PROJECTION));
    expect(await node.readShared()).toEqual([FORMER]);

    await node.applyHead();

    expect(node.appliedHead()).toBe(node.nextHead);
    expect(await node.readShared()).toEqual([]);
    expect(await node.readCombined()).toEqual(['"Published by the new owner"']);
  }, 30_000);

  it('keeps what the new owner shares while the head is applied', async () => {
    const node = await memberNode();
    node.whenChecked(() => node.replaceShared(named('Shared by the new owner')));

    await node.applyHead();

    expect(node.appliedHead()).toBe(node.nextHead);
    expect(await node.readShared()).toEqual(['"Shared by the new owner"']);
  }, 30_000);

  it('waits for the asset\'s write lock before the former owner\'s version is taken out', async () => {
    const node = await memberNode();
    const key = swmKaWriteLockKey(CONTEXT_GRAPH_ID, undefined, UAL);
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let taken = false;
    node.whenChecked(async () => { node.writeLocks.set(key, held); taken = true; });

    const applied = node.applyHead();
    try {
      await vi.waitFor(() => {
        expect(taken).toBe(true);
        expect(node.writeLocks.get(key)).toBeDefined();
        expect(node.writeLocks.get(key)).not.toBe(held);
      }, { timeout: 20_000 });
      // Whoever has the lock finishes a share in the meantime.
      expect(await node.readShared()).toEqual([FORMER]);
      await node.replaceShared(named('Shared by the new owner'));
    } finally {
      release();
      await applied;
    }

    expect(await node.readShared()).toEqual(['"Shared by the new owner"']);
    expect(node.writeLocks.has(key)).toBe(false);
  }, 30_000);
});
