// SPDX-License-Identifier: Apache-2.0

/**
 * The selection that activates the selected shared-memory lane of a public
 * graph can be made at the start of a catch-up job, before the scheduled batch
 * of selections. The lease of the catch-up that then runs stays valid through
 * the batch, the refresh of the authority and the job's own last selection.
 *
 * That a job makes this selection is shown in the CLI's
 * `context-graph-catchup-lane-activation.test.ts`; here the test makes it.
 *
 * These run the production selection, batch, authority refresh and lease of a
 * started agent. Stand-ins: the chain's answer that the name is not
 * registered, and the settings of the owner, signed here.
 */
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import type { ContextGraphIdV1, EvmAddressV1 } from '@origintrail-official/dkg-core';
import { ethers } from 'ethers';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { mintRfc64UnregisteredReplicaAuthoritySeedV1 } from '../src/rfc64/unregistered-replica-authority-v1.js';
import {
  createRfc64RolloutAgentHarness,
  RFC64_ROLLOUT_DEPLOYMENT as DEPLOYMENT,
  RFC64_ROLLOUT_NETWORK_ID as NETWORK_ID,
} from './_helpers/rfc64-rollout-agent-harness.js';

const OWNER_WALLET = new ethers.Wallet(`0x${'77'.repeat(32)}`);
const OWNER = OWNER_WALLET.address.toLowerCase() as EvmAddressV1;
const GRAPH = `${OWNER}/open-notes` as ContextGraphIdV1;
const OTHER_GRAPH = `${OWNER}/more-notes` as ContextGraphIdV1;
const LANE = { contextGraphId: GRAPH, lane: 'selected-public' } as const;

const { startAgent, cleanup } = createRfc64RolloutAgentHarness();
afterEach(async () => {
  vi.restoreAllMocks();
  await cleanup();
});

/** A node that accepted the owner's settings of the graph and has just subscribed to it. */
async function subscribedReader(name: string) {
  const byName = vi.fn(async () => new Map());
  const revisions = vi.fn(async () => new Map());
  const reader = await startAgent({
    name,
    config: {
      rfc64CatalogDeploymentProfile: DEPLOYMENT,
      chainAdapter: Object.assign(new NoChainAdapter(), {
        contextGraphAuthorityIndexRevisionReader: {
          resolveFinalizedContextGraphAuthoritySnapshotsByNameHashes: byName,
          readContextGraphAuthorityIndexRevisions: revisions,
          whenIdle: async () => undefined,
        },
      }),
    },
  });
  vi.spyOn(reader, 'isLocalFirstUnregisteredContextGraph').mockResolvedValue(false);
  const accept = async (contextGraphId: ContextGraphIdV1) => {
    const seed = await mintRfc64UnregisteredReplicaAuthoritySeedV1({
      networkId: NETWORK_ID, contextGraphId, ownerAddress: OWNER,
      accessPolicy: 0, publishPolicy: 1, publishAuthorityAccountId: '0', memberAddresses: [], rosterVersion: '0',
      signer: { issuer: OWNER, signDigest: (digest) => OWNER_WALLET.signMessage(digest) },
    });
    await reader.persistVerifiedRfc64UnregisteredAuthoritySeedV1({
      networkId: NETWORK_ID, contextGraphId, canonicalEnvelopeBytes: seed.canonicalEnvelopeBytes,
    });
    await reader.reconcileRfc64CatalogAccessAuthorityV1(contextGraphId, undefined, { kind: 'finalized-absence' });
  };
  await accept(GRAPH);
  byName.mockClear();
  revisions.mockClear();
  const policyReads = vi.spyOn(reader, 'getExplicitAccessPolicy');
  reader.subscribeToContextGraph(GRAPH);
  const idle = async () => {
    await reader.whenRfc64CatalogResponsibilitiesIdleV1();
    await (reader as any).rfc64PublicCatalogOwnerV1.whenIdle();
    await reader.whenRfc64CatalogResponsibilitiesIdleV1();
  };
  return {
    reader, accept, idle, policyReads,
    chainReads: () => byName.mock.calls.length + revisions.mock.calls.length,
    active: () => reader.resolveRfc64SwmRecoveryRuntimeAuthorityV1(GRAPH).active,
  };
}

