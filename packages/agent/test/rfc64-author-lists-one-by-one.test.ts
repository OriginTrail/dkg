import type { EvmAddressV1, ProtocolRouter } from '@origintrail-official/dkg-core';
import { describe, expect, it, onTestFinished, vi } from 'vitest';

import {
  noteOwnMemberInExchange,
  ownMemberInExchange,
  withCatalogExchange,
} from '../src/internal/catalog-exchange.js';
import { Rfc64PublicCatalogReceiverV1 } from '../src/rfc64/public-catalog-receiver-v1.js';
import { RFC64_PUBLIC_CATALOG_CURRENT_HEAD_DISCOVERY_PROTOCOL_V1 } from '../src/rfc64/public-catalog-current-head-discovery-v1.js';
import {
  Rfc64PublicCatalogServiceV1,
  type Rfc64PublicCatalogServiceOptionsV1,
} from '../src/rfc64/public-catalog-service-v1.js';
import {
  RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1,
  encodeRfc64PublicCatalogHeadAnnouncementV1,
  type Rfc64PublicCatalogHeadAnnouncementV1,
} from '../src/rfc64/public-catalog-transport-v1.js';
import { harness } from './support/rfc64-catalog-head-delivery-harness.js';

const MEMBER = '0x4444444444444444444444444444444444444444' as EvmAddressV1;
const [ANNA, BEN] = ['22', '55'].map((byte) => `0x${byte.repeat(20)}`) as [string, string];

function list(author: string, version: number): Rfc64PublicCatalogHeadAnnouncementV1 {
  return {
    kind: 'rfc64-author-catalog-head-availability-v1',
    networkId: 'otp:20430',
    contextGraphId: '0x1111111111111111111111111111111111111111/shared-by-many',
    subGraphName: null,
    authorAddress: author,
    catalogEra: '0',
    catalogVersion: String(version),
    policyDigest: `0x${'71'.repeat(32)}`,
    catalogHeadObjectDigest: `0x${author.slice(2, 4)}${version.toString(16).padStart(62, '0')}`,
    signatureVariantDigest: `0x${'bb'.repeat(32)}`,
  } as Rfc64PublicCatalogHeadAnnouncementV1;
}

/** A receiver that notes for each list whether what it fetches goes by one answer about the members. */
function receiverWithNotes(outcome: (version: string) => 'applied' | 'not-found' = () => 'applied') {
  const memberList = {};
  const notes: string[] = [];
  const receiver = new Rfc64PublicCatalogReceiverV1({
    isHeadSatisfied: async () => false,
    reconcileHead: async (_peerId, { authorAddress, catalogVersion }) => {
      noteOwnMemberInExchange(memberList, performance.now(), MEMBER);
      await Promise.resolve();
      const inOneGo = ownMemberInExchange(memberList) === MEMBER;
      notes.push(`${authorAddress === ANNA ? 'Anna' : 'Ben'} ${catalogVersion}: ${inOneGo ? 'in one go' : 'step by step'}`);
      return outcome(catalogVersion);
    },
  }, { retryBackoffMs: 0 });
  const take = async (author: string, version: number) => {
    receiver.schedule(list(author, version), 'peer');
    await receiver.whenIdle();
  };
  return { receiver, notes, take };
}

describe('the lists of a graph that many members share into', () => {
  it('fetches the first list of each author in one go and the later ones step by step', async () => {
    const { notes, take } = receiverWithNotes();

    await take(ANNA, 1);
    await take(ANNA, 2);
    await take(BEN, 7);
    await take(ANNA, 3);
    await take(BEN, 8);

    expect(notes).toEqual([
      'Anna 1: in one go',
      'Anna 2: step by step',
      'Ben 7: in one go',
      'Anna 3: step by step',
      'Ben 8: step by step',
    ]);
  });

  it('does so, too, when the later list is asked for inside of an exchange', async () => {
    const { receiver, notes, take } = receiverWithNotes();
    await take(ANNA, 1);

    await withCatalogExchange(async () => {
      noteOwnMemberInExchange({}, performance.now(), MEMBER);
      const inputs = [{ announcement: list(ANNA, 2), remotePeerId: 'peer' }];
      expect(await receiver.scheduleVerifiedCurrentHeadAndWait(inputs)).toMatchObject({ outcome: 'applied' });
    });

    expect(notes).toEqual(['Anna 1: in one go', 'Anna 2: step by step']);
  });

  it('counts a list as the first one until one of the author was applied', async () => {
    const { notes, take } = receiverWithNotes((version) => (version === '1' ? 'not-found' : 'applied'));

    await take(ANNA, 1);
    await take(ANNA, 2);
    await take(ANNA, 3);

    expect(notes).toEqual(['Anna 1: in one go', 'Anna 2: in one go', 'Anna 3: step by step']);
  });
});

/** Notes the transfers for which a node asks who the members are: all that have no answer to go by. */
function memberQuestions() {
  const memberList = {};
  const asked: string[] = [];
  const before = (transfer: string): void => {
    if (ownMemberInExchange(memberList) === MEMBER) return;
    asked.push(transfer);
    noteOwnMemberInExchange(memberList, performance.now(), MEMBER);
  };
  return { asked, before };
}

