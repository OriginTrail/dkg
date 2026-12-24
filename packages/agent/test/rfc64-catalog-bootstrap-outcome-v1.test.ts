// SPDX-License-Identifier: Apache-2.0

import { FinalizedVmChainInventoryLimitErrorV1 } from '@origintrail-official/dkg-chain';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  Rfc64CatalogBootstrapOwnerV1,
  classifyRfc64CatalogBootstrapFailureV1,
} from '../src/dkg-agent-rfc64-catalog-bootstrap.js';
import {
  Rfc64CatalogReconciliationTerminalErrorV1,
  Rfc64CatalogSynchronizationErrorV1,
} from '../src/index.js';
import { FinalizedVmCompositionErrorV1 } from '../src/rfc64/finalized-vm-composer-v1.js';
import { Rfc64PublicCatalogNativeReceiverErrorV1 } from '../src/rfc64/public-catalog-native-receiver-v1.js';
import {
  Rfc64CatalogProviderFailureAggregateV1,
  classifyRfc64CatalogReconciliationTerminalReasonV1,
} from '../src/rfc64/public-catalog-reconciliation-failure-v1.js';

describe('RFC-64 catalog bootstrap terminal outcome v1', () => {
  it('distinguishes absence, ordinary failure, and typed private VM incompleteness', () => {
    expect(classifyRfc64CatalogBootstrapFailureV1(true, null)).toEqual({
      outcome: 'not-found',
      completionReason: null,
    });
    expect(classifyRfc64CatalogBootstrapFailureV1(true, new Error('RPC failed'))).toEqual({
      outcome: 'failed',
      completionReason: null,
    });
    const knownIncomplete = new Rfc64CatalogReconciliationTerminalErrorV1({
      outcome: 'failed',
      error: new Rfc64PublicCatalogNativeReceiverErrorV1(
        'catalog-native-receiver-incomplete',
        'current private finalized reconciliation is incomplete',
      ),
    });
    expect(classifyRfc64CatalogBootstrapFailureV1(false, knownIncomplete)).toEqual({
      outcome: 'failed',
      completionReason: null,
    });
    expect(classifyRfc64CatalogBootstrapFailureV1(true, knownIncomplete)).toEqual({
      outcome: 'known-incomplete',
      completionReason: 'no-authorized-provider',
    });
  });

  it('reports a private graph past the pinned-scan limit as known-incomplete with its own reason (GH#3134)', () => {
    const synchronizationFailure = new Rfc64CatalogReconciliationTerminalErrorV1({
      outcome: 'failed',
      error: new Rfc64PublicCatalogNativeReceiverErrorV1(
        'catalog-native-receiver-activation',
        'the exact precommit failed',
        { cause: new FinalizedVmChainInventoryLimitErrorV1('7' as never, 819n) },
      ),
    });

    expect(classifyRfc64CatalogBootstrapFailureV1(true, synchronizationFailure)).toEqual({
      outcome: 'known-incomplete',
      completionReason: 'chain-inventory-limit',
    });
    // A graph without private finalized VM never runs that scan: an ordinary failure.
    expect(classifyRfc64CatalogBootstrapFailureV1(false, synchronizationFailure)).toEqual({
      outcome: 'failed',
      completionReason: null,
    });
  });

  it('propagates the typed VM terminal reason without exception-depth inspection', () => {
    const compositionFailure = new FinalizedVmCompositionErrorV1(
      'finalized-vm-composition-incomplete',
      'one private finalized placement is absent',
    );
    const receiverFailure = new Rfc64PublicCatalogNativeReceiverErrorV1(
      'catalog-native-receiver-activation',
      'the exact precommit failed',
      { cause: compositionFailure },
    );
    const synchronizationFailure = new Rfc64CatalogReconciliationTerminalErrorV1({
      outcome: 'failed',
      error: receiverFailure,
    });

    expect(classifyRfc64CatalogBootstrapFailureV1(true, synchronizationFailure)).toEqual({
      outcome: 'known-incomplete',
      completionReason: 'no-authorized-provider',
    });
  });

  it('recognizes legacy synchronization terminal reasons directly and through causes', () => {
    const legacyFailure = new Rfc64CatalogSynchronizationErrorV1(
      'no-authorized-provider',
      'legacy-code',
    );
    const wrappedLegacyFailure = new Error('catalog synchronization failed', {
      cause: legacyFailure,
    });

    for (const failure of [legacyFailure, wrappedLegacyFailure]) {
      expect(classifyRfc64CatalogBootstrapFailureV1(true, failure)).toEqual({
        outcome: 'known-incomplete',
        completionReason: 'no-authorized-provider',
      });
      expect(classifyRfc64CatalogBootstrapFailureV1(false, failure)).toEqual({
        outcome: 'failed',
        completionReason: null,
      });
    }
  });

  it('stops looking for a terminal reason at an unreadable cause or eight causes deep', () => {
    const unreadable = new Error('catalog synchronization failed');
    Object.defineProperty(unreadable, 'cause', {
      get() {
        throw new Error('cause is unreadable');
      },
    });
    // The typed reason sits one level below the eight the search walks.
    let tooDeep: unknown = new Rfc64CatalogSynchronizationErrorV1(
      'no-authorized-provider',
      'legacy-code',
    );
    for (let depth = 0; depth < 8; depth += 1) {
      tooDeep = new Error(`catalog synchronization wrapper ${depth}`, { cause: tooDeep });
    }

    for (const failure of [unreadable, tooDeep]) {
      expect(classifyRfc64CatalogBootstrapFailureV1(true, failure)).toEqual({
        outcome: 'failed',
        completionReason: null,
      });
    }
  });

  it('classifies a signed catalog row with unavailable bytes as known-incomplete for private VM', () => {
    const receiverFailure = new Rfc64PublicCatalogNativeReceiverErrorV1(
      'catalog-native-receiver-incomplete',
      'the authorized provider does not have the bundle named by the signed row',
    );
    const synchronizationFailure = new Rfc64CatalogReconciliationTerminalErrorV1({
      outcome: 'failed',
      error: receiverFailure,
    });

    expect(classifyRfc64CatalogBootstrapFailureV1(true, synchronizationFailure)).toEqual({
      outcome: 'known-incomplete',
      completionReason: 'no-authorized-provider',
    });
    expect(classifyRfc64CatalogBootstrapFailureV1(false, synchronizationFailure)).toEqual({
      outcome: 'failed',
      completionReason: null,
    });
  });

  it('keeps mixed provider failures operational in both orders', () => {
    const timeout = new Error('provider transport timed out');
    const incomplete = new Rfc64PublicCatalogNativeReceiverErrorV1(
      'catalog-native-receiver-incomplete',
      'the authorized provider does not have the signed bundle',
    );
    for (const providerErrors of [
      [timeout, incomplete],
      [incomplete, timeout],
    ]) {
      const aggregate = new Rfc64CatalogProviderFailureAggregateV1(2, providerErrors.map(
        (error, index) => ({ providerPeerId: `peer-${index}`, error }),
      ));
      const serviceFailure = new Rfc64CatalogReconciliationTerminalErrorV1({
        outcome: 'failed',
        error: aggregate,
      });
      expect(classifyRfc64CatalogReconciliationTerminalReasonV1(aggregate)).toBeNull();
      expect(classifyRfc64CatalogBootstrapFailureV1(true, serviceFailure)).toEqual({
        outcome: 'failed',
        completionReason: null,
      });
    }
  });

  it('reports an ordinary failure when providers end in two different terminal reasons (GH#3134)', () => {
    const overLimit = new Rfc64PublicCatalogNativeReceiverErrorV1(
      'catalog-native-receiver-activation',
      'the exact precommit failed',
      { cause: new FinalizedVmChainInventoryLimitErrorV1('7' as never, 819n) },
    );
    const incomplete = new Rfc64PublicCatalogNativeReceiverErrorV1(
      'catalog-native-receiver-incomplete',
      'the authorized provider does not have the signed bundle',
    );
    for (const providerErrors of [
      [overLimit, incomplete],
      [incomplete, overLimit],
    ]) {
      const aggregate = new Rfc64CatalogProviderFailureAggregateV1(2, providerErrors.map(
        (error, index) => ({ providerPeerId: `peer-${index}`, error }),
      ));
      const serviceFailure = new Rfc64CatalogReconciliationTerminalErrorV1({
        outcome: 'failed',
        error: aggregate,
      });
      expect(classifyRfc64CatalogReconciliationTerminalReasonV1(aggregate)).toBeNull();
      expect(classifyRfc64CatalogBootstrapFailureV1(true, serviceFailure)).toEqual({
        outcome: 'failed',
        completionReason: null,
      });
    }
  });

  it('classifies only an all-incomplete provider set as known-incomplete', () => {
    const aggregate = new Rfc64CatalogProviderFailureAggregateV1(2, [0, 1].map((index) => ({
      providerPeerId: `peer-${index}`,
      error: new Rfc64PublicCatalogNativeReceiverErrorV1(
        'catalog-native-receiver-incomplete',
        'the authorized provider does not have the signed bundle',
      ),
    })));
    const serviceFailure = new Rfc64CatalogReconciliationTerminalErrorV1({
      outcome: 'failed',
      error: aggregate,
    });
    expect(classifyRfc64CatalogReconciliationTerminalReasonV1(aggregate))
      .toBe('no-authorized-provider');
    expect(classifyRfc64CatalogBootstrapFailureV1(true, serviceFailure)).toEqual({
      outcome: 'known-incomplete',
      completionReason: 'no-authorized-provider',
    });
  });

  it('keeps every non-success completion structurally distinguishable', () => {
    const dropped = new Rfc64CatalogReconciliationTerminalErrorV1({
      outcome: 'dropped',
      error: null,
    });
    const failed = new Rfc64CatalogReconciliationTerminalErrorV1({
      outcome: 'failed',
      error: new Error('unclassified failure'),
    });
    expect(dropped).toMatchObject({ outcome: 'dropped', terminalReason: null });
    expect(failed).toMatchObject({ outcome: 'failed', terminalReason: null });
  });
});

