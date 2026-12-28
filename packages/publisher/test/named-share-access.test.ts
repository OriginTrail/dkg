// SPDX-License-Identifier: Apache-2.0
import { beforeEach, describe, expect, it } from 'vitest';
import { NoChainAdapter } from '@origintrail-official/dkg-chain';
import { TypedEventBus, contextGraphMetaUri, createGraphKnowledgeAssetScope, generateEd25519Keypair } from '@origintrail-official/dkg-core';
import { GraphManager, OxigraphStore, PrivateContentStore, type Quad } from '@origintrail-official/dkg-storage';
import { DKGPublisher, validatePromoteRecoveryBinding, type PromoteRecoveryBinding } from '../src/index.js';
import type { PublisherAssertionPromoteOptions } from '../src/assertion-promote-types.js';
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
});
