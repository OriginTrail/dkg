import { describe, expect, it } from 'vitest';
import { createOperationContext } from '@origintrail-official/dkg-core';
import { getSyncBackpressureSnapshot, resolveSyncGlobalBackpressure, withGlobalSyncBackpressure } from '../src/sync/backpressure.js';
import { LifecycleSyncMethods } from '../src/dkg-agent-lifecycle.js';
import { resolveRfc64CatalogExecutionPlanV1 } from '../src/rfc64/public-catalog-activation-config-v1.js';
import { tick } from './_helpers/priority-admission.js';

describe('sync backpressure selected reservation', () => {
  it('reserves one selected-provider slot from every automatic background source', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 2,
      syncGlobalQueueLimit: 4,
      selectedRecoveryContextGraphIds: ['urn:cg:selected'],
    });
    const events: string[] = [];
    let releaseRoutine!: () => void;
    let releaseShared!: () => void;

    const changelogA = withGlobalSyncBackpressure({
      policy,
      ctx,
      label: 'changelog:core-a',
      lane: 'changelog',
      source: 'on-connect',
    }, async () => new Promise<void>((resolve) => {
      events.push('changelog-a-start');
      releaseRoutine = resolve;
    }));
    await tick();
    const vmRecovery = withGlobalSyncBackpressure({
      policy,
      ctx,
      label: 'durable:vm-recovery',
      lane: 'durable',
      priority: 1_000,
      source: 'vm-recovery',
    }, async () => {
      events.push('vm-recovery-start');
    });
    await tick();
    const ordinaryShared = withGlobalSyncBackpressure({
      policy,
      ctx,
      label: 'shared-memory:ordinary-provider',
      lane: 'shared_memory',
      source: 'on-connect',
    }, async () => {
      events.push('ordinary-shared-start');
    });
    await tick();
    const shared = withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: 'urn:cg:selected',
      label: 'shared-memory:selected-provider',
      lane: 'shared_memory',
      priority: 2_000,
      source: 'on-connect',
      selectedSwmPriority: true,
    }, async () => new Promise<void>((resolve) => {
      events.push('shared-start');
      releaseShared = resolve;
    }));
    await tick();

    // #3251: the ordinary shared-memory pull runs at once in the reserved
    // shared-memory slot, so it takes neither a general slot nor the one kept
    // for the selected provider.
    expect(events).toEqual(['changelog-a-start', 'ordinary-shared-start', 'shared-start']);
    releaseShared();
    await shared;
    expect(events).toEqual(['changelog-a-start', 'ordinary-shared-start', 'shared-start']);
    releaseRoutine();
    await Promise.all([changelogA, vmRecovery, ordinaryShared]);
    expect(events).toEqual([
      'changelog-a-start',
      'ordinary-shared-start',
      'shared-start',
      'vm-recovery-start',
    ]);
  });

  it('keeps one selected-scope slot available while foreground catch-up fans out', async () => {
    const ctx = createOperationContext('sync');
    const selectedCg = 'urn:cg:selected';
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 2,
      syncGlobalQueueLimit: 6,
      selectedRecoveryContextGraphIds: [selectedCg],
    });
    const events: string[] = [];
    let releaseFirst!: () => void;
    let releaseRecovery!: () => void;

    const first = withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: selectedCg,
      label: 'durable:selected-a',
      lane: 'durable',
      source: 'catchup-foreground',
    }, async () => new Promise<void>((resolve) => {
      events.push('first-catchup-start');
      releaseFirst = resolve;
    }));
    await tick();
    const duplicate = withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: selectedCg,
      label: 'durable:selected-b',
      lane: 'durable',
      source: 'catchup-foreground',
    }, async () => {
      events.push('duplicate-catchup-start');
    });
    await tick();
    expect(events).toEqual(['first-catchup-start']);

    const recovery = withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: selectedCg,
      label: 'durable:selected-recovery',
      lane: 'durable',
      priority: 1_000,
      source: 'vm-recovery',
    }, async () => new Promise<void>((resolve) => {
      events.push('recovery-start');
      releaseRecovery = resolve;
    }));
    await tick();
    expect(events).toEqual(['first-catchup-start', 'recovery-start']);

    releaseRecovery();
    await recovery;
    expect(events).toEqual(['first-catchup-start', 'recovery-start']);
    releaseFirst();
    await Promise.all([first, duplicate]);
    expect(events).toEqual([
      'first-catchup-start',
      'recovery-start',
      'duplicate-catchup-start',
    ]);
  });

  it('admits selected SWM recovery before queued same-scope foreground fanout', async () => {
    const ctx = createOperationContext('sync');
    const selectedCg = 'urn:cg:selected-swm';
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 2,
      syncGlobalQueueLimit: 6,
      selectedRecoveryContextGraphIds: [selectedCg],
    });
    const events: string[] = [];
    let releaseFirst!: () => void;
    let releaseSelectedSwm!: () => void;

    const first = withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: selectedCg,
      label: 'durable:selected-first',
      lane: 'durable',
      source: 'catchup-foreground',
    }, async () => new Promise<void>((resolve) => {
      events.push('first-catchup-start');
      releaseFirst = resolve;
    }));
    await tick();
    const duplicate = withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: selectedCg,
      label: 'durable:selected-duplicate',
      lane: 'durable',
      source: 'catchup-foreground',
    }, async () => {
      events.push('duplicate-catchup-start');
    });
    await tick();

    const selectedSwm = withGlobalSyncBackpressure({
      policy,
      ctx,
      contextGraphId: selectedCg,
      label: 'shared-memory:selected-recovery',
      lane: 'shared_memory',
      priority: 2_000,
      source: 'on-connect',
      selectedSwmPriority: true,
    }, async () => new Promise<void>((resolve) => {
      events.push('selected-swm-start');
      releaseSelectedSwm = resolve;
    }));
    await tick();

    expect(events).toEqual(['first-catchup-start', 'selected-swm-start']);
    releaseSelectedSwm();
    await selectedSwm;
    releaseFirst();
    await Promise.all([first, duplicate]);
    expect(events).toEqual([
      'first-catchup-start',
      'selected-swm-start',
      'duplicate-catchup-start',
    ]);
  });

  it('derives the selected reservation from RFC-64 config and excludes unrelated recovery', async () => {
    const selectedCg = 'urn:cg:rfc64-selected';
    const agentLike = {
      config: {
        syncGlobalMaxInflight: 2,
        syncGlobalQueueLimit: 6,
        rfc64PublicCatalogBootstrap: {
          acceptedPublicPolicies: [{
            policyEnvelope: { payload: { contextGraphId: selectedCg, accessPolicy: 0 } },
            completeSwmProviders: ['12D3KooWSelectedProvider'],
          }],
        },
        rfc64CatalogExecutionPlan: resolveRfc64CatalogExecutionPlanV1({
          configuredContextGraphs: [],
          activation: {
            enabled: true,
            selectedContextGraphs: [selectedCg],
            selectedPublicContextGraphs: [selectedCg],
            rollout: {
              killSwitch: false,
              contextGraphModes: { [selectedCg]: 'shadow' },
            },
          },
        }),
      },
      node: { stopSignal: undefined },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    const events: string[] = [];
    let releaseFallback!: () => void;
    let releaseSelected!: () => void;

    const run = (
      contextGraphId: string,
      label: string,
      source: 'catchup-foreground' | 'vm-recovery' | 'on-connect',
      selectedSwmPriority: boolean,
      work: () => Promise<void>,
    ) => LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure.call(
      agentLike as never,
      createOperationContext('sync'),
      contextGraphId,
      selectedSwmPriority ? 'shared_memory' : 'durable' as never,
      label,
      work,
      {
        source,
        ...(selectedSwmPriority ? { priorityOverride: 2_000, selectedSwmPriority: true } : {}),
      },
    );

    const fallback = run(
      selectedCg,
      'durable:selected-fallback',
      'catchup-foreground',
      false,
      async () => new Promise<void>((resolve) => {
        events.push('selected-fallback-start');
        releaseFallback = resolve;
      }),
    );
    await tick();
    const unrelatedRecovery = run(
      'urn:cg:unrelated',
      'durable:unrelated-recovery',
      'vm-recovery',
      false,
      async () => { events.push('unrelated-recovery-start'); },
    );
    await tick();
    expect(events).toEqual(['selected-fallback-start']);

    const selectedRecovery = run(
      selectedCg,
      'shared-memory:selected-recovery',
      'on-connect',
      true,
      async () => new Promise<void>((resolve) => {
        events.push('selected-recovery-start');
        releaseSelected = resolve;
      }),
    );
    await tick();
    expect(events).toEqual(['selected-fallback-start', 'selected-recovery-start']);

    releaseSelected();
    await selectedRecovery;
    await tick();
    expect(events).toEqual(['selected-fallback-start', 'selected-recovery-start']);
    releaseFallback();
    await Promise.all([fallback, unrelatedRecovery]);
    expect(events).toEqual([
      'selected-fallback-start',
      'selected-recovery-start',
      'unrelated-recovery-start',
    ]);
  });

  it.each([
    { label: 'explicit Edge', nodeRole: 'edge' as const },
    { label: 'default Edge', nodeRole: undefined },
  ])('reserves $label capacity for a runtime-selected Context Graph', async ({ nodeRole }) => {
    const selectedCg = 'urn:cg:edge-selected';
    const agentLike = {
      config: {
        ...(nodeRole === undefined ? {} : { nodeRole }),
        syncContextGraphs: [selectedCg],
        syncGlobalMaxInflight: 2,
        syncGlobalQueueLimit: 6,
      },
      node: { stopSignal: undefined },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    const events: string[] = [];
    let releaseSelected!: () => void;
    let releaseRecovery!: () => void;

    const run = (
      contextGraphId: string,
      label: string,
      source: 'catchup-foreground' | 'vm-recovery',
      work: () => Promise<void>,
    ) => LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure.call(
      agentLike as never,
      createOperationContext('sync'),
      contextGraphId,
      'durable' as never,
      label,
      work,
      { source },
    );

    const selected = run(
      selectedCg,
      'durable:selected-catchup',
      'catchup-foreground',
      async () => new Promise<void>((resolve) => {
        events.push('selected-start');
        releaseSelected = resolve;
      }),
    );
    await tick();
    const unrelatedRecovery = run(
      'urn:cg:unrelated',
      'durable:unrelated-recovery',
      'vm-recovery',
      async () => { events.push('unrelated-recovery-start'); },
    );
    await tick();
    expect(events).toEqual(['selected-start']);

    const selectedRecovery = run(
      selectedCg,
      'durable:selected-recovery',
      'vm-recovery',
      async () => new Promise<void>((resolve) => {
        events.push('selected-recovery-start');
        releaseRecovery = resolve;
      }),
    );
    await tick();
    expect(events).toEqual(['selected-start', 'selected-recovery-start']);

    releaseRecovery();
    await selectedRecovery;
    expect(events).toEqual(['selected-start', 'selected-recovery-start']);
    releaseSelected();
    await Promise.all([selected, unrelatedRecovery]);
    expect(events).toEqual([
      'selected-start',
      'selected-recovery-start',
      'unrelated-recovery-start',
    ]);
  });

  it('does not reserve Core capacity for its all-CG sync inventory', async () => {
    const trackedCg = 'urn:cg:core-hosted';
    const agentLike = {
      config: {
        nodeRole: 'core',
        syncContextGraphs: [trackedCg],
        syncGlobalMaxInflight: 2,
        syncGlobalQueueLimit: 4,
      },
      node: { stopSignal: undefined },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    const events: string[] = [];
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const run = (label: string, capture: (release: () => void) => void) => (
      LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure.call(
        agentLike as never,
        createOperationContext('sync'),
        trackedCg,
        'durable' as never,
        label,
        () => new Promise<void>((resolve) => {
          events.push(label);
          capture(resolve);
        }),
        { source: 'catchup-foreground' },
      )
    );

    const first = run('first', (release) => { releaseFirst = release; });
    await tick();
    const second = run('second', (release) => { releaseSecond = release; });
    await tick();
    expect(events).toEqual(['first', 'second']);
    releaseFirst();
    releaseSecond();
    await Promise.all([first, second]);
  });

  it('does not derive a reservation from an RFC-64 policy without complete providers', async () => {
    const contextGraphId = 'urn:cg:rfc64-no-complete-provider';
    const agentLike = {
      config: {
        syncGlobalMaxInflight: 2,
        syncGlobalQueueLimit: 4,
        rfc64PublicCatalogBootstrap: {
          acceptedPublicPolicies: [{
            policyEnvelope: { payload: { contextGraphId, accessPolicy: 0 } },
            completeSwmProviders: [],
          }],
        },
      },
      node: { stopSignal: undefined },
      log: { info: () => {}, warn: () => {}, debug: () => {} },
    };
    const events: string[] = [];
    let releaseFirst!: () => void;
    let releaseSecond!: () => void;
    const run = (label: string, capture: (release: () => void) => void) => (
      LifecycleSyncMethods.prototype.runContextGraphSyncWithBackpressure.call(
        agentLike as never,
        createOperationContext('sync'),
        contextGraphId,
        'durable' as never,
        label,
        () => new Promise<void>((resolve) => {
          events.push(label);
          capture(resolve);
        }),
        { source: 'catchup-foreground' },
      )
    );

    const first = run('first', (release) => { releaseFirst = release; });
    await tick();
    const second = run('second', (release) => { releaseSecond = release; });
    await tick();
    expect(events).toEqual(['first', 'second']);
    releaseFirst();
    releaseSecond();
    await Promise.all([first, second]);
  });

  it('does not reserve capacity for unrelated foreground catch-up', async () => {
    const ctx = createOperationContext('sync');
    const selectedCg = 'urn:cg:selected';
    const policy = resolveSyncGlobalBackpressure({
      syncGlobalMaxInflight: 2,
      syncGlobalQueueLimit: 4,
      selectedRecoveryContextGraphIds: [selectedCg],
    });
    const events: string[] = [];
    let releaseA!: () => void;
    let releaseB!: () => void;
    const run = (label: string, onRelease: (release: () => void) => void) => (
      withGlobalSyncBackpressure({
        policy,
        ctx,
        contextGraphId: 'urn:cg:ordinary',
        label,
        lane: 'durable',
        source: 'catchup-foreground',
      }, async () => new Promise<void>((resolve) => {
        events.push(label);
        onRelease(resolve);
      }))
    );
    const first = run('ordinary-a', (release) => { releaseA = release; });
    await tick();
    const second = run('ordinary-b', (release) => { releaseB = release; });
    await tick();
    expect(events).toEqual(['ordinary-a', 'ordinary-b']);
    releaseA();
    releaseB();
    await Promise.all([first, second]);
  });

  it('keeps fast capacity and one slow foreground slot available while background sync is active', async () => {
    const ctx = createOperationContext('sync');
    const policy = resolveSyncGlobalBackpressure({
      syncAdmission: {
        globalMaxInflight: 3,
        fast: { maxInflight: 1, queueLimit: 2, queueTimeoutMs: 100 },
        slow: {
          maxInflight: 2,
          foregroundReserved: 1,
          foregroundQueueLimit: 2,
          backgroundMaxInflight: 1,
          backgroundQueueLimit: 0,
        },
      },
    });
    const events: string[] = [];
    let releaseBackground: (() => void) | undefined;
    let releaseForeground: (() => void) | undefined;
    let releaseFast: (() => void) | undefined;

    const background = withGlobalSyncBackpressure({
      policy, ctx, label: 'durable:background', lane: 'durable', source: 'on-connect',
    }, async () => {
      events.push('background-start');
      await new Promise<void>((resolve) => { releaseBackground = resolve; });
    });
    await tick();

    await expect(withGlobalSyncBackpressure({
      policy, ctx, label: 'durable:background-duplicate', lane: 'durable', source: 'reconcile',
    }, async () => { events.push('background-duplicate-start'); }))
      .rejects.toMatchObject({ reason: 'queue_full' });

    const foreground = withGlobalSyncBackpressure({
      policy, ctx, label: 'durable:foreground', lane: 'durable', source: 'catchup-foreground',
    }, async () => {
      events.push('foreground-start');
      await new Promise<void>((resolve) => { releaseForeground = resolve; });
    });
    const fast = withGlobalSyncBackpressure({
      policy, ctx, label: 'changelog:delta', lane: 'changelog', source: 'reconcile',
    }, async () => {
      events.push('fast-start');
      await new Promise<void>((resolve) => { releaseFast = resolve; });
    });
    await tick();

    try {
      expect(events).toEqual(['background-start', 'foreground-start', 'fast-start']);
      expect(getSyncBackpressureSnapshot(policy)).toMatchObject({
        inflight: 3,
        queued: 0,
        limit: 3,
        queueLimit: 4,
      });
    } finally {
      releaseBackground?.();
      releaseForeground?.();
      releaseFast?.();
      await Promise.all([background, foreground, fast]);
    }
  });
});
