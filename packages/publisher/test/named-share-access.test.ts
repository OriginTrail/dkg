// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it } from 'vitest';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, contextGraphMetaUri, createGraphKnowledgeAssetScope, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, PrivateContentStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGPublisher, validatePromoteRecoveryBinding, type PromoteRecoveryBinding } from '../src/index.js';
import type { PublisherAssertionPromoteOptions } from '../src/assertion-promote-types.js';
import { computePrivateRootV10 } from '../src/merkle.js';
import { PrivateContentAccessRecords } from '../src/private-content-access.js';
import { namedAccessOfShare } from '../src/promote-recovery-binding.js';
import { finalizeRootlessAssertionForTest } from './_helpers/rootless-lifecycle.js';

const CG = 'named-share-access';
const NAME = 'asset';
const AUTHOR = '0x70997970c51812dc3a010c7d01b50e0d17dc79c8';
const OWNER = 'owner-peer';
const META = contextGraphMetaUri(CG);
const FOR_FRIENDS = { accessPolicy: 'allowList', allowedPeers: ['friend-b', 'friend-a', ' friend-a '] } as const;

describe('the settings that a repeated share names', () => {
  let store: OxigraphStore;
  let publisher: DKGPublisher;
  let records: PrivateContentAccessRecords;
  let asset: Awaited<ReturnType<typeof finalizeRootlessAssertionForTest>>;

  beforeEach(async () => {
    store = new OxigraphStore();
    records = new PrivateContentAccessRecords(store, new PrivateContentStore(store, new GraphManager(store)));
    publisher = new DKGPublisher({ store, chain: new NoChainAdapter(), eventBus: new TypedEventBus(), keypair: await generateEd25519Keypair() });
    const quad = (predicate: string): Quad => ({ subject: 'urn:asset', predicate, object: '"value"', graph: '' });
    await publisher.assertionCreate(CG, NAME, AUTHOR);
    await publisher.assertionWrite(CG, NAME, AUTHOR, [quad('urn:public')]);
    await publisher.assertionWritePrivate(CG, NAME, AUTHOR, [quad('urn:private')]);
    asset = await finalizeRootlessAssertionForTest({ publisher, store, contextGraphId: CG, name: NAME, agentAddress: AUTHOR, assertionVersion: 1 });
  });

  const recorded = () => records.read({ contextGraphId: CG, scope: createGraphKnowledgeAssetScope(asset.kaUal, asset.assertionVersion) });
  const share = (options: PublisherAssertionPromoteOptions) => publisher.assertionPromote(CG, NAME, AUTHOR, { publisherPeerId: OWNER, localOnly: true, ...options });
  const prepare = async (options: PublisherAssertionPromoteOptions) =>
    await publisher.prepareAssertionPromoteRecovery(CG, NAME, AUTHOR, { publisherPeerId: OWNER, ...options }, false) as PromoteRecoveryBinding;

  it('replace those of the first one, and a share that names none leaves them', async () => {
    await share({ accessPolicy: 'public' });
    expect(await recorded()).toMatchObject({ accessPolicy: 'public' });
    await share({ accessPolicy: 'ownerOnly' });
    expect(await recorded()).toEqual({ accessPolicy: 'ownerOnly', allowedPeers: [], publisherPeerId: OWNER });
    // The policy of a public context graph is not a named one.
    await share({ accessPolicy: 'public', accessPolicyNamed: false });
    await share({});
    expect(await recorded()).toMatchObject({ accessPolicy: 'ownerOnly' });
    await share(FOR_FRIENDS);
    expect(await recorded()).toEqual({ accessPolicy: 'allowList', allowedPeers: ['friend-a', 'friend-b'], publisherPeerId: OWNER });
  });

  it('stay with their operation, also when the content gets another number before it is shared', async () => {
    await share(FOR_FRIENDS);
    await share({ accessPolicy: 'ownerOnly' });
    const version = { contextGraphId: CG, scope: createGraphKnowledgeAssetScope(asset.kaUal, asset.assertionVersion) };
    // The record goes by the number of the version.
    await records.forget(version);
    await share({});
    expect(await recorded()).toEqual({ accessPolicy: 'ownerOnly', allowedPeers: [], publisherPeerId: OWNER });
  });

  it('are those that the operation was announced with while no repeated share has named any', async () => {
    const version = { contextGraphId: CG, scope: createGraphKnowledgeAssetScope(asset.kaUal, asset.assertionVersion) };
    const announced = { accessPolicy: 'allowList', allowedPeers: ['friend'], publisherPeerId: OWNER } as const;
    await records.repeatShare(version, META, 'operation one', announced, null);
    expect(await recorded()).toEqual(announced);
    await records.repeatShare(version, META, 'operation one', { ...announced, publisherPeerId: undefined }, { accessPolicy: 'public', allowedPeers: [] });
    expect(await recorded()).toEqual({ accessPolicy: 'public', allowedPeers: [], publisherPeerId: 'unknown' });
    await records.forget(version);
    await records.repeatShare(version, META, 'operation two', announced, undefined);
    expect(await recorded()).toEqual(announced);
  });

  it('are in the binding of a durable share, beside the operation as it was announced', async () => {
    const first = await prepare({ accessPolicy: 'public' });
    expect(first).toMatchObject({ accessPolicyNamed: true, intent: { accessPolicy: 'public' } });
    expect(first).not.toHaveProperty('namedAccess');
    await share({ recoveryBinding: first });
    const again = await prepare(FOR_FRIENDS);
    expect(again).toEqual({ ...first, accessPolicyNamed: undefined, namedAccess: { accessPolicy: 'allowList', allowedPeers: ['friend-a', 'friend-b'] } });
    await share({ recoveryBinding: JSON.parse(JSON.stringify(again)) });
    expect(await recorded()).toMatchObject({ accessPolicy: 'allowList', allowedPeers: ['friend-a', 'friend-b'] });
    const unnamed = await prepare({ accessPolicy: 'public', accessPolicyNamed: false });
    expect(unnamed).not.toHaveProperty('namedAccess');
    await share({ recoveryBinding: unnamed });
    expect(await recorded()).toMatchObject({ accessPolicy: 'allowList' });
  });

  it('are not known for a job of an earlier release, and are none where the caller left them out', async () => {
    const binding = await prepare({ accessPolicy: 'public' });
    expect(namedAccessOfShare({ recoveryBinding: binding })).toEqual({ accessPolicy: 'public', allowedPeers: [] });
    expect(namedAccessOfShare({ recoveryBinding: { ...binding, accessPolicyNamed: false } })).toBeNull();
    expect(namedAccessOfShare({ recoveryBinding: { ...binding, accessPolicyNamed: undefined } })).toBeUndefined();
    expect(namedAccessOfShare({ accessPolicy: 'public', accessPolicyNamed: false })).toBeNull();
    expect(namedAccessOfShare()).toBeNull();
  });

  it.each([
    null, 'public', {}, { accessPolicy: 'public' }, { accessPolicy: 'everyone', allowedPeers: [] }, { accessPolicy: 'allowList', allowedPeers: [] },
    { accessPolicy: 'public', allowedPeers: ['friend'] }, { accessPolicy: 'allowList', allowedPeers: [' '] }, { accessPolicy: 'allowList', allowedPeers: [1] },
  ])('are refused in a binding that is not complete (%j)', async (namedAccess) => {
    const binding = await prepare({ accessPolicy: 'public' });
    expect(() => validatePromoteRecoveryBinding({ ...binding, namedAccess })).toThrow('Missing or invalid immutable share recovery binding');
  });

  it.each([
    ['none', ['0'], 'ownerOnly'],
    ['one', ['1'], 'allowList'],
    ['no count', [], 'allowList'],
    ['two counts', ['0', '1'], 'allowList'],
  ] as const)('are those of the version before only if that has a private part (%s)', async (_case, counts, accessPolicy) => {
    const DKG = 'http://dkg.io/ontology/';
    await store.insert([...counts.map((count) => ['privateTripleCount', count]), ['assertionVersion', '1'], ['publisherPeerId', OWNER], ['accessPolicy', 'public']]
      .map(([predicate, value]) => ({ graph: META, subject: asset.kaUal, predicate: `${DKG}${predicate}`, object: `"${value}"` })));
    await records.record({ contextGraphId: CG, scope: createGraphKnowledgeAssetScope(asset.kaUal, '1') }, { accessPolicy: 'allowList', allowedPeers: ['friend'], publisherPeerId: OWNER });
    expect(await records.resolve({ contextGraphId: CG, ual: asset.kaUal }, META, true, {})).toEqual({
      accessPolicy, publisherPeerId: OWNER, allowedPeers: accessPolicy === 'allowList' ? ['friend'] : [] });
  });

  describe('are not those of a public version before once a share of the content has named others', () => {
    const DKG = 'http://dkg.io/ontology/';
    const next = () => ({ contextGraphId: CG, scope: createGraphKnowledgeAssetScope(asset.kaUal, '2') });
    beforeEach(async () => {
      await store.insert([['privateTripleCount', '1'], ['assertionVersion', '1'], ['publisherPeerId', OWNER]]
        .map(([predicate, value]) => ({ graph: META, subject: asset.kaUal, predicate: `${DKG}${predicate}`, object: `"${value}"` })));
      await records.record({ contextGraphId: CG, scope: createGraphKnowledgeAssetScope(asset.kaUal, '1') }, { accessPolicy: 'public', allowedPeers: [], publisherPeerId: OWNER });
    });
    it.each([
      ['none', undefined, 'public'],
      ['public', { accessPolicy: 'public', allowedPeers: [] }, 'public'],
      ['ownerOnly', { accessPolicy: 'ownerOnly', allowedPeers: [] }, 'ownerOnly'],
      ['allowList', { accessPolicy: 'allowList', allowedPeers: ['friend'] }, 'allowList'],
    ] as const)('(%s)', async (_case, before, accessPolicy) => {
      if (before) await records.record(next(), { ...before, allowedPeers: [...before.allowedPeers], publisherPeerId: OWNER });
      await records.recordShare(next(), META, { publisherPeerId: OWNER });
      expect(await records.read(next())).toMatchObject({ accessPolicy });
      await records.recordShare(next(), META, { accessPolicy: 'public', publisherPeerId: OWNER });
      expect(await records.read(next())).toMatchObject({ accessPolicy: 'public' });
    });
  });

  describe('are those of the version before only if this node holds the private part that was published', () => {
    const DKG = 'http://dkg.io/ontology/';
    const other = `0x${'ab'.repeat(32)}`;
    it.each([
      ['the same', (root: string) => [root], 'allowList', 'allowList'],
      ['the same, without 0x', (root: string) => [root.slice(2).toUpperCase()], 'allowList', 'allowList'],
      ['another', () => [other], 'allowList', 'ownerOnly'],
      ['another', () => [other], 'public', 'ownerOnly'],
      ['another', () => [other], 'ownerOnly', 'ownerOnly'],
      ['two', (root: string) => [root, other], 'allowList', 'ownerOnly'],
      ['none that is known', () => [], 'allowList', 'allowList'],
    ] as const)('(%s root: %s)', async (_case, rootsOf, before, accessPolicy) => {
      const privateStore = new PrivateContentStore(store, new GraphManager(store));
      const scope = createGraphKnowledgeAssetScope(asset.kaUal, '1');
      const root = `0x${Buffer.from(computePrivateRootV10(await privateStore.getKnowledgeAssetPrivateTriples(CG, scope))!).toString('hex')}`;
      await store.insert([...rootsOf(root).map((value) => ['privateMerkleRoot', value]), ['privateTripleCount', '1'], ['assertionVersion', '1'], ['publisherPeerId', OWNER]]
        .map(([predicate, value]) => ({ graph: META, subject: asset.kaUal, predicate: `${DKG}${predicate}`, object: `"${value}"` })));
      await records.record({ contextGraphId: CG, scope }, { accessPolicy: before, allowedPeers: before === 'allowList' ? ['friend'] : [], publisherPeerId: OWNER });
      expect(await records.resolve({ contextGraphId: CG, ual: asset.kaUal }, META, true, {})).toEqual({
        accessPolicy, publisherPeerId: OWNER, allowedPeers: accessPolicy === 'allowList' ? ['friend'] : [] });
    });
  });
});
