// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it, vi } from 'vitest';

import {
  rfc64CatalogKillSwitchActiveV1,
  rfc64CatalogRolloutModeForContextGraphV1,
  resolveRfc64CatalogExecutionPlanV1,
  resolveRfc64CatalogActivationsV1,
} from '../src/rfc64/public-catalog-activation-config-v1.js';
import {
  selectRfc64ConfirmedCatalogObligationV1,
  resolveRfc64CatalogResponsibilityAuthorityV1,
  mergeRfc64CatalogRolloutConfigsV1,
  resolveRfc64CatalogRolloutConfigV1,
  type Rfc64CatalogRolloutConfigV1,
} from '../src/rfc64/catalog-rollout-authority-v1.js';
import {
  snapshotRfc64CatalogBootstrapConfigV1,
  snapshotRfc64PublicCatalogBootstrapConfigV1,
} from '../src/rfc64/catalog-authority-config-v1.js';
import { mergeRfc64CatalogBootstrapsV1 } from '../src/dkg-agent.js';
import {
  PRIVATE_CG,
  PUBLIC_CG,
  chainIdentity,
  policy,
  policyEnvelope,
  privateActivation,
  publicBootstrapPolicy,
} from './rfc64-catalog-activation-fixtures.js';

import { Rfc64CatalogResponsibilityRegistryV1 } from '../src/rfc64/catalog-responsibility-registry-v1.js';