describe('sending a list to the members of its graph', () => {
  const peers = ['peer-a', 'peer-b', 'peer-c'];

  function sender() {
    const { asked, before } = memberQuestions();
    const { delivery, sends } = harness({ onWire: async (peer) => { before(peer); } });
    onTestFinished(() => delivery.close());
    return { asked, delivery, sentTo: () => sends.map(({ peerId }) => peerId) };
  }

  it('asks for each peer when the list was handed off', async () => {
    const { asked, delivery, sentTo } = sender();

    expect(delivery.deliver({ announcement: list(ANNA, 1), peers }).status).toBe('queued');
    await delivery.whenIdle();

    expect(sentTo()).toEqual(peers);
    expect(asked).toEqual(peers);
  });

  it('does so, too, when the list was handed off during an exchange', async () => {
    const { asked, delivery, sentTo } = sender();

    await withCatalogExchange(async () => {
      delivery.deliver({ announcement: list(ANNA, 1), peers });
      await delivery.whenIdle();
    });

    expect(sentTo()).toEqual(peers);
    expect(asked).toEqual(peers);
  });

  it('asks once for a list that is announced', async () => {
    const { asked, delivery, sentTo } = sender();

    await delivery.announce(list(ANNA, 1), peers);

    expect(sentTo()).toEqual(peers);
    expect(asked).toEqual(['peer-a']);
  });
});

describe('asking a peer for the current list of an author', () => {
  const STEPS = ['which list is the current one', 'that list'];

  /** A node that applies version 1. Its peer names a list as the current one and then doesn't have it any more. */
  function puller() {
    const { asked, before } = memberQuestions();
    const steps: string[] = [];
    const handlers = new Map<string, (data: Uint8Array, peer: { toString(): string }) => Promise<Uint8Array>>();
    let current: Rfc64PublicCatalogHeadAnnouncementV1;
    const applied = new Set<string>();
    const service = new Rfc64PublicCatalogServiceV1({
      router: {
        register: (protocol: string, handler: never) => { handlers.set(protocol, handler); },
        unregister: (protocol: string) => { handlers.delete(protocol); },
        send: async (_peer: string, protocol: string) => {
          const isFirst = protocol === RFC64_PUBLIC_CATALOG_CURRENT_HEAD_DISCOVERY_PROTOCOL_V1;
          const step = STEPS[isFirst ? 0 : 1]!;
          steps.push(step);
          before(step);
          return isFirst
            ? Uint8Array.of(1, ...encodeRfc64PublicCatalogHeadAnnouncementV1(current))
            : Uint8Array.of(0);
        },
      } as unknown as ProtocolRouter,
      controlObjects: {
        getVerifiedObject: async () => null,
        getVerifiedObjectByDigest: async () => null,
      } as unknown as Rfc64PublicCatalogServiceOptionsV1['controlObjects'],
      native: {
        readCatalogObjectByDigest: async () => null,
        readKaBundleByDigest: async () => null,
        createReconciler: () => ({
          isHeadSatisfied: async ({ catalogVersion }) => applied.has(catalogVersion),
          reconcileHead: async (_peerId, { catalogVersion }) => {
            if (catalogVersion !== '1') return 'not-found';
            applied.add(catalogVersion);
            return 'applied';
          },
        }),
      },
      currentHeadDiscovery: { readCurrentAppliedCatalogHeadDigest: async () => null },
      announcedCurrentHeadRetry: { intervalMs: 60_000, maxAttempts: 2 },
      receiver: { retryBackoffMs: 0 },
    });
    onTestFinished(() => service.close());
    const { networkId, contextGraphId, subGraphName, catalogEra } = list(ANNA, 1);
    const { policyDigest } = service.acceptOpenPolicy({
      networkId, contextGraphId, ownerAddress: '0x1111111111111111111111111111111111111111' as EvmAddressV1,
    });
    service.start();
    current = { ...list(ANNA, 1), policyDigest };
    return {
      asked,
      steps,
      /** The peer announces the author's next list. Resolves with what the node's own pull for it did. */
      announced: async (version: number) => {
        current = { ...list(ANNA, version), policyDigest };
        steps.length = 0;
        asked.length = 0;
        const announce = handlers.get(RFC64_PUBLIC_CATALOG_HEAD_ANNOUNCEMENT_PROTOCOL_V1)!;
        await announce(encodeRfc64PublicCatalogHeadAnnouncementV1(current), { toString: () => 'peer' });
        await vi.waitFor(() => { expect(steps).toHaveLength(STEPS.length); }, { interval: 5 });
        await service.whenReceiverIdle();
        return { steps: [...steps], asked: [...asked] };
      },
      catchUp: () => service.synchronizeCurrentCatalogHeadFromProviders({
        remotePeerIds: ['peer'],
        scope: { networkId, contextGraphId, subGraphName, authorAddress: current.authorAddress, catalogEra },
      }),
    };
  }

  it.each([
    ['', (work: () => Promise<void>) => work()],
    [', also when the announcements arrive during an exchange', (work: () => Promise<void>) => withCatalogExchange(work)],
  ])('asks once for the first list that is announced and at each step for a later one%s', async (_when, within) => {
    const { announced } = puller();

    await within(async () => {
      expect(await announced(1)).toEqual({ steps: STEPS, asked: STEPS.slice(0, 1) });
      expect(await announced(2)).toEqual({ steps: STEPS, asked: STEPS });
    });
  });

  it('asks once when the node catches up', async () => {
    const { asked, steps, catchUp } = puller();

    await expect(catchUp()).rejects.toThrow('no configured provider was reachable');

    expect(steps).toEqual(STEPS);
    expect(asked).toEqual(STEPS.slice(0, 1));
  });
});
