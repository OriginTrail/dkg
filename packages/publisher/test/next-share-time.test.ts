// SPDX-License-Identifier: Apache-2.0

/** Of two shares of one version every node keeps the later one, so the next share of an asset is never as old as the last. */
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore } from '@origintrail-official/dkg-storage';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DKGPublisher, resolveKnowledgeAssetWorkspaceHead, type PromoteRecoveryBinding } from '../src/index.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

const CG = 'next-share-time';
const AUTHOR = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const T0 = Date.parse('2026-01-01T00:00:00.000Z');
const HOUR = 3_600_000;

describe('the time of the next share', () => {
  let store: OxigraphStore;
  let publisher: DKGPublisher;
  let now: number;
  beforeEach(async () => {
    now = T0;
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    store = new OxigraphStore();
    publisher = new DKGPublisher({ store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair() });
  });
  afterEach(() => { vi.restoreAllMocks(); return store.close(); });

  /** A finalized draft with new content; the first one makes the asset. */
  async function draft(name: string, value: string, isFirst: boolean): Promise<string> {
    if (isFirst) await publisher.assertionCreate(CG, name, AUTHOR);
    else await publisher.assertionPullFrom(CG, name, AUTHOR, 'swm');
    await publisher.assertionWrite(CG, name, AUTHOR, [{ subject: `urn:${name}`, predicate: 'urn:value', object: `"${value}"`, graph: '' }]);
    return (await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name, agentAddress: AUTHOR, assertionVersion: 1 })).kaUal;
  }
  async function shared(name: string, value: string, isFirst = false): Promise<number> {
    const kaUal = await draft(name, value, isFirst);
    await publisher.assertionPromote(CG, name, AUTHOR, { publisherPeerId: 'peer' });
    const head = await resolveKnowledgeAssetWorkspaceHead({ store, graphManager: new GraphManager(store), contextGraphId: CG, kaUal });
    return Number(head!.publishedAt);
  }

  it('is now, and a millisecond after the share that the node holds when that is as late', async () => {
    expect(await shared('asset', 'one', true)).toBe(T0);
    expect(await shared('asset', 'two')).toBe(T0 + 1);
    now = T0 - HOUR;
    expect(await shared('asset', 'three')).toBe(T0 + 2);
    now = T0 + HOUR;
    expect(await shared('asset', 'four')).toBe(T0 + HOUR);
  });

  it('does not depend on other assets', async () => {
    expect(await shared('asset', 'one', true)).toBe(T0);
    now = T0 - HOUR;
    expect(await shared('other', 'one', true)).toBe(T0 - HOUR);
  });

  it('is given in the same way to a share that is prepared for the queue', async () => {
    await shared('asset', 'one', true);
    now = T0 - HOUR;
    await draft('asset', 'two', false);
    const { intent } = await publisher.prepareAssertionPromoteRecovery(CG, 'asset', AUTHOR, { publisherPeerId: 'peer' }, false) as PromoteRecoveryBinding;
    expect(intent.timestampMs).toBe(T0 + 1);
  });
});