describe('RFC-64 catalog bootstrap status from check to check v1', () => {
  const HEAD = `0x${'a1'.repeat(32)}`;
  const APPLIED = {
    completionOutcome: 'applied',
    appliedHead: { currentCatalogHeadDigest: HEAD },
    catalogVersion: '2',
    inventoryRowCount: '3',
    providerPeerIds: ['provider'],
    appliedProviderPeerId: 'provider',
  };
  const UNREACHABLE = new Error('RFC-64 no configured provider was reachable');

  afterEach(() => { vi.useRealTimers(); });

  /** One private catalog. Each check ends as told: with a result, or with an error. */
  function privateCatalog() {
    let end: unknown;
    let selected = true;
    const owner = new Rfc64CatalogBootstrapOwnerV1({
      resolvePartition: () => ({
        track2Policies: [{} as never],
        track2Targets: [{
          mode: 'catalog',
          scope: { contextGraphId: 'private-graph', subGraphName: null, catalogEra: '0' } as never,
          providers: ['provider'],
          requiresPrivateVm: true,
        }],
        recoveryProviderPeerIds: [],
      }),
      resolveReceiverAuthority: () => ({ legacySyncAllowed: false, track2Enabled: selected }),
      resolveRecoveryPlan: () => { throw new Error('no recovery provider is configured'); },
      invalidateRecoveryAdmission: () => {},
      acceptTrack2Policies: () => {},
      connectToPeerId: async () => {},
      queueRecoveryPlan: () => ({ kind: 'not-authorized' }),
      synchronizeTarget: async () => {
        if (end instanceof Error) throw end;
        return end as never;
      },
      warn: () => {},
    });
    return {
      select: (value: boolean) => { selected = value; },
      check: async (endsWith: unknown) => {
        end = endsWith;
        if (owner.status() === null) owner.start(createOperationContext('system'));
        else owner.request();
        await owner.whenIdle();
        return owner.status()!.targets[0]!;
      },
    };
  }

  it('keeps an applied catalog, its head and its counts when a later check fails', async () => {
    vi.useFakeTimers({ toFake: ['Date'], now: 1_000 });
    const { check } = privateCatalog();
    const applied = await check(APPLIED);
    expect(applied).toMatchObject({
      outcome: 'applied',
      providerPeerId: 'provider',
      appliedHeadDigest: HEAD,
      catalogVersion: '2',
      inventoryRowCount: '3',
      lastError: null,
      updatedAtMs: 1_000,
    });

    for (const at of [2_000, 3_000]) {
      vi.setSystemTime(at);
      expect(await check(UNREACHABLE))
        .toEqual({ ...applied, lastError: UNREACHABLE.message, updatedAtMs: at });
    }

    vi.setSystemTime(4_000);
    expect(await check(APPLIED)).toEqual({ ...applied, updatedAtMs: 4_000 });
  });

  it('reports a new catalog as failed when its first check fails', async () => {
    const { check } = privateCatalog();
    expect(await check(UNREACHABLE)).toMatchObject({
      outcome: 'failed',
      appliedHeadDigest: null,
      catalogVersion: null,
      inventoryRowCount: null,
      lastError: UNREACHABLE.message,
    });
  });

  it('reports an applied catalog as failed once its graph was deselected in between', async () => {
    const { check, select } = privateCatalog();
    await check(APPLIED);
    select(false);
    expect(await check(APPLIED)).toMatchObject({ outcome: 'inactive', appliedHeadDigest: null });
    select(true);
    expect(await check(UNREACHABLE)).toMatchObject({ outcome: 'failed', appliedHeadDigest: null });
  });

  it.each([
    ['no provider has the catalog', null, 'not-found', null],
    ['the catalog lacks assets the chain lists', new Rfc64CatalogReconciliationTerminalErrorV1({
      outcome: 'failed',
      error: new Rfc64PublicCatalogNativeReceiverErrorV1('catalog-native-receiver-incomplete', 'incomplete'),
    }), 'known-incomplete', 'no-authorized-provider'],
  ])('clears the applied head when a check finds that %s', async (_, end, outcome, completionReason) => {
    const { check } = privateCatalog();
    await check(APPLIED);
    expect(await check(end)).toMatchObject({
      outcome, completionReason, appliedHeadDigest: null, inventoryRowCount: null,
    });
  });
});
