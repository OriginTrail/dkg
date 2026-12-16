// SPDX-License-Identifier: Apache-2.0
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MockChainAdapter } from '@origintrail-official/dkg-chain';
import {
  TypedEventBus, generateEd25519Keypair, computeCanonicalGraphScopedAuthorSealDigestV1,
  assertionLifecycleUri, contextGraphMetaUri,
} from '@origintrail-official/dkg-core';
import { OxigraphStore } from '@origintrail-official/dkg-storage';
import { DKGPublisher } from '../src/dkg-publisher.js';
import { readAssertionPromoteEvidence } from '../src/assertion-promote-evidence.js';
import { readOrdinarySwmObservationIntent, type PreparedSwmObservation } from '../src/ordinary-swm-observation.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

const AUTHOR = '0x1234567890abcdef1234567890abcdef12345678';
const CG = `${AUTHOR}/ordinary-observation`;
const NAME = 'asset';
const stores: OxigraphStore[] = [];
afterEach(async () => { for (const store of stores.splice(0)) await store.close(); });

function marker(prepared: PreparedSwmObservation) {
  return { contextGraphId: CG, subGraphName: null, authorAddress: AUTHOR,
    assertionCoordinate: NAME, sealDigest: computeCanonicalGraphScopedAuthorSealDigestV1(prepared.seal),
    shareOperationId: prepared.shareOperationId };
}

async function fixture(retain: (prepared: PreparedSwmObservation) => Promise<'durable' | void>) {
  const store = new OxigraphStore(); stores.push(store);
  const publisher = new DKGPublisher({ store, chain: new MockChainAdapter(),
    eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair(),
    retainPreparedSwmObservation: retain });
  await publisher.assertionCreate(CG, NAME, AUTHOR);
  await publisher.assertionWrite(CG, NAME, AUTHOR, [{ subject: 'urn:asset', predicate: 'urn:value', object: '"value"' }]);
  const finalized = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AUTHOR });
  return { store, publisher, finalized, promote: () => publisher.assertionPromote(CG, NAME, AUTHOR) };
}