describe('RFC-64 catalog rollout and compatibility merging', () => {
  it('selects desired confirmed obligations without requiring a ready authoring lane', () => {
    const activation = resolveRfc64CatalogActivationsV1({ catalog: { rollout: { defaultMode: 'catalog' } } }, chainIdentity);
    const plan = resolveRfc64CatalogExecutionPlanV1({ activation: activation.catalog, configuredContextGraphs: [], responsibilityDefaultMode: 'catalog' });
    const registry = new Rfc64CatalogResponsibilityRegistryV1();
    const serving = vi.fn(() => resolveRfc64CatalogResponsibilityAuthorityV1({
      contextGraphId: PUBLIC_CG, responsible: false, active: false, mode: 'catalog', killSwitchActive: false,
    }));
    const readResponsibility = vi.fn(() => registry.read(PUBLIC_CG));
    const input = { plan, contextGraphId: PUBLIC_CG, subGraphName: null, authoring: undefined, readResponsibility, readServingAuthority: serving };
    expect(selectRfc64ConfirmedCatalogObligationV1(input)).toBe('excluded');
    registry.setResponsibility(PUBLIC_CG, 'core-public');
    expect(selectRfc64ConfirmedCatalogObligationV1(input)).toBe('required');
    serving.mockImplementationOnce(() => { throw new Error('serving unavailable'); });
    expect(selectRfc64ConfirmedCatalogObligationV1(input)).toBe('required');
    serving.mockReset();
    registry.setResponsibility(PUBLIC_CG, null);
    serving.mockReturnValue(resolveRfc64CatalogResponsibilityAuthorityV1({
      contextGraphId: PUBLIC_CG, responsible: true, active: true, mode: 'catalog', killSwitchActive: false,
    }));
    expect(selectRfc64ConfirmedCatalogObligationV1(input)).toBe('required');
    serving.mockClear(); readResponsibility.mockClear();
    for (const excluded of [
      { ...input, subGraphName: 'unsupported' },
      { ...input, plan: { ...plan, killSwitchActive: true } },
      { ...input, plan: { ...plan, responsibilityDefaultMode: 'legacy' as const } },
    ]) expect(selectRfc64ConfirmedCatalogObligationV1(excluded)).toBe('excluded');
    expect(serving).not.toHaveBeenCalled();
    expect(readResponsibility).not.toHaveBeenCalled();
  });

  it('normalizes pre-defaultMode raw snapshots at the input boundary', () => {
    const legacySnapshot: Rfc64CatalogRolloutConfigV1 = {
      killSwitch: false,
      contextGraphModes: {},
    };
    const normalized = resolveRfc64CatalogRolloutConfigV1(
      legacySnapshot,
      [],
      'rfc64Catalog',
    );

    expect(mergeRfc64CatalogRolloutConfigsV1(normalized, normalized))
      .toEqual({ killSwitch: false, defaultMode: 'catalog', contextGraphModes: {} });
  });

  it('keeps public compatibility, unions disjoint blocks, and rejects overlap conflicts', () => {
    const publicEnvelope = policyEnvelope(policy(PUBLIC_CG, 0));
    const publicCatalog = {
      bootstrap: {
        acceptedPublicPolicies: [{ policyEnvelope: publicEnvelope, targets: [] }],
        retryIntervalMs: 1_000,
      },
    } as const;
    const union = resolveRfc64CatalogActivationsV1({
      catalog: privateActivation(),
      publicCatalog,
    }, chainIdentity);
    expect(union.catalog.selectedContextGraphs).toEqual([PUBLIC_CG, PRIVATE_CG]);
    expect(union.publicCatalog.selectedContextGraphs).toEqual([PUBLIC_CG]);

    const conflictingPublic = {
      bootstrap: {
        acceptedPublicPolicies: [{
          policyEnvelope: policyEnvelope(policy(PRIVATE_CG, 0)),
          targets: [],
        }],
        retryIntervalMs: 1_000,
      },
    } as const;
    expect(() => resolveRfc64CatalogActivationsV1({
      catalog: privateActivation(),
      publicCatalog: conflictingPublic,
    }, chainIdentity)).toThrow(/conflict for selected graph/u);
  });

  it('rejects rollout-mode conflicts for identical overlapping manifests', () => {
    const publicEnvelope = policyEnvelope(policy(PUBLIC_CG, 0));
    const accepted = { policyEnvelope: publicEnvelope, targets: [] } as const;
    const publicCatalog = {
      bootstrap: {
        acceptedPublicPolicies: [accepted],
        retryIntervalMs: 1_000,
      },
    } as const;

    expect(() => resolveRfc64CatalogActivationsV1({
      catalog: {
        rollout: { contextGraphModes: { [PUBLIC_CG]: 'shadow' } },
        bootstrap: { acceptedPolicies: [accepted], retryIntervalMs: 1_000 },
      },
      publicCatalog,
    }, chainIdentity)).toThrow(
      /rfc64Catalog and rfc64PublicCatalog rollout modes conflict for selected graph/u,
    );

    const matching = resolveRfc64CatalogActivationsV1({
      catalog: {
        rollout: { contextGraphModes: { [PUBLIC_CG]: 'catalog' } },
        bootstrap: { acceptedPolicies: [accepted], retryIntervalMs: 1_000 },
      },
      publicCatalog,
    }, chainIdentity);
    expect(rfc64CatalogRolloutModeForContextGraphV1(matching.catalog, PUBLIC_CG))
      .toBe('catalog');
  });

  it('lets the unified rollback suppress every deprecated public selection', () => {
    const publicEnvelope = policyEnvelope(policy(PUBLIC_CG, 0));
    const rollback = resolveRfc64CatalogActivationsV1({
      catalog: { enabled: false },
      publicCatalog: {
        enabled: true,
        bootstrap: {
          acceptedPublicPolicies: [{ policyEnvelope: publicEnvelope, targets: [] }],
          retryIntervalMs: 1_000,
        },
      },
    }, chainIdentity);

    expect(rollback.catalog).toMatchObject({
      enabled: false,
      selectedContextGraphs: [],
      selectedPublicContextGraphs: [],
      selectedPrivateContextGraphs: [],
    });
    expect(rollback.publicCatalog).toMatchObject({ enabled: false, selectedContextGraphs: [] });
    expect(rollback.catalog.bootstrap).toBeUndefined();
    expect(rollback.publicCatalog.bootstrap).toBeUndefined();
    expect(rollback.selectedCatalogAuthoringControls).toEqual([]);
    expect(rollback.activationState).toMatchObject({
      configuration: {
        source: 'unified',
        deprecatedPublicControlPresent: true,
        activationManifestPresent: false,
      },
      execution: {
        mode: 'compatibility-rollback',
        rollout: { defaultMode: 'legacy' },
      },
    });
  });

  it('does not parse stale deprecated controls behind the unified rollback', () => {
    const rollback = resolveRfc64CatalogActivationsV1({
      catalog: { enabled: false },
      publicCatalog: {
        enabled: true,
        bootstrap: { stale: 'must-not-be-read' },
      } as never,
    }, chainIdentity);

    expect(rollback.catalog.enabled).toBe(false);
    expect(rollback.publicCatalog.enabled).toBe(false);
    expect(rollback.activationState).toMatchObject({
      configuration: {
        source: 'unified',
        deprecatedPublicControlPresent: true,
        activationManifestPresent: false,
      },
      execution: { mode: 'compatibility-rollback' },
    });
  });

  it('normalizes the deprecated disabled switch into the same full rollback', () => {
    const rollback = resolveRfc64CatalogActivationsV1({
      publicCatalog: { enabled: false },
    }, chainIdentity);

    expect(rollback.catalog).toMatchObject({
      enabled: false,
      selectedContextGraphs: [],
      selectedPublicContextGraphs: [],
      selectedPrivateContextGraphs: [],
    });
    expect(rollback.catalog?.rollout).toEqual(expect.objectContaining({
      killSwitch: false,
      defaultMode: 'catalog',
      contextGraphModes: {},
    }));
    expect(rollback.publicCatalog).toMatchObject({
      enabled: false,
      selectedContextGraphs: [],
    });
    expect(rollback.selectedCatalogAuthoringControls).toEqual([]);
    expect(rollback.activationState).toMatchObject({
      configuration: {
        source: 'deprecated-public',
        activationManifestPresent: false,
      },
      execution: {
        mode: 'compatibility-rollback',
        rollout: { defaultMode: 'legacy' },
      },
    });
  });

  it('normalizes omitted ephemeral operation without changing activation.enabled', () => {
    const ephemeral = resolveRfc64CatalogActivationsV1({
      persistenceAvailable: false,
    }, chainIdentity);
    expect(ephemeral.catalog.enabled).toBe(true);
    expect(ephemeral.activationState).toMatchObject({
      configuration: { source: 'omitted' },
      execution: {
        mode: 'ephemeral-legacy',
        rollout: { defaultMode: 'legacy' },
      },
    });

    const configured = resolveRfc64CatalogActivationsV1({
      persistenceAvailable: false,
      catalog: { rollout: { defaultMode: 'legacy' } },
    }, chainIdentity);
    expect(configured.catalog.enabled).toBe(true);
    expect(configured.activationState).toMatchObject({
      configuration: { source: 'unified' },
      execution: {
        mode: 'catalog',
        rollout: { defaultMode: 'legacy' },
      },
    });
  });

  it('uses explicit normalized standalone state without rewriting enabled', () => {
    const rollback = resolveRfc64CatalogActivationsV1({
      catalog: { enabled: false },
    }, chainIdentity);
    const plan = resolveRfc64CatalogExecutionPlanV1({
      configuredContextGraphs: ['legacy-cg'],
      effectiveRollout: rollback.activationState.execution.rollout,
      standaloneTrack2Enabled: false,
      activation: rollback.catalog,
    });

    expect(rollback.catalog.enabled).toBe(false);
    expect(plan).toMatchObject({
      responsibilityDefaultMode: 'legacy',
      legacyContextGraphs: ['legacy-cg'],
      standaloneTrack2Enabled: false,
    });
  });

  it('unions disjoint rollout modes and lets either block engage the shared kill switch', () => {
    const publicEnvelope = policyEnvelope(policy(PUBLIC_CG, 0));
    const union = resolveRfc64CatalogActivationsV1({
      catalog: {
        ...privateActivation(),
        rollout: { contextGraphModes: { [PRIVATE_CG]: 'catalog' } },
      },
      publicCatalog: {
        rollout: {
          killSwitch: true,
          contextGraphModes: { [PUBLIC_CG]: 'shadow' },
        },
        bootstrap: {
          acceptedPublicPolicies: [{ policyEnvelope: publicEnvelope, targets: [] }],
          retryIntervalMs: 1_000,
        },
      },
    }, chainIdentity);

    expect(rfc64CatalogRolloutModeForContextGraphV1(union.catalog, PRIVATE_CG))
      .toBe('catalog');
    expect(rfc64CatalogRolloutModeForContextGraphV1(union.catalog, PUBLIC_CG))
      .toBe('shadow');
    expect(rfc64CatalogKillSwitchActiveV1(union.catalog)).toBe(true);
  });

  it('keeps a deprecated public manifest on its catalog default without fabricating overrides', () => {
    const publicEnvelope = policyEnvelope(policy(PUBLIC_CG, 0));
    const resolved = resolveRfc64CatalogActivationsV1({
      catalog: { rollout: { defaultMode: 'legacy' } },
      publicCatalog: {
        bootstrap: {
          acceptedPublicPolicies: [{ policyEnvelope: publicEnvelope, targets: [] }],
        },
      },
    }, chainIdentity).catalog;

    expect(resolved.rollout).toEqual({
      killSwitch: false,
      defaultMode: 'legacy',
      contextGraphModes: {},
    });
    expect(resolved.selectedContextGraphModes).toEqual({ [PUBLIC_CG]: 'catalog' });
    expect(rfc64CatalogRolloutModeForContextGraphV1(resolved, PUBLIC_CG)).toBe('catalog');
  });

  it('enforces aggregate policy and target limits across additive and compatibility blocks', () => {
    const additivePolicies = Array.from({ length: 32 }, (_, index) => (
      publicBootstrapPolicy(index)
    ));
    const compatibilityPolicies = Array.from({ length: 33 }, (_, index) => (
      publicBootstrapPolicy(index + additivePolicies.length)
    ));
    expect(() => resolveRfc64CatalogActivationsV1({
      catalog: {
        bootstrap: { acceptedPolicies: additivePolicies, retryIntervalMs: 1_000 },
      },
      publicCatalog: {
        bootstrap: {
          acceptedPublicPolicies: compatibilityPolicies,
          retryIntervalMs: 1_000,
        },
      },
    }, chainIdentity)).toThrow(/acceptedPolicies must contain at most 64 policies/u);

    expect(() => resolveRfc64CatalogActivationsV1({
      catalog: {
        bootstrap: {
          acceptedPolicies: [publicBootstrapPolicy(0, 128)],
          retryIntervalMs: 1_000,
        },
      },
      publicCatalog: {
        bootstrap: {
          acceptedPublicPolicies: [publicBootstrapPolicy(1, 129)],
          retryIntervalMs: 1_000,
        },
      },
    }, chainIdentity)).toThrow(/targets must contain at most 256 catalogs/u);
  });

  it('merges additive private bootstrap with legacy public bootstrap without dropping either', () => {
    const privateBootstrap = privateActivation().bootstrap;
    const publicEnvelope = policyEnvelope(policy(PUBLIC_CG, 0));
    const legacyPublic = {
      acceptedPublicPolicies: [{ policyEnvelope: publicEnvelope, targets: [] }],
      retryIntervalMs: 1_000,
    } as const;

    const merged = mergeRfc64CatalogBootstrapsV1(privateBootstrap, legacyPublic);
    expect(merged?.acceptedPolicies.map(({ policyEnvelope: envelope }) => (
      envelope.payload.contextGraphId
    ))).toEqual([PRIVATE_CG, PUBLIC_CG]);
    expect(merged?.retryIntervalMs).toBe(1_000);
    expect(() => mergeRfc64CatalogBootstrapsV1(privateBootstrap, {
      ...legacyPublic,
      acceptedPublicPolicies: [{
        policyEnvelope: privateBootstrap.acceptedPolicies[0]!.policyEnvelope,
        targets: [],
      }],
    })).toThrow(/configured twice/u);
  });

  it('enforces aggregate limits in the daemon bootstrap merge', () => {
    const catalogByPolicy = snapshotRfc64CatalogBootstrapConfigV1({
      acceptedPolicies: Array.from({ length: 32 }, (_, index) => (
        publicBootstrapPolicy(index)
      )),
      retryIntervalMs: 1_000,
    })!;
    const publicByPolicy = snapshotRfc64PublicCatalogBootstrapConfigV1({
      acceptedPublicPolicies: Array.from({ length: 33 }, (_, index) => (
        publicBootstrapPolicy(index + 32)
      )),
      retryIntervalMs: 1_000,
    })!;
    expect(() => mergeRfc64CatalogBootstrapsV1(catalogByPolicy, publicByPolicy))
      .toThrow(/acceptedPolicies must contain at most 64 policies/u);

    const catalogByTarget = snapshotRfc64CatalogBootstrapConfigV1({
      acceptedPolicies: [publicBootstrapPolicy(0, 128)],
      retryIntervalMs: 1_000,
    })!;
    const publicByTarget = snapshotRfc64PublicCatalogBootstrapConfigV1({
      acceptedPublicPolicies: [publicBootstrapPolicy(1, 129)],
      retryIntervalMs: 1_000,
    })!;
    expect(() => mergeRfc64CatalogBootstrapsV1(catalogByTarget, publicByTarget))
      .toThrow(/targets must contain at most 256 catalogs/u);
  });
});
