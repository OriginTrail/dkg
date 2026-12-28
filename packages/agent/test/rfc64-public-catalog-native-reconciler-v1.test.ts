import {
  computeAuthorCatalogScopeDigestV1,
  type CatalogSealDeploymentProfileV1,
  type Digest32V1,
  type EvmAddressV1,
} from '@origintrail-official/dkg-core';
import { describe, expect, it, vi } from 'vitest';

import type { AppliedCatalogHeadSnapshotV1 } from '../src/rfc64/inventory-v1/index.js';
import { FinalizedVmCompositionErrorV1 } from '../src/rfc64/finalized-vm-composer-v1.js';
import { buildOpenOwnerContextGraphPolicyV1 } from '../src/rfc64/open-catalog-policy-v1.js';
import { classifyRfc64CatalogReconciliationTerminalReasonV1 } from '../src/rfc64/public-catalog-reconciliation-failure-v1.js';
import {
  createRfc64BoundedPublicRootCatalogNativeReconcilerV1,
  createRfc64VerifiedStagedCatalogHeadMemoV1,
  type Rfc64BoundedPublicRootCatalogNativeReceiverClientV1,
  type Rfc64BoundedPublicRootCatalogStagedHeadV1,
} from '../src/rfc64/public-catalog-native-reconciler-v1.js';
import { deriveRfc64PublicOpenCatalogScopeV1 } from '../src/rfc64/public-open-catalog-scope-v1.js';
import {
  Rfc64PublicCatalogNativeReceiverErrorV1,
} from '../src/rfc64/public-catalog-native-receiver-v1.js';
import type {
  Rfc64PublicCatalogHeadAnnouncementV1,
} from '../src/rfc64/public-catalog-transport-v1.js';

const NETWORK_ID = 'otp:20430' as const;
const CONTEXT_GRAPH_ID =
  '0x1111111111111111111111111111111111111111/native-reconciler' as const;
const AUTHOR = '0x2222222222222222222222222222222222222222' as EvmAddressV1;
const KAV10 = '0x3333333333333333333333333333333333333333' as EvmAddressV1;
const HEAD = `0x${'44'.repeat(32)}` as Digest32V1;
const INVENTORY = `0x${'55'.repeat(32)}` as Digest32V1;
const POLICY = `0x${'66'.repeat(32)}` as Digest32V1;
const SIGNATURE_VARIANT = `0x${'77'.repeat(32)}` as Digest32V1;
const DEPLOYMENT = Object.freeze({
  networkId: NETWORK_ID,
  assertedAtChainId: '20430',
  assertedAtKav10Address: KAV10,
}) as CatalogSealDeploymentProfileV1;
const ACCEPTED_POLICY = buildOpenOwnerContextGraphPolicyV1({
  networkId: NETWORK_ID,
  contextGraphId: CONTEXT_GRAPH_ID,
  ownerAddress: AUTHOR,
});

const resolveTrustedCatalogScope = (
  input: Rfc64PublicCatalogHeadAnnouncementV1,
) => deriveRfc64PublicOpenCatalogScopeV1(input, ACCEPTED_POLICY);

function announcement(
  catalogVersion = '0',
  overrides: Partial<Rfc64PublicCatalogHeadAnnouncementV1> = {},
): Rfc64PublicCatalogHeadAnnouncementV1 {
  return Object.freeze({
    kind: 'rfc64-author-catalog-head-availability-v1',
    networkId: NETWORK_ID,
    contextGraphId: CONTEXT_GRAPH_ID,
    subGraphName: null,
    authorAddress: AUTHOR,
    catalogEra: '0',
    catalogVersion,
    policyDigest: POLICY,
    catalogHeadObjectDigest: HEAD,
    signatureVariantDigest: SIGNATURE_VARIANT,
    ...overrides,
  }) as Rfc64PublicCatalogHeadAnnouncementV1;
}

