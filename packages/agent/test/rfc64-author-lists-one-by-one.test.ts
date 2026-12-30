import type { EvmAddressV1 } from '@origintrail-official/dkg-core';
import { describe, expect, it } from 'vitest';

import {
  noteOwnMemberInExchange,
  ownMemberInExchange,
  withCatalogExchange,
} from '../src/internal/catalog-exchange.js';
import { Rfc64PublicCatalogReceiverV1 } from '../src/rfc64/public-catalog-receiver-v1.js';
import type { Rfc64PublicCatalogHeadAnnouncementV1 } from '../src/rfc64/public-catalog-transport-v1.js';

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