describe('ordinary local observation ownership before SWM commit', () => {
  it('awaits durable retention after the immutable intent but before SWM can change', async () => {
    let release!: () => void;
    const retained = vi.fn(async (prepared: PreparedSwmObservation) => {
      expect(await readOrdinarySwmObservationIntent(f.store, marker(prepared))).toBe('pending');
      expect(await f.store.countQuads(f.finalized.sharedGraphUri)).toBe(0);
      await new Promise<void>(resolve => { release = resolve; });
    });
    const f = await fixture(retained);
    const promoting = f.promote();
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(await f.store.countQuads(f.finalized.sharedGraphUri)).toBe(0);
    release();
    const result = await promoting;
    expect(result.shareEvidence?.shareOperationId).toBe(retained.mock.calls[0]![0].shareOperationId);
    expect(await f.store.countQuads(f.finalized.sharedGraphUri)).toBe(1);
  });

  it('does not commit when durable retention fails and reuses the exact intent on retry', async () => {
    const retained = vi.fn<(prepared: PreparedSwmObservation) => Promise<void>>()
      .mockRejectedValueOnce(new Error('disk full')).mockResolvedValue(undefined);
    const f = await fixture(retained);
    await expect(f.promote()).rejects.toThrow('disk full');
    expect(await f.store.countQuads(f.finalized.sharedGraphUri)).toBe(0);
    expect(await f.publisher.hasSwmShareComplete(CG, NAME, AUTHOR)).toBe(false);
    await f.promote();
    expect(retained.mock.calls[1]![0]).toEqual(retained.mock.calls[0]![0]);
  });

  it.each(['resolve', 'reject'] as const)('does not confirm externally before retention can %s', async outcome => {
    let release!: () => void;
    let reject!: (error: Error) => void;
    const retained = vi.fn(() => new Promise<'durable'>((resolve, fail) => {
      release = () => resolve('durable'); reject = fail;
    }));
    const f = await fixture(retained);
    const confirm = vi.fn(async () => ({ applied: true }));
    const promoting = f.publisher.assertionPromote(CG, NAME, AUTHOR, {
      publisherPeerId: '12D3KooWQz2bQbQueABKRSjV9koF8VYsXk5TdCsUmPf5zAEZg3q6',
      confirmBeforeCommit: confirm,
    });
    // Attach rejection handling before releasing the deliberately blocked callback.
    const settled = promoting.then(result => ({ result }), error => ({ error }));
    await vi.waitFor(() => expect(release).toBeTypeOf('function'));
    expect(confirm).not.toHaveBeenCalled();
    expect(await f.store.countQuads(f.finalized.sharedGraphUri)).toBe(0);
    if (outcome === 'reject') {
      reject(new Error('retention failed'));
      expect(await settled).toMatchObject({ error: new Error('retention failed') });
      expect(confirm).not.toHaveBeenCalled();
      expect(await f.store.countQuads(f.finalized.sharedGraphUri)).toBe(0);
    } else {
      release();
      expect(await settled).toMatchObject({ result: { swmObservationOwner: 'durable' } });
      expect(confirm).toHaveBeenCalledOnce();
      expect(await f.store.countQuads(f.finalized.sharedGraphUri)).toBe(1);
    }
  });

  it('leaves local-only captures with no signed-inventory observation obligation', async () => {
    const retained = vi.fn(async () => undefined);
    const f = await fixture(retained);
    await f.publisher.assertionPromote(CG, NAME, AUTHOR, { localOnly: true });
    expect(retained).not.toHaveBeenCalled();
  });

  it('leaves a bound job with its existing durable recovery owner', async () => {
    const retained = vi.fn<(prepared: PreparedSwmObservation) => Promise<void>>()
      .mockRejectedValueOnce(new Error('interrupted'));
    const f = await fixture(retained);
    await expect(f.promote()).rejects.toThrow('interrupted');
    const operation = (await readAssertionPromoteEvidence(f.store, CG, NAME, AUTHOR)).readOperation();
    if (operation.kind !== 'complete') throw new Error('missing operation');
    const prepared = retained.mock.calls[0]![0]; retained.mockClear();
    await f.publisher.assertionPromote(CG, NAME, AUTHOR, { recoveryBinding: { version: 1,
      sealDigest: marker(prepared).sealDigest, intent: operation.intent, inventoryRequired: true } });
    expect(retained).not.toHaveBeenCalled();
  });

  it('excludes replaced, missing and legacy intents, but retains malformed evidence for diagnosis', async () => {
    const retained = vi.fn<(prepared: PreparedSwmObservation) => Promise<void>>()
      .mockRejectedValue(new Error('interrupted'));
    const f = await fixture(retained);
    await expect(f.promote()).rejects.toThrow('interrupted');
    const identity = marker(retained.mock.calls[0]![0]);
    expect(await readOrdinarySwmObservationIntent(f.store, { ...identity, shareOperationId: 'other' })).toBe('superseded');
    expect(await readOrdinarySwmObservationIntent(f.store, { ...identity, sealDigest: `0x${'ff'.repeat(32)}` })).toBe('superseded');
    const pattern = { graph: contextGraphMetaUri(CG), subject: assertionLifecycleUri(CG, AUTHOR, NAME),
      predicate: 'http://dkg.io/ontology/promoteOperationIntent' };
    await f.store.deleteByPattern(pattern);
    expect(await readOrdinarySwmObservationIntent(f.store, identity)).toBe('superseded');
    await f.store.insert([{ ...pattern, object: '"malformed"' }]);
    await expect(readOrdinarySwmObservationIntent(f.store, identity)).rejects.toThrow();
    await f.store.deleteByPattern({ graph: pattern.graph, subject: pattern.subject });
    expect(await readOrdinarySwmObservationIntent(f.store, identity)).toBe('superseded');
  });
});