function snapshot(
  input: Rfc64PublicCatalogHeadAnnouncementV1,
  overrides: Partial<AppliedCatalogHeadSnapshotV1> = {},
): AppliedCatalogHeadSnapshotV1 {
  const catalogScopeDigest = computeAuthorCatalogScopeDigestV1({
    networkId: input.networkId,
    contextGraphId: input.contextGraphId,
    governanceChainId: null,
    governanceContractAddress: null,
    ownershipTransitionDigest: null,
    subGraphName: null,
    authorAddress: input.authorAddress,
    era: input.catalogEra,
    bucketCount: '1',
  });
  return {
    catalogScopeDigest,
    authorAddress: input.authorAddress,
    currentCatalogHeadDigest: input.catalogHeadObjectDigest,
    appliedInventoryDigest: INVENTORY,
    catalogVersion: input.catalogVersion,
    inventoryRowCount: input.catalogVersion === '0' ? '0' : '1',
    ...overrides,
  } as AppliedCatalogHeadSnapshotV1;
}

function receiver(
  synchronizeBoundedPublicRootCatalog: Rfc64BoundedPublicRootCatalogNativeReceiverClientV1[
    'synchronizeBoundedPublicRootCatalog'
  ],
): Rfc64BoundedPublicRootCatalogNativeReceiverClientV1 {
  return { synchronizeBoundedPublicRootCatalog };
}

function stagedHead(
  input: Rfc64PublicCatalogHeadAnnouncementV1,
  totalRows: string,
  overrides: Partial<Rfc64BoundedPublicRootCatalogStagedHeadV1> = {},
): Rfc64BoundedPublicRootCatalogStagedHeadV1 {
  return {
    envelope: {
      objectDigest: input.catalogHeadObjectDigest,
      payload: {
        networkId: input.networkId,
        contextGraphId: input.contextGraphId,
        governanceChainId: null,
        governanceContractAddress: null,
        ownershipTransitionDigest: null,
        subGraphName: null,
        authorAddress: input.authorAddress,
        catalogIssuerDelegationDigest: `0x${'12'.repeat(32)}`,
        era: input.catalogEra,
        version: input.catalogVersion,
        previousHeadDigest: input.catalogVersion === '0' ? null : `0x${'13'.repeat(32)}`,
        bucketCount: '1',
        totalRows,
        directoryHeight: '0',
        directoryRootDigest: `0x${'14'.repeat(32)}`,
        issuedAt: '1773900000000',
      },
    } as never,
    signatureVariantDigest: input.signatureVariantDigest,
    ...overrides,
  };
}