describe('the lease of a catch-up on the selected shared-memory lane', () => {
  it('can be taken after the selection at the start of the job, and outlasts the batch and the job\'s last selection', async () => {
    const { reader, accept, idle, active } = await subscribedReader('lease-kept');
    expect(active()).toBe(false);

    await reader.reconcileRfc64CatalogResponsibilityV1(GRAPH);
    expect(active()).toBe(true);
    const lease = reader.acquireRfc64SwmRecoveryTargetLeaseV1(LANE);
    lease.assertCurrent();

    await idle();
    expect(lease.isCurrent()).toBe(true);

    // A batch with this graph and one more, as a second subscribe schedules it.
    await accept(OTHER_GRAPH);
    reader.scheduleRfc64CatalogResponsibilityReconciliationV1(GRAPH);
    reader.subscribeToContextGraph(OTHER_GRAPH);
    await idle();
    lease.assertCurrent();

    await reader.reconcileRfc64CatalogResponsibilityV1(GRAPH);
    await idle();
    lease.assertCurrent();
    expect(lease.signal.aborted).toBe(false);
  });

  it('is not touched by a selection that started before the job\'s last one and fails after it', async () => {
    const { reader, idle, policyReads, active } = await subscribedReader('late-failure');
    await idle();
    expect(active()).toBe(true);
    let fail!: () => void;
    policyReads.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('the store is busy')); }));
    const early = reader.reconcileRfc64CatalogResponsibilityV1(GRAPH);
    const lease = reader.acquireRfc64SwmRecoveryTargetLeaseV1(LANE);

    await reader.reconcileRfc64CatalogResponsibilityV1(GRAPH);
    fail();
    await expect(early).rejects.toThrow('the store is busy');
    await idle();
    expect(active()).toBe(true);
    lease.assertCurrent();
  });

  it('writes one line for each scheduled batch', async () => {
    const { reader, idle } = await subscribedReader('batch-line');
    const written = (['info', 'debug'] as const).map((level) => vi.spyOn((reader as any).log, level));
    await idle();

    const lines = written.flatMap((spy) => spy.mock.calls.map(([, message]) => String(message)))
      .filter((line) => line.startsWith('RFC-64 responsibility batch:'));
    expect(lines).toEqual([expect.stringMatching(/graphs=1 queued=\d+ms chain=\d+ms store=\d+ms$/u)]);
  });

  it('ends when the node unsubscribes', async () => {
    const { reader, idle } = await subscribedReader('unsubscribed');
    await reader.reconcileRfc64CatalogResponsibilityV1(GRAPH);
    const lease = reader.acquireRfc64SwmRecoveryTargetLeaseV1(LANE);

    reader.unsubscribeFromContextGraph(GRAPH);
    await idle();
    expect(lease.isCurrent()).toBe(false);
  });

  it('costs no chain read and no policy read more than without the selection at the start', async () => {
    const reads = async (name: string, selectsAtStart: boolean) => {
      const node = await subscribedReader(name);
      if (selectsAtStart) await node.reader.reconcileRfc64CatalogResponsibilityV1(GRAPH);
      await node.idle();
      await node.reader.reconcileRfc64CatalogResponsibilityV1(GRAPH);
      await node.idle();
      return { chain: node.chainReads(), policy: node.policyReads.mock.calls.length };
    };
    const without = await reads('reads-without', false);
    const withStart = await reads('reads-with', true);

    expect(withStart.chain).toBeLessThanOrEqual(without.chain);
    expect(withStart.policy).toBeLessThanOrEqual(without.policy);
  });
});
