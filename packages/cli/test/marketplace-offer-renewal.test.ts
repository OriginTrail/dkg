// SPDX-License-Identifier: Apache-2.0

/**
 * A seller's offer through several versions, on a real agent, publisher and store. The chain answers without a node.
 * An update goes all the way: seal, share, version check, published copy and confirmed record.
 */
import { describe, expect, it, vi } from 'vitest';
vi.mock('@origintrail-official/dkg-agent', () => import('../../agent/src/index.js'));
vi.mock('@origintrail-official/dkg-publisher', () => import('../../publisher/src/index.js'));
import { contextGraphAssertionUri } from '@origintrail-official/dkg-core';
import { VM_CURRENT_ASSERTION_PRED } from '@origintrail-official/dkg-publisher';
import { GRAPH, META, NAME, lifecycle, offer, startSeller, wallet } from './_helpers/offer-seller.js';

describe('renewing a published offer under its name', () => {
  it('updates the price twice and renews the term on one asset', async () => {
    const seller = await startSeller();
    const { kaId } = await seller.publish(offer(1));
    for (const next of [offer(2), offer(3), offer(4, { price: 3, validUntilEpoch: 24 })]) {
      expect(await seller.publish(next)).toEqual({ kaId });
      expect(await seller.published()).toEqual(seller.terms(next));
    }
    expect(await seller.version()).toEqual(['4']);
    // The last version still opens the verified way, for a caller that wants its content.
    expect(await seller.pull()).toMatchObject({ assertionVersion: '4', kaUal: expect.any(String) });
    await seller.store.close();
  });

  it('renews an offer whose published copy no longer matches its seal, and takes nothing from that copy', async () => {
    const seller = await startSeller();
    const { kaId } = await seller.publish(offer(1));
    await seller.publish(offer(2));
    await seller.changePublishedCopy();
    await expect(seller.pull()).rejects.toThrow(/Merkle mismatch: seal=0x[0-9a-f]{64}, vm-memory=0x/);

    expect(await seller.publish(offer(3))).toEqual({ kaId });
    expect(await seller.published()).toEqual(seller.terms(offer(3)));
    expect(await seller.version()).toEqual(['3']);
    expect(await seller.publish(offer(4, { validUntilEpoch: 24 }))).toEqual({ kaId });
    await seller.store.close();
  });

  // Every offer has as many statements as the one before it. So a good copy without its own seal is compared with the
  // archived seal of an earlier version, and fails like a changed copy does.
  it('renews an offer whose published copy is good but has lost its seal', async () => {
    const seller = await startSeller();
    const { kaId } = await seller.publish(offer(1));
    await seller.publish(offer(2));
    await seller.store.deleteByPattern({ graph: META, subject: contextGraphAssertionUri(GRAPH, wallet.address, NAME) });
    expect(await seller.published()).toEqual(seller.terms(offer(2)));
    await expect(seller.pull()).rejects.toThrow(/Merkle mismatch: seal=0x[0-9a-f]{64}, vm-memory=0x/);

    expect(await seller.publish(offer(3))).toEqual({ kaId });
    expect(await seller.published()).toEqual(seller.terms(offer(3)));
    expect(await seller.version()).toEqual(['3']);
    await seller.store.close();
  });

  it('renews an offer after an update that got no confirmations and one that the chain rejected', async () => {
    const seller = await startSeller();
    const { kaId } = await seller.publish(offer(1));
    seller.chain.failNext = new Error('too few confirmations');
    await expect(seller.publish(offer(2))).rejects.toThrow('too few confirmations');
    seller.chain.failNext = Object.assign(new Error('rejected'), { revert: { name: 'InvalidAuthorSignature' } });
    await expect(seller.publish(offer(3))).rejects.toThrow('was not confirmed on chain (failed)');
    expect(await seller.published()).toEqual(seller.terms(offer(1)));

    expect(await seller.publish(offer(4))).toEqual({ kaId });
    expect(await seller.published()).toEqual(seller.terms(offer(4)));
    expect(await seller.version()).toEqual(['2']);
    await seller.store.close();
  });

  it('keeps the seal of the published version when the new version is never published', async () => {
    const seller = await startSeller();
    await seller.publish(offer(1));
    await seller.publish(offer(2));
    await seller.agent.assertion.reopenEmpty(GRAPH, NAME);
    expect(await seller.agent.assertion.query(GRAPH, NAME)).toEqual([]);
    expect(await seller.pull()).toMatchObject({ assertionVersion: '2', seeded: offer(2).length });
    expect(seller.terms(await seller.agent.assertion.query(GRAPH, NAME))).toEqual(seller.terms(offer(2)));
    await seller.store.close();
  });

  const DKG = 'http://dkg.io/ontology/';
  it.each([
    ['no published pointer', lifecycle, VM_CURRENT_ASSERTION_PRED, []],
    ['two published pointers', lifecycle, VM_CURRENT_ASSERTION_PRED, [`"${'ab'.repeat(32)}"`, `"${'cd'.repeat(32)}"`]],
    ['a pointer that is no root', lifecycle, VM_CURRENT_ASSERTION_PRED, ['"latest"']],
    ['a reservation of another asset', lifecycle, `${DKG}reservedUal`, [`"did:dkg:mock:31337/${wallet.address.toLowerCase()}/999"`]],
    ['a newer share', lifecycle, `${DKG}memoryLayer`, ['"SWM"']],
    ['no version', lifecycle, `${DKG}assertionVersion`, []],
    ['a record that is not confirmed', undefined, `${DKG}status`, ['"tentative"']],
  ] as const)('refuses to reopen an asset with %s, and writes nothing', async (_what, subject, predicate, objects) => {
    const seller = await startSeller();
    await seller.publish(offer(1));
    const target = subject ?? (await seller.agent.assertion.history(GRAPH, NAME)).reservedUal;
    await seller.store.deleteByPattern({ graph: META, subject: target, predicate });
    await seller.store.insert(objects.map(object => ({ graph: META, subject: target, predicate, object })));
    const before = await seller.everything();
    await expect(seller.agent.assertion.reopenEmpty(GRAPH, NAME)).rejects.toThrow();
    expect(await seller.everything()).toEqual(before);
    await seller.store.close();
  });
});