describe('RFC-64 bounded public root native reconciler v1', () => {
  it('maps both genesis and successor evidence to applied and passes deployment plus cancellation', async () => {
    const synchronize = vi.fn(async () => ({ inventoryRowCount: 0 } as never));
    const resolveDeployment = vi.fn(async () => DEPLOYMENT);
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(synchronize),
      inventory: { readAppliedCatalogHeadV1: () => null },
      resolveTrustedCatalogScope,
      resolveDeployment,
    });
    const signal = new AbortController().signal;
    const genesis = announcement('0');
    const successor = announcement('1');

    await expect(reconciler.reconcileHead('peer-a', genesis, signal)).resolves.toBe('applied');
    await expect(reconciler.reconcileHead('peer-b', successor, signal)).resolves.toBe('applied');

    expect(resolveDeployment).toHaveBeenNthCalledWith(1, genesis, signal);
    expect(resolveDeployment).toHaveBeenNthCalledWith(2, successor, signal);
    expect(synchronize).toHaveBeenNthCalledWith(
      1,
      'peer-a',
      genesis,
      resolveTrustedCatalogScope(genesis),
      DEPLOYMENT,
      signal,
    );
    expect(synchronize).toHaveBeenNthCalledWith(
      2,
      'peer-b',
      successor,
      resolveTrustedCatalogScope(successor),
      DEPLOYMENT,
      signal,
    );
  });

  it('dedupes only an exact bounded public root applied head', async () => {
    const readAppliedCatalogHeadV1 = vi.fn();
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(vi.fn()),
      inventory: { readAppliedCatalogHeadV1 },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
    });
    const genesis = announcement('0');
    readAppliedCatalogHeadV1.mockReturnValue(snapshot(genesis));

    await expect(reconciler.isHeadSatisfied(genesis)).resolves.toBe(true);
    await expect(reconciler.isHeadSatisfied(announcement('0', {
      policyDigest: `0x${'88'.repeat(32)}` as Digest32V1,
      signatureVariantDigest: `0x${'99'.repeat(32)}` as Digest32V1,
    }))).resolves.toBe(true);

    const successor = announcement('1');
    readAppliedCatalogHeadV1.mockReturnValue(snapshot(successor));
    await expect(reconciler.isHeadSatisfied(successor)).resolves.toBe(true);

    for (const mismatch of [
      { currentCatalogHeadDigest: `0x${'aa'.repeat(32)}` as Digest32V1 },
      { catalogScopeDigest: `0x${'bb'.repeat(32)}` as Digest32V1 },
      { authorAddress: '0xcccccccccccccccccccccccccccccccccccccccc' as EvmAddressV1 },
    ] satisfies Array<Partial<AppliedCatalogHeadSnapshotV1>>) {
      readAppliedCatalogHeadV1.mockReturnValue(snapshot(successor, mismatch));
      await expect(reconciler.isHeadSatisfied(successor)).resolves.toBe(false);
    }
    readAppliedCatalogHeadV1.mockReturnValue(snapshot(successor, { catalogVersion: '2' }));
    await expect(reconciler.isHeadSatisfied(successor)).resolves.toBe(true);

    const expectedScopeDigest = computeAuthorCatalogScopeDigestV1(
      deriveRfc64PublicOpenCatalogScopeV1(successor, ACCEPTED_POLICY),
    );
    expect(readAppliedCatalogHeadV1).toHaveBeenLastCalledWith(expectedScopeDigest, AUTHOR);
    expect(() => deriveRfc64PublicOpenCatalogScopeV1(announcement('1', {
      subGraphName: 'not-root' as never,
    }), ACCEPTED_POLICY)).toThrow('accepted null-governance owner policy');
  });

  it('retires a stale announcement only when a newer same-scope head is durable', async () => {
    const stale = announcement('7', {
      catalogHeadObjectDigest: `0x${'17'.repeat(32)}` as Digest32V1,
    });
    const newer = announcement('8', {
      catalogHeadObjectDigest: `0x${'18'.repeat(32)}` as Digest32V1,
    });
    const readAppliedCatalogHeadV1 = vi.fn(() => snapshot(newer));
    const resolveAppliedHeadReplay = vi.fn(() => ({ kind: 'required' as const }));
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(vi.fn()),
      inventory: { readAppliedCatalogHeadV1 },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
      resolveAppliedHeadReplay,
    });

    await expect(reconciler.isHeadSatisfied(stale)).resolves.toBe(true);
    expect(resolveAppliedHeadReplay).not.toHaveBeenCalled();

    const conflicting = announcement('8', {
      catalogHeadObjectDigest: `0x${'19'.repeat(32)}` as Digest32V1,
    });
    await expect(reconciler.isHeadSatisfied(conflicting)).resolves.toBe(false);
    expect(resolveAppliedHeadReplay).toHaveBeenCalledWith(conflicting);
  });

  it('replays a durable private finalized head when current chain inventory changes', async () => {
    const current = announcement('1');
    const readAppliedCatalogHeadV1 = vi.fn(() => snapshot(current));
    const resolveAppliedHeadReplay = vi.fn(() => ({ kind: 'required' as const }));
    let finalizedChainAssetCount = 1;
    const incomplete = new Rfc64PublicCatalogNativeReceiverErrorV1(
      'catalog-native-receiver-activation',
      'current private finalized VM precommit rejected the durable replay',
      {
        cause: new FinalizedVmCompositionErrorV1(
          'finalized-vm-composition-incomplete',
          'new finalized chain asset has no authorized catalog placement',
        ),
      },
    );
    const synchronize = vi.fn(async () => {
      if (finalizedChainAssetCount > 1) throw incomplete;
      return { inventoryRowCount: 1 } as never;
    });
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(synchronize),
      inventory: { readAppliedCatalogHeadV1 },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
      resolveAppliedHeadReplay,
    });
    const signal = new AbortController().signal;

    await expect(reconciler.isHeadSatisfied(current)).resolves.toBe(false);
    await expect(reconciler.reconcileHead('peer-a', current, signal)).resolves.toBe('applied');

    finalizedChainAssetCount = 2;
    await expect(reconciler.isHeadSatisfied(current)).resolves.toBe(false);
    const failedReplay = reconciler.reconcileHead('peer-a', current, signal);
    await expect(failedReplay).rejects.toBe(incomplete);
    expect(classifyRfc64CatalogReconciliationTerminalReasonV1(incomplete))
      .toBe('no-authorized-provider');
    expect(resolveAppliedHeadReplay).toHaveBeenCalledWith(current);
    expect(readAppliedCatalogHeadV1).toHaveBeenCalledTimes(2);
    expect(synchronize).toHaveBeenCalledTimes(2);
  });

  it('derives a multi-row dedupe count only from the exact staged head variant', async () => {
    const successor = announcement('1');
    const readStagedCatalogHead = vi.fn(async () => stagedHead(successor, '2'));
    const readAppliedCatalogHeadV1 = vi.fn(() => snapshot(successor, {
      inventoryRowCount: '2',
    }));
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(vi.fn()),
      inventory: { readAppliedCatalogHeadV1 },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
      stagedCatalogHeads: { read: readStagedCatalogHead },
    });

    await expect(reconciler.isHeadSatisfied(successor)).resolves.toBe(true);
    expect(readStagedCatalogHead).toHaveBeenCalledWith(successor);
    // A provider without a peek: the synchronous check cannot tell.
    expect(reconciler.isHeadKnownSatisfied!(successor)).toBe(false);
    expect(readStagedCatalogHead).toHaveBeenCalledTimes(1);

    readStagedCatalogHead.mockResolvedValueOnce(stagedHead(successor, '3'));
    await expect(reconciler.isHeadSatisfied(successor)).resolves.toBe(false);

    readStagedCatalogHead.mockResolvedValueOnce(stagedHead(successor, '2', {
      signatureVariantDigest: `0x${'ab'.repeat(32)}` as Digest32V1,
    }));
    await expect(reconciler.isHeadSatisfied(successor)).resolves.toBe(false);

    readStagedCatalogHead.mockResolvedValueOnce(null);
    await expect(reconciler.isHeadSatisfied(successor)).resolves.toBe(false);

    const legacyOnly = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(vi.fn()),
      inventory: { readAppliedCatalogHeadV1 },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
    });
    await expect(legacyOnly.isHeadSatisfied(successor)).resolves.toBe(false);
  });

  it('dedupes an exact zero-row successor with and without staged-head support', async () => {
    const successor = announcement('2');
    const readAppliedCatalogHeadV1 = vi.fn(() => snapshot(successor, {
      inventoryRowCount: '0',
    }));
    const readStagedCatalogHead = vi.fn(async () => stagedHead(successor, '0'));
    const withStagedHead = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(vi.fn()),
      inventory: { readAppliedCatalogHeadV1 },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
      stagedCatalogHeads: { read: readStagedCatalogHead },
    });

    await expect(withStagedHead.isHeadSatisfied(successor)).resolves.toBe(true);
    expect(readStagedCatalogHead).toHaveBeenCalledWith(successor);

    const legacyOnly = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(vi.fn()),
      inventory: { readAppliedCatalogHeadV1 },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
    });
    await expect(legacyOnly.isHeadSatisfied(successor)).resolves.toBe(true);

    readAppliedCatalogHeadV1.mockReturnValueOnce(snapshot(successor, {
      inventoryRowCount: '2',
    }));
    await expect(legacyOnly.isHeadSatisfied(successor)).resolves.toBe(false);
  });

  it('rejects a staged-head provider without a reader or with a non-function peek', () => {
    const read = vi.fn(async () => null);
    const options = (stagedCatalogHeads: unknown) => ({
      nativeReceiver: receiver(vi.fn()),
      inventory: { readAppliedCatalogHeadV1: () => null },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
      stagedCatalogHeads,
    }) as Parameters<typeof createRfc64BoundedPublicRootCatalogNativeReconcilerV1>[0];
    for (const invalid of [null, {}, { read: 'read' }, { read, peek: 'peek' }, { peek: read }]) {
      expect(() => createRfc64BoundedPublicRootCatalogNativeReconcilerV1(options(invalid)))
        .toThrow(TypeError);
    }
    for (const valid of [undefined, { read }, { read, peek: undefined }, { read, peek: () => null }]) {
      expect(() => createRfc64BoundedPublicRootCatalogNativeReconcilerV1(options(valid)))
        .not.toThrow();
    }
  });

  it('maps only the explicit native not-found error and propagates all other failures', async () => {
    const notFound = new Rfc64PublicCatalogNativeReceiverErrorV1(
      'catalog-native-receiver-not-found',
      'missing',
    );
    const synchronize = vi.fn(async () => { throw notFound; });
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(synchronize),
      inventory: { readAppliedCatalogHeadV1: () => null },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
    });
    const signal = new AbortController().signal;

    await expect(reconciler.reconcileHead('peer-a', announcement(), signal))
      .resolves.toBe('not-found');

    const historyFailure = new Rfc64PublicCatalogNativeReceiverErrorV1(
      'catalog-native-receiver-history',
      'fork',
    );
    synchronize.mockRejectedValueOnce(historyFailure);
    await expect(reconciler.reconcileHead('peer-a', announcement(), signal))
      .rejects.toBe(historyFailure);

    const integrityFailure = new Error('deployment binding changed');
    synchronize.mockRejectedValueOnce(integrityFailure);
    await expect(reconciler.reconcileHead('peer-a', announcement(), signal))
      .rejects.toBe(integrityFailure);
  });

  it('propagates deployment and cancellation failures without entering the native receiver', async () => {
    const synchronize = vi.fn();
    const deploymentFailure = new Error('trusted deployment unavailable');
    const resolveDeployment = vi.fn(async () => { throw deploymentFailure; });
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(synchronize),
      inventory: { readAppliedCatalogHeadV1: () => null },
      resolveTrustedCatalogScope,
      resolveDeployment,
    });
    const signal = new AbortController().signal;
    await expect(reconciler.reconcileHead('peer-a', announcement(), signal))
      .rejects.toBe(deploymentFailure);
    expect(synchronize).not.toHaveBeenCalled();

    const controller = new AbortController();
    const cancellation = new Error('closing');
    controller.abort(cancellation);
    await expect(reconciler.reconcileHead('peer-a', announcement(), controller.signal))
      .rejects.toBe(cancellation);
    expect(resolveDeployment).toHaveBeenCalledTimes(1);
    expect(synchronize).not.toHaveBeenCalled();
  });

  it('answers an exact applied head from a verified staged head without a second read', async () => {
    const applied = announcement('1');
    const readAppliedCatalogHeadV1 = vi.fn(() => snapshot(applied, {
      inventoryRowCount: '2',
    }));
    const readVerifiedStagedHead = vi.fn(async (input: Rfc64PublicCatalogHeadAnnouncementV1) => (
      stagedHead(input, '2')
    ));
    const staged = createRfc64VerifiedStagedCatalogHeadMemoV1(readVerifiedStagedHead);
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(vi.fn()),
      inventory: { readAppliedCatalogHeadV1 },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
      stagedCatalogHeads: staged,
    });

    // Nothing verified yet: the synchronous check cannot tell and reads nothing.
    expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(false);
    expect(readVerifiedStagedHead).not.toHaveBeenCalled();

    await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(true);
    expect(readVerifiedStagedHead).toHaveBeenCalledTimes(1);

    for (let connect = 0; connect < 5; connect += 1) {
      expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(true);
      await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(true);
    }
    expect(readVerifiedStagedHead).toHaveBeenCalledTimes(1);
    // The applied row is still read on every check: a head replaced or
    // removed since is seen at once.
    expect(readAppliedCatalogHeadV1).toHaveBeenCalledTimes(12);

    readAppliedCatalogHeadV1.mockReturnValue(snapshot(applied, { inventoryRowCount: '3' }));
    expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(false);
    await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(false);
    readAppliedCatalogHeadV1.mockReturnValue(null);
    expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(false);
    readAppliedCatalogHeadV1.mockReturnValue(snapshot(applied, {
      inventoryRowCount: '2',
      currentCatalogHeadDigest: `0x${'ac'.repeat(32)}` as Digest32V1,
    }));
    expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(false);
    expect(readVerifiedStagedHead).toHaveBeenCalledTimes(1);
  });

  it('never proves a new, conflicting, other-variant, or precommit-bound head satisfied', async () => {
    const applied = announcement('1');
    const readAppliedCatalogHeadV1 = vi.fn(() => snapshot(applied, {
      inventoryRowCount: '2',
    }));
    const readVerifiedStagedHead = vi.fn(async (input: Rfc64PublicCatalogHeadAnnouncementV1) => (
      stagedHead(input, '2')
    ));
    const staged = createRfc64VerifiedStagedCatalogHeadMemoV1(readVerifiedStagedHead);
    let requiresPrecommit = false;
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(vi.fn()),
      inventory: { readAppliedCatalogHeadV1 },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
      stagedCatalogHeads: staged,
      resolveAppliedHeadReplay: () => ({ kind: requiresPrecommit ? 'required' : 'none' }),
    });
    await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(true);
    expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(true);

    const newer = announcement('2', {
      catalogHeadObjectDigest: `0x${'a2'.repeat(32)}` as Digest32V1,
    });
    const conflicting = announcement('1', {
      catalogHeadObjectDigest: `0x${'a1'.repeat(32)}` as Digest32V1,
    });
    const otherVariant = announcement('1', {
      signatureVariantDigest: `0x${'a3'.repeat(32)}` as Digest32V1,
    });
    for (const candidate of [newer, conflicting, otherVariant]) {
      expect(reconciler.isHeadKnownSatisfied!(candidate)).toBe(false);
    }
    expect(readVerifiedStagedHead).toHaveBeenCalledTimes(1);
    // The full check still reads and verifies each of them.
    await expect(reconciler.isHeadSatisfied(newer)).resolves.toBe(false);
    await expect(reconciler.isHeadSatisfied(conflicting)).resolves.toBe(false);
    await expect(reconciler.isHeadSatisfied(otherVariant)).resolves.toBe(true);
    expect(readVerifiedStagedHead.mock.calls.map(([input]) => input)).toEqual([
      applied,
      newer,
      conflicting,
      otherVariant,
    ]);

    // An older announcement is durably dominated with or without a staged head.
    expect(reconciler.isHeadKnownSatisfied!(announcement('0', {
      catalogHeadObjectDigest: `0x${'a0'.repeat(32)}` as Digest32V1,
    }))).toBe(true);

    requiresPrecommit = true;
    await expect(reconciler.isHeadDurablySatisfied!(applied)).resolves.toBe(false);
    expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(false);
    await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(false);

    requiresPrecommit = false;
    await expect(reconciler.isHeadDurablySatisfied!(applied)).resolves.toBe(true);
    readAppliedCatalogHeadV1.mockImplementation(() => {
      throw new Error('inventory unavailable');
    });
    expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(false);
    await expect(reconciler.isHeadSatisfied(applied)).rejects.toThrow('inventory unavailable');
  });

  it('replays an exact applied head while a late legacy boundary remains', async () => {
    const applied = announcement('1');
    let lateBoundaryCount = 0;
    const synchronize = vi.fn(async () => {
      lateBoundaryCount = 0;
      return { inventoryRowCount: 1 } as never;
    });
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(synchronize),
      inventory: { readAppliedCatalogHeadV1: () => snapshot(applied) },
      resolveTrustedCatalogScope,
      resolveDeployment: async () => DEPLOYMENT,
      stagedCatalogHeads: createRfc64VerifiedStagedCatalogHeadMemoV1(async () => (
        stagedHead(applied, '1')
      )),
      resolveAppliedHeadReplay: () => lateBoundaryCount > 0 ? { kind: 'cleanup', revision: 'one' } : { kind: 'none' },
    });

    await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(true);
    lateBoundaryCount = 1;
    expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(false);
    await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(false);
    await expect(reconciler.reconcileHead('peer-a', applied, new AbortController().signal))
      .resolves.toBe('applied');
    expect(synchronize).toHaveBeenCalledOnce();
    await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(true);
  });

  it('bounds successful cleanup replays until the marker generation changes or a minute passes', async () => {
    const applied = announcement('1');
    let revision = 'one';
    const synchronize = vi.fn(async () => ({ inventoryRowCount: 1 }) as never);
    const reconciler = createRfc64BoundedPublicRootCatalogNativeReconcilerV1({
      nativeReceiver: receiver(synchronize), inventory: { readAppliedCatalogHeadV1: () => snapshot(applied) },
      resolveTrustedCatalogScope, resolveDeployment: async () => DEPLOYMENT,
      resolveAppliedHeadReplay: () => ({ kind: 'cleanup', revision }),
    });
    vi.useFakeTimers();
    try {
      await expect(reconciler.isHeadDurablySatisfied!(applied)).resolves.toBe(true);
      await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(false);
      await reconciler.reconcileHead('peer', applied, new AbortController().signal);
      for (let hint = 0; hint < 50; hint++) {
        expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(true);
        await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(true);
      }
      // A same-count replacement is new work, not a count-based cache hit.
      revision = 'two';
      await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(false);
      synchronize.mockRejectedValueOnce(new Error('failed cleanup'));
      await expect(reconciler.reconcileHead('peer', applied, new AbortController().signal)).rejects.toThrow('failed cleanup');
      await expect(reconciler.isHeadSatisfied(applied)).resolves.toBe(false);
      await reconciler.reconcileHead('peer', applied, new AbortController().signal);
      await vi.advanceTimersByTimeAsync(59_999);
      expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(true);
      await vi.advanceTimersByTimeAsync(1);
      expect(reconciler.isHeadKnownSatisfied!(applied)).toBe(false);
      const conflicting = announcement('1', { catalogHeadObjectDigest: `0x${'19'.repeat(32)}` as Digest32V1 });
      await expect(reconciler.isHeadDurablySatisfied!(conflicting)).resolves.toBe(false);
    } finally { vi.useRealTimers(); }
  });

  it('remembers only exact verified staged heads, within its bound', async () => {
    const first = announcement('1');
    const second = announcement('1', {
      catalogHeadObjectDigest: `0x${'b2'.repeat(32)}` as Digest32V1,
    });
    const third = announcement('1', {
      catalogHeadObjectDigest: `0x${'b3'.repeat(32)}` as Digest32V1,
    });
    let result: 'head' | 'null' | 'mismatch' | 'throw' = 'null';
    const read = vi.fn(async (input: Rfc64PublicCatalogHeadAnnouncementV1) => {
      if (result === 'throw') throw new Error('unreadable');
      if (result === 'null') return null;
      return stagedHead(input, '1', result === 'mismatch'
        ? { signatureVariantDigest: `0x${'b9'.repeat(32)}` as Digest32V1 }
        : {});
    });
    const memo = createRfc64VerifiedStagedCatalogHeadMemoV1(read, 2);

    await expect(memo.read(first)).resolves.toBeNull();
    result = 'throw';
    await expect(memo.read(first)).rejects.toThrow('unreadable');
    result = 'mismatch';
    await expect(memo.read(first)).resolves.toMatchObject({
      signatureVariantDigest: `0x${'b9'.repeat(32)}`,
    });
    expect(memo.peek(first)).toBeNull();
    result = 'head';
    const remembered = await memo.read(first);
    expect(memo.peek(first)).toBe(remembered);
    await expect(memo.read(first)).resolves.toBe(remembered);
    expect(read).toHaveBeenCalledTimes(4);

    await memo.read(second);
    expect(memo.peek(first)).toBe(remembered);
    // `first` was used last, so `second` is the one the bound evicts.
    await memo.read(third);
    expect(memo.peek(second)).toBeNull();
    expect(memo.peek(first)).toBe(remembered);
    expect(memo.peek(third)).not.toBeNull();
    expect(() => createRfc64VerifiedStagedCatalogHeadMemoV1(read, 0)).toThrow(TypeError);
  });
});
