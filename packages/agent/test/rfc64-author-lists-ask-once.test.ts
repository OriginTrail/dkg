// SPDX-License-Identifier: Apache-2.0

/**
 * How often a node asks the chain which of its own agents is a member while it takes the lists of a
 * private graph: once for each list that arrives, and once for each list that it fetches, however
 * many assets that list brings. A list that waits for the rest of its graph asks nothing.
 */
import type { ContextGraphIdV1, Digest32V1, EvmAddressV1, NetworkIdV1 } from '@origintrail-official/dkg-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Rfc64CatalogApplyPaceV1 } from '../src/internal/catalog-apply-pace.js';
import type { Rfc64CatalogAccessOperationV1 } from '../src/rfc64/catalog-access-policy-v1.js';
import { Rfc64PublicCatalogReceiverV1 } from '../src/rfc64/public-catalog-receiver-v1.js';
import type { Rfc64PublicCatalogHeadAnnouncementV1 } from '../src/rfc64/public-catalog-transport-v1.js';
import { createRfc64CatalogAccessPolicyRegistryFixture } from './support/rfc64-catalog-access-policy-fixture.js';

const NETWORK = 'otp:20430' as NetworkIdV1;
const CG = '0x1111111111111111111111111111111111111111/shared-by-many' as ContextGraphIdV1;
const POLICY = `0x${'71'.repeat(32)}` as Digest32V1;
const [MEMBER, ANNA, BEN] = ['44', '22', '55'].map((byte) => `0x${byte.repeat(20)}`) as [EvmAddressV1, EvmAddressV1, EvmAddressV1];
const TRANSFER_MS = 50;

function list(author: string, version: number): Rfc64PublicCatalogHeadAnnouncementV1 {
  return {
    kind: 'rfc64-author-catalog-head-availability-v1',
    networkId: NETWORK,
    contextGraphId: CG,
    subGraphName: null,
    authorAddress: author,
    catalogEra: '0',
    catalogVersion: String(version),
    policyDigest: POLICY,
    catalogHeadObjectDigest: `0x${author.slice(2, 4)}${version.toString(16).padStart(62, '0')}`,
    signatureVariantDigest: `0x${'bb'.repeat(32)}`,
  } as Rfc64PublicCatalogHeadAnnouncementV1;
}

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

/** A member's node. Each version of a list adds one asset, and each transfer is authorized as on a node. */
function membersNode(fenceMs: (version: number) => number = () => 300) {
  const counts = { questions: 0, arrived: 0, fetched: 0, assets: 0 };
  const registry = createRfc64CatalogAccessPolicyRegistryFixture({
    localAgentAddress: MEMBER,
    remoteAgentAddress: ANNA,
    networkId: NETWORK,
    contextGraphId: CG,
    accessPolicy: 1,
    publishPolicy: 1,
    policyDigest: POLICY,
    ownerAddress: ANNA,
    curatorAddress: ANNA,
    resolveLocalAgentAddress: async (_contextGraphId, scope) => {
      if (scope === undefined) counts.questions += 1; // Otherwise the answer that the node has is compared with its agents.
      return MEMBER;
    },
  });
  const transfer = async (operation: Rfc64CatalogAccessOperationV1) => {
    const allowed = await registry.authorize({
      operation, remotePeerId: 'annas-node', networkId: NETWORK, contextGraphId: CG, policyDigest: POLICY,
    });
    expect(allowed).not.toBeNull();
    await wait(TRANSFER_MS);
  };
  const pace = new Rfc64CatalogApplyPaceV1({ now: () => Date.now() });
  const applied = new Map<string, number>();
  const receiver = new Rfc64PublicCatalogReceiverV1({
    isHeadSatisfied: async (head) => Number(head.catalogVersion) <= (applied.get(head.authorAddress) ?? 0),
    reconcileHead: async (_peerId, head) => {
      const version = Number(head.catalogVersion);
      const newAssets = version - (applied.get(head.authorAddress) ?? 0);
      counts.fetched += 1;
      counts.assets += newAssets;
      await transfer('fetch-outbound');
      await transfer('catalog-object-fetch-outbound'); // The directory.
      await transfer('catalog-object-fetch-outbound'); // The bucket with the rows.
      for (let asset = 0; asset < newAssets; asset += 1) await transfer('ka-bundle-fetch-outbound');
      const lease = await pace.duringLease(head, async () => ({ release: () => undefined }));
      try {
        await wait(fenceMs(version));
        applied.set(head.authorAddress, version);
        return 'applied';
      } finally {
        lease.release();
      }
    },
  }, { maxAttempts: 1, retryBackoffMs: 0, applyPace: pace });
  const arrives = async (author: string, version: number) => {
    counts.arrived += 1;
    await transfer('announce-inbound');
    receiver.schedule(list(author, version), 'annas-node');
  };
  return { arrives, receiver, applied, counts };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('questions to the chain about the own membership', () => {
  it.each([
    { what: 'thirty lists, one every 5 s, fences of 0.3 to 1.5 s', everyMs: 5_000, fenceMs: (version: number) => 300 + 300 * (version % 5) },
    { what: 'thirty lists, one every second, fences of 5 s: each list brings many assets', everyMs: 1_000, fenceMs: () => 5_000 },
  ])('$what: one for each that arrives and one for each that is fetched', async ({ everyMs, fenceMs }) => {
    const { arrives, receiver, applied, counts } = membersNode(fenceMs);
    for (let version = 1; version <= 31; version += 1) {
      void arrives(ANNA, version);
      await vi.advanceTimersByTimeAsync(everyMs);
    }
    await vi.advanceTimersByTimeAsync(120_000);

    expect(applied.get(ANNA)).toBe(31);
    expect(counts).toMatchObject({ arrived: 31, assets: 31 });
    expect(counts.fetched).toBeGreaterThan(1);
    // The transfers of one list take less than the 5 s that an answer is good for.
    expect(counts.questions).toBe(counts.arrived + counts.fetched);
    await receiver.close();
  });

  it('asks for each list anew: no answer is kept from one list for the next', async () => {
    const { arrives, receiver, counts } = membersNode(() => 10);
    for (const [author, version] of [[ANNA, 1], [ANNA, 2], [BEN, 7], [ANNA, 3], [BEN, 8]] as const) {
      void arrives(author, version);
      await vi.advanceTimersByTimeAsync(2_000);
    }
    expect(counts).toMatchObject({ arrived: 5, fetched: 5, questions: 10 });
    await receiver.close();
  });

  it('asks again while a list is fetched when the answer is 5 s old', async () => {
    const { arrives, receiver, counts } = membersNode();
    void arrives(ANNA, 1);
    await vi.advanceTimersByTimeAsync(10_000);
    const before = counts.questions;
    void arrives(ANNA, 201); // 203 transfers of 50 ms: a little more than 10 s.
    await vi.advanceTimersByTimeAsync(30_000);
    expect(counts).toMatchObject({ fetched: 2, assets: 201 });
    expect(counts.questions - before).toBe(1 + 3);
    await receiver.close();
  });
});
