// First: it mocks `node:worker_threads` for the bridge + worker round trip at
// the end of this file, before `catchup-runner.ts` is loaded below.
import { runCatchupThroughBridge } from './helpers/catchup-runner-worker-test-harness.js';
import { describe, expect, it, vi } from 'vitest';
import {
  emptySharedMemorySyncResult,
  sharedMemoryPeerDeliveriesFor,
  type ContextGraphReadinessMetadataV1,
  type DKGAgent,
} from '@origintrail-official/dkg-agent';
import { createIncompleteDurableSyncResult, skippedDurableSync } from '@origintrail-official/dkg-agent/dist/sync/durable-progress.js';
import { Rfc64SwmRecoveryTargetRevokedErrorV1 } from '@origintrail-official/dkg-agent/dist/dkg-agent-rfc64-swm-recovery-runtime.js';
import { recordSharedMemoryPhaseFailure } from '@origintrail-official/dkg-agent/dist/sync/shared-memory-diagnostics.js';
import {
  catchupReadinessResult,
  durableDiagnostics,
  sharedMemoryDiagnostics,
  type ReadinessResult,
} from './_helpers/catchup-readiness-fixtures.js';
import type { CatchupJobResult } from '../src/catchup-runner.js';
import {
  CONTEXT_GRAPH_READINESS_VERSION,
  catchupResultHasCleanResponse,
  classifyContextGraphCatchupReadiness,
  classifyNameHashOnlyCatchup,
} from '../src/context-graph-readiness.js';

function mixedPeerResult(verifiedDataPeers: number): CatchupJobResult {
  return catchupReadinessResult({
    connectedPeers: 2, totalPeers: 2, selectedPeers: 2, syncCapablePeers: 2,
    peersTried: 2, peersResponded: 2, peersSucceeded: verifiedDataPeers > 0 ? 1 : 0,
    dataSynced: 5, denied: true, deniedPeers: 1,
    cleanPlaneCompletions: {
      durable: { verifiedDataPeers, verifiedPrivateOnlyPeers: 0, emptyPeers: 0 },
      sharedMemory: { verifiedDataPeers: 0, emptyPeers: 0 },
    },
    diagnostics: {
      noProtocolPeers: 0,
      durable: durableDiagnostics({ fetchedDataTriples: 5, insertedDataTriples: 5,
        bytesReceived: 50, timedOutPhases: 1, completedPhases: 1, deniedPhases: 1 }),
      sharedMemory: sharedMemoryDiagnostics(),
    },
  });
}

function durableMetaOnlyResult(): CatchupJobResult {
  const result = mixedPeerResult(0);
  result.dataSynced = 0;
  result.denied = false;
  result.deniedPeers = 0;
  result.peersSucceeded = 1;
  if (!result.diagnostics?.durable) {
    throw new Error('durable diagnostics missing');
  }
  result.diagnostics.durable.fetchedDataTriples = 0;
  result.diagnostics.durable.insertedDataTriples = 0;
  result.diagnostics.durable.fetchedMetaTriples = 8;
  result.diagnostics.durable.insertedMetaTriples = 8;
  result.diagnostics.durable.metaOnlyResponses = 1;
  result.diagnostics.durable.timedOutPhases = 0;
  return result;
}

describe('context graph catch-up readiness classification', () => {
  const readinessBeforeCatchup = {
    version: 0,
    durableVerified: false,
    sharedMemoryVerified: false,
    updatedAt: 0,
  };
  const swmVerifiedReadinessBeforeCatchup = {
    version: CONTEXT_GRAPH_READINESS_VERSION,
    durableVerified: false,
    sharedMemoryVerified: true,
    updatedAt: 1,
  };

  const swmOnlyResult = () => catchupReadinessResult({
    connectedPeers: 1, peersResponded: 1, peersSucceeded: 1, sharedMemorySynced: 29,
    cleanPlaneCompletions: {
      durable: { verifiedDataPeers: 0, verifiedPrivateOnlyPeers: 0, emptyPeers: 0 },
      sharedMemory: { verifiedDataPeers: 1, emptyPeers: 0 },
    },
  });

  it('keeps independent readiness when only peer transfers are disabled', () => {
    const disabled = { ...catchupReadinessResult(), planesNotAttempted: { durable: 'disabled' as const } };
    const proven = classifyContextGraphCatchupReadiness({
      result: disabled, includeSharedMemory: false, readinessBeforeCatchup,
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } },
      independentPlaneEvidence: { durable: { ready: true, persistable: true } },
    });
    expect(proven).toMatchObject({ jobStatus: 'done', statePatch: { synced: true }, readinessPatch: { durableVerified: true } });
    expect(proven.error).toBeUndefined();
    const shared = classifyContextGraphCatchupReadiness({
      result: { ...swmOnlyResult(), planesNotAttempted: { durable: 'disabled' } }, includeSharedMemory: true, readinessBeforeCatchup,
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
    });
    expect(shared).toMatchObject({ readinessPatch: { durableVerified: false, sharedMemoryVerified: true } });
    expect(shared.error).toContain('requested data plane');
    const unregistered = classifyContextGraphCatchupReadiness({
      result: disabled, includeSharedMemory: false, readinessBeforeCatchup,
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' },
        authority: { outcome: 'allowed', registration: 'unregistered' } },
    });
    expect(unregistered.durablePlane).toBe('not-applicable');
    expect(unregistered.readinessPatch?.durableVerified).not.toBe(true);
    expect(unregistered.error ?? '').not.toContain('DKG_DURABLE_SYNC_ENABLED');
  });

  it.each(['denied', 'unavailable'] as const)(
    'invalidates all readiness when completion authority is %s despite peer data and prior proof',
    (outcome) => {
      const classification = classifyContextGraphCatchupReadiness({
        result: swmOnlyResult(), includeSharedMemory: true,
        inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome } },
        readinessBeforeCatchup: { ...swmVerifiedReadinessBeforeCatchup, durableVerified: true },
      });
      expect(classification).toMatchObject({
        jobStatus: outcome === 'denied' ? 'denied' : 'unreachable', durablePlane: 'required',
        readinessPatch: { durableVerified: false, sharedMemoryVerified: false },
        statePatch: { synced: false, sharedMemorySynced: false, metaSynced: true, pendingMeta: false },
      });
      expect(classification.eventPayload).toBeUndefined();
    },
  );

  it.each([
    ['registered', { outcome: 'allowed' as const }, 'required', 'unreachable'],
    ['unregistered', { outcome: 'allowed' as const, registration: 'unregistered' as const }, 'not-applicable', 'unreachable'],
    ['revoked', { outcome: 'denied' as const }, 'required', 'denied'],
  ] as const)('fails closed on an invalidated %s inspection without changing applicability', (
    _label, authority, durablePlane, jobStatus,
  ) => {
    const classification = classifyContextGraphCatchupReadiness({
      result: swmOnlyResult(), includeSharedMemory: true,
      inspection: { kind: 'invalidated', authority },
      readinessBeforeCatchup: { ...swmVerifiedReadinessBeforeCatchup, durableVerified: true },
    });
    expect(classification).toMatchObject({
      jobStatus, durablePlane,
      statePatch: { synced: false, sharedMemorySynced: false },
      readinessPatch: { durableVerified: false, sharedMemoryVerified: false },
    });
    expect(classification.statePatch).not.toHaveProperty('metaSynced');
    expect(classification.eventPayload).toBeUndefined();
  });

  it('withholds clean peer readiness when current metadata policy is unavailable', () => {
    const classification = classifyContextGraphCatchupReadiness({
      result: swmOnlyResult(), includeSharedMemory: true,
      inspection: {
        kind: 'current', metadata: { kind: 'unavailable' }, authority: { outcome: 'allowed' },
      },
      readinessBeforeCatchup: swmVerifiedReadinessBeforeCatchup,
    });
    expect(classification).toMatchObject({
      jobStatus: 'unreachable',
      statePatch: { synced: false, sharedMemorySynced: false },
      readinessPatch: { durableVerified: false, sharedMemoryVerified: false },
    });
    expect(classification.statePatch).not.toHaveProperty('metaSynced');
  });

  it('classifies current qualified absence and a subsequent registration without manufacturing VM proof', () => {
    const input = {
      result: swmOnlyResult(), includeSharedMemory: true,
      readinessBeforeCatchup,
    };
    const unregistered = classifyContextGraphCatchupReadiness({
      ...input, inspection: {
        kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' },
        authority: { outcome: 'allowed', registration: 'unregistered' },
      },
    });
    expect(unregistered).toMatchObject({ jobStatus: 'done', durablePlane: 'not-applicable' });
    expect(unregistered.readinessPatch).toEqual({ durableVerified: false, sharedMemoryVerified: true });
    const registered = classifyContextGraphCatchupReadiness({
      ...input, inspection: {
        kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' },
        authority: { outcome: 'allowed' },
      },
    });
    expect(registered).toMatchObject({ jobStatus: 'unreachable', durablePlane: 'required' });
    expect(registered.readinessPatch).toEqual(unregistered.readinessPatch);
  });

  it.each(['denied', 'unavailable'] as const)('preserves unchecked metadata when completion authority is %s', (outcome) => {
    const classification = classifyContextGraphCatchupReadiness({
      result: catchupReadinessResult(), includeSharedMemory: true,
      inspection: { kind: 'current', metadata: { kind: 'unchecked' }, authority: { outcome } },
      readinessBeforeCatchup: swmVerifiedReadinessBeforeCatchup,
    });
    expect(classification.statePatch).toEqual({ synced: false, sharedMemorySynced: false });
    expect(classification.readinessPatch).toEqual({ durableVerified: false, sharedMemoryVerified: false });
    expect(classification.eventPayload).toBeUndefined();
  });

  it('uses a clean per-peer completion even when aggregate diagnostics contain denial and timeout', () => {
    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } },
      result: mixedPeerResult(1),
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });

    expect(classification).toMatchObject({
      jobStatus: 'done',
      statePatch: {
        synced: true,
        sharedMemorySynced: false,
      },
      readinessPatch: {
        durableVerified: true,
        sharedMemoryVerified: false,
      },
    });
  });

  it('uses a clean private-only durable completion even when another peer denies and times out', () => {
    const result = mixedPeerResult(0);
    result.dataSynced = 0;
    result.peersSucceeded = 1;
    if (!result.cleanPlaneCompletions || !result.diagnostics?.durable) {
      throw new Error('durable completion evidence missing');
    }
    result.cleanPlaneCompletions.durable.verifiedPrivateOnlyPeers = 1;
    result.diagnostics.durable.fetchedDataTriples = 0;
    result.diagnostics.durable.insertedDataTriples = 0;
    result.diagnostics.durable.verifiedPrivateOnlyResponses = 1;

    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });

    expect(classification).toMatchObject({
      jobStatus: 'done',
      statePatch: {
        synced: true,
        sharedMemorySynced: false,
      },
      readinessPatch: {
        durableVerified: true,
        sharedMemoryVerified: false,
      },
      eventPayload: {
        dataSynced: 0,
        sharedMemorySynced: 0,
        verifiedPrivateOnlyResponses: 1,
      },
    });
  });

  it('accepts legacy-runner diagnostics for a clean verified private-only durable response', () => {
    const result = mixedPeerResult(0);
    delete result.cleanPlaneCompletions;
    result.dataSynced = 0;
    result.denied = false;
    result.deniedPeers = 0;
    result.peersSucceeded = 1;
    if (!result.diagnostics?.durable) throw new Error('durable diagnostics missing');
    result.diagnostics.durable.fetchedMetaTriples = 8;
    result.diagnostics.durable.fetchedDataTriples = 0;
    result.diagnostics.durable.insertedMetaTriples = 8;
    result.diagnostics.durable.insertedDataTriples = 0;
    result.diagnostics.durable.verifiedPrivateOnlyResponses = 1;
    result.diagnostics.durable.timedOutPhases = 0;
    result.diagnostics.durable.deniedPhases = 0;

    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });

    expect(classification).toMatchObject({
      jobStatus: 'done',
      readinessPatch: {
        durableVerified: true,
        sharedMemoryVerified: false,
      },
      eventPayload: {
        verifiedPrivateOnlyResponses: 1,
      },
    });
  });

  it('keeps same-peer partial progress unready when no peer completed cleanly', () => {
    const result = mixedPeerResult(0);
    // The worker may count a peer that committed useful partial progress as a
    // liveness success. That counter is deliberately not readiness evidence.
    result.peersSucceeded = 1;
    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });

    expect(classification).toMatchObject({
      jobStatus: 'partial',
      readinessPatch: {
        durableVerified: false,
        sharedMemoryVerified: false,
      },
    });
    expect(classification.eventPayload).toBeUndefined();
  });

  it('does not let clean shared memory mask incomplete durable VM', () => {
    const result = mixedPeerResult(0);
    result.denied = false;
    result.deniedPeers = 0;
    result.peersSucceeded = 1;
    result.sharedMemorySynced = 7;
    result.cleanPlaneCompletions!.sharedMemory.verifiedDataPeers = 1;
    result.diagnostics!.sharedMemory.fetchedDataTriples = 7;
    result.diagnostics!.sharedMemory.insertedDataTriples = 7;
    result.diagnostics!.sharedMemory.completedPhases = 1;

    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: true,
      readinessBeforeCatchup,
    });

    expect(classification).toMatchObject({
      jobStatus: 'partial',
      statePatch: {
        // The existing compatibility/write-readiness bit may be opened by a
        // persisted usable plane; the terminal job verdict may not.
        synced: true,
        sharedMemorySynced: true,
      },
      readinessPatch: {
        durableVerified: false,
        sharedMemoryVerified: true,
      },
      eventPayload: {
        dataSynced: 0,
        sharedMemorySynced: 7,
      },
    });
    expect(classification.error).toContain('incomplete plane remains unready');
  });

  it('accepts an explicit selected-SWM terminal proof with no new inserts', () => {
    const result = mixedPeerResult(1);
    result.denied = false;
    result.deniedPeers = 0;
    result.sharedMemorySynced = 0;
    result.cleanPlaneCompletions!.sharedMemory.selectedScopeCompletePeers = 1;
    // These remain raw telemetry from voluntary yields that the selected lane
    // resolved before producing its terminal verdict. They must not be erased,
    // and they must not override the stronger typed proof either.
    result.diagnostics!.sharedMemory.failedPhases = 1;
    result.diagnostics!.sharedMemory.timedOutPhases = 1;
    result.diagnostics!.sharedMemory.emptyResponses = 1;

    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: true,
      readinessBeforeCatchup,
    });

    expect(classification).toMatchObject({
      jobStatus: 'done',
      statePatch: {
        synced: true,
        sharedMemorySynced: true,
      },
      readinessPatch: {
        durableVerified: true,
        sharedMemoryVerified: true,
      },
      eventPayload: {
        sharedMemorySynced: 0,
      },
    });
  });

  it('does not let previously verified shared memory mask a later durable-only request', () => {
    const result = durableMetaOnlyResult();

    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: false,
      readinessBeforeCatchup: swmVerifiedReadinessBeforeCatchup,
    });

    expect(classification).toMatchObject({
      jobStatus: 'unreachable',
      statePatch: { synced: true, sharedMemorySynced: true },
      readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
    });
  });

  it('reports the private durable-VM shortfall when SWM was already verified', () => {
    const result = durableMetaOnlyResult();

    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: true,
      readinessBeforeCatchup: swmVerifiedReadinessBeforeCatchup,
    });

    expect(classification).toMatchObject({
      jobStatus: 'unreachable',
      error: 'Shared-memory context-graph data synchronized, but durable VM catch-up did not complete. Retry to finish finalized VM synchronization.',
      statePatch: { synced: true, sharedMemorySynced: true },
      readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
    });
  });

  // Emptiness is only provable as a whole-round verdict: an empty response is
  // byte-identical whether the peer hosts an empty graph or has never heard of
  // it, so a clean-empty peer proves the plane only when NOBODY in the round
  // delivered content and nothing failed.
  function publicEmptyRoundResult(): CatchupJobResult {
    const result = mixedPeerResult(0);
    result.dataSynced = 0;
    result.peersSucceeded = 2;
    result.denied = false;
    result.deniedPeers = 0;
    if (!result.cleanPlaneCompletions || !result.diagnostics?.durable) {
      throw new Error('durable completion evidence missing');
    }
    result.cleanPlaneCompletions.durable.emptyPeers = 2;
    result.diagnostics.durable.fetchedDataTriples = 0;
    result.diagnostics.durable.insertedDataTriples = 0;
    result.diagnostics.durable.emptyResponses = 2;
    result.diagnostics.durable.timedOutPhases = 0;
    result.diagnostics.durable.deniedPhases = 0;
    result.diagnostics.durable.completedPhases = 4;
    return result;
  }

  it('persists a unanimously clean-empty round only because it was FULLY accounted', () => {
    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result: publicEmptyRoundResult(),
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });

    expect(classification).toMatchObject({
      jobStatus: 'done',
      statePatch: {
        synced: true,
        sharedMemorySynced: false,
      },
      // Every attempted peer answered (`failedPeers: 0`), so the empty verdict
      // was taken over the whole peer set and may be written down. The same
      // round with a peer unaccounted for must NOT be — see the next case.
      readinessPatch: {
        durableVerified: true,
        sharedMemoryVerified: false,
      },
    });

    // `synced` is a second persisted readiness bit and gates write preflight,
    // so it has to carry the SAME verdict as the provenance patch.
    expect(classification.statePatch?.synced)
      .toBe(classification.readinessPatch?.durableVerified);
  });

  it('does not settle a round where one peer answered empty but never completed', () => {
    // The shape the fully-accounted check alone cannot see. Peer A completes
    // empty; peer B returns an empty payload but `complete: false`.
    // `catchupPeerPlaneEvidence` erases B to an all-zero record, so `emptyPeers`
    // stays 1 and — because an incomplete round is NOT a transport failure —
    // `failedPeers` stays 0. Both the unanimous-empty proof and the
    // fully-accounted gate would therefore pass, and the graph would be frozen
    // as synced on half an answer.
    const mixed = publicEmptyRoundResult();
    mixed.cleanPlaneCompletions!.durable.emptyPeers = 1;
    mixed.cleanPlaneCompletions!.durable.incompleteResponders = 1;
    mixed.diagnostics!.durable.emptyResponses = 2;
    mixed.diagnostics!.durable.failedPeers = 0;

    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result: mixed,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });

    expect(classification.jobStatus).not.toBe('done');
    expect(classification.readinessPatch).toMatchObject({ durableVerified: false });
    // …and nothing opens the writeability gate either.
    expect(classification.statePatch?.synced).toBe(false);
  });

  it('re-derives an empty verdict instead of carrying it into the next run', () => {
    // The false-`done` residual: with no authoritative curator, one unrelated
    // empty response alongside transport-level peer failures satisfies the
    // unanimous-empty proof. That is survivable as a per-run verdict, but the
    // readiness OR against `readinessBeforeCatchup` would otherwise make it
    // permanent — every later run would report `done` without re-proving
    // anything, which is exactly the false-`done` class issue #2006 targets.
    const firstRun = publicEmptyRoundResult();
    firstRun.cleanPlaneCompletions!.durable.emptyPeers = 1;
    firstRun.diagnostics!.durable.emptyResponses = 1;
    firstRun.diagnostics!.durable.failedPeers = 1;

    const first = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result: firstRun,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });
    expect(first.jobStatus).toBe('done');
    expect(first.readinessPatch).toMatchObject({ durableVerified: false });
    // …and the subscription must not be marked synced either, or write
    // preflight (`contextGraphRowIsWritable`: `subscribed && synced`) would
    // grant durable readiness the provenance store deliberately withheld.
    expect(first.statePatch?.synced).toBe(false);

    // Second run: metadata only, nothing proven. Feed back exactly what run one
    // persisted. If the empty verdict had been frozen, this would still say
    // `done` while proving nothing.
    const secondRun = publicEmptyRoundResult();
    secondRun.cleanPlaneCompletions!.durable.emptyPeers = 0;
    secondRun.diagnostics!.durable.emptyResponses = 0;
    secondRun.diagnostics!.durable.metaOnlyResponses = 1;

    const second = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result: secondRun,
      includeSharedMemory: false,
      readinessBeforeCatchup: {
        ...readinessBeforeCatchup,
        version: CONTEXT_GRAPH_READINESS_VERSION,
        durableVerified: first.readinessPatch!.durableVerified!,
      },
    });
    expect(second.jobStatus).not.toBe('done');

    // The other half of the contract: readiness proven by CONTENT is still
    // sticky, so a graph that really did sync does not re-prove itself forever.
    const proven = publicEmptyRoundResult();
    proven.dataSynced = 12;
    proven.cleanPlaneCompletions!.durable.verifiedDataPeers = 1;
    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result: proven,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    }).readinessPatch).toMatchObject({ durableVerified: true });
  });

  it('does not accept a public clean-empty peer when another peer denies', () => {
    // A denial means we did not hear from every peer, so "nobody has anything"
    // is not established. Before #2006 this returned `done`.
    const result = publicEmptyRoundResult();
    result.denied = true;
    result.deniedPeers = 1;
    result.cleanPlaneCompletions!.durable.emptyPeers = 1;
    result.diagnostics!.durable.emptyResponses = 1;
    result.diagnostics!.durable.deniedPhases = 1;

    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });

    expect(classification.jobStatus).not.toBe('done');
    expect(classification).toMatchObject({
      jobStatus: 'unreachable',
      readinessPatch: { durableVerified: false, sharedMemoryVerified: false },
    });
  });

  it('does not let a clean-empty peer mask a data-bearing peer that failed', () => {
    // The exact reported #2006 shape: 122,705 triples fetched, five phases
    // failed, no verified data completion, and unrelated peers answering empty.
    const result = publicEmptyRoundResult();
    result.cleanPlaneCompletions!.durable.emptyPeers = 1;
    result.diagnostics!.durable.emptyResponses = 1;
    result.diagnostics!.durable.fetchedDataTriples = 122_705;
    result.diagnostics!.durable.failedPhases = 5;

    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });

    expect(classification.jobStatus).not.toBe('done');
    expect(classification.readinessPatch).toMatchObject({ durableVerified: false });
  });

  it('applies the same fail-closed empty rule to a legacy runner result', () => {
    // A result without `cleanPlaneCompletions` (an older in-process runner
    // during a rolling upgrade) takes the compatibility branch. It must not be
    // a way around the round-level guard.
    const masked = publicEmptyRoundResult();
    delete masked.cleanPlaneCompletions;
    masked.diagnostics!.durable.fetchedDataTriples = 122_705;
    masked.diagnostics!.durable.failedPhases = 5;

    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result: masked,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    }).jobStatus).not.toBe('done');

    // …and a legacy result from a genuinely empty round still settles.
    const clean = publicEmptyRoundResult();
    delete clean.cleanPlaneCompletions;
    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result: clean,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    })).toMatchObject({
      jobStatus: 'done',
      // Same rule as the non-legacy path: a fully accounted empty round is
      // written down, a partial one is not.
      readinessPatch: { durableVerified: true },
    });

    // The partial-round half of that rule, on the legacy branch too.
    const lossy = publicEmptyRoundResult();
    delete lossy.cleanPlaneCompletions;
    lossy.diagnostics!.durable.failedPeers = 1;
    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result: lossy,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    })).toMatchObject({
      jobStatus: 'done',
      readinessPatch: { durableVerified: false },
      statePatch: { synced: false },
    });
  });

  it('never proves a private plane from an empty round', () => {
    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } },
      result: publicEmptyRoundResult(),
      includeSharedMemory: false,
      readinessBeforeCatchup,
    });

    expect(classification.jobStatus).toBe('unreachable');
    expect(classification.readinessPatch).toMatchObject({ durableVerified: false });
  });

  it('settles only durable VM for a registered private graph with pinned zero-chain proof', () => {
    const classification = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } },
      result: catchupReadinessResult(),
      includeSharedMemory: true,

      independentPlaneEvidence: { durable: { ready: true, persistable: true } },
      readinessBeforeCatchup,
    });
    expect(classification).toMatchObject({
      jobStatus: 'unreachable', durablePlane: 'required',
      statePatch: { synced: true, sharedMemorySynced: false },
      readinessPatch: { durableVerified: true, sharedMemoryVerified: false },
    });
  });

  it('keeps peer denial while persisting an independent finalized empty-VM proof', () => {
    const deniedRound = catchupReadinessResult({
      connectedPeers: 1, totalPeers: 1, selectedPeers: 1, syncCapablePeers: 1,
      peersTried: 1, peersResponded: 1, denied: true, deniedPeers: 1,
    });
    const unproven = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } }, result: deniedRound,
      includeSharedMemory: true,
      readinessBeforeCatchup,
    });
    expect(unproven).toMatchObject({ jobStatus: 'denied' });
    expect(unproven.readinessPatch?.durableVerified).not.toBe(true);

    const proven = classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } }, result: deniedRound,
      includeSharedMemory: true,
      independentPlaneEvidence: { durable: { ready: true, persistable: true } }, readinessBeforeCatchup,
    });
    expect(proven).toMatchObject({
      jobStatus: 'denied',
      statePatch: { synced: true, sharedMemorySynced: false },
      readinessPatch: { durableVerified: true, sharedMemoryVerified: false },
    });
  });

  it('keeps peer denial ahead of metadata from a clean unrequested plane', () => {
    const deniedRound = catchupReadinessResult({
      connectedPeers: 1, totalPeers: 1, selectedPeers: 1, syncCapablePeers: 1,
      peersTried: 1, peersResponded: 1, denied: true, deniedPeers: 1,
      cleanPlaneCompletions: {
        durable: { verifiedDataPeers: 0, emptyPeers: 0 },
        sharedMemory: { verifiedDataPeers: 0, emptyPeers: 1 },
      },
    });
    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'unchecked' }, authority: { outcome: 'allowed' } }, result: deniedRound,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    })).toMatchObject({ jobStatus: 'denied' });
  });

  it.each([
    ['unregistered', { outcome: 'allowed', registration: 'unregistered' }, true, true],
    ['metadata absent', { outcome: 'allowed' }, true, false],
    ['authority unavailable', { outcome: 'unavailable' }, true, true],
  ] as const)('does not persist an independent durable proof without %s authority', (
    _label, completionAuthority, isPrivate, hasConfirmedMeta,
  ) => {
    const classification = classifyContextGraphCatchupReadiness({
      inspection: {
        kind: 'current',
        metadata: hasConfirmedMeta
          ? { kind: 'confirmed', accessPolicy: isPrivate ? 'private' : 'public' }
          : { kind: 'absent' },
        authority: completionAuthority,
      },
      result: catchupReadinessResult(),
      includeSharedMemory: true,

      independentPlaneEvidence: { durable: { ready: true, persistable: true } },
      readinessBeforeCatchup,
    });
    expect(classification.readinessPatch?.durableVerified).not.toBe(true);
    expect(classification.statePatch?.synced).not.toBe(true);
  });

  // A registered public graph with no Knowledge Assets yet. Its host serves the
  // CG definition triples from `<cg>/_meta`, so it answers metadata-only rather
  // than wire-empty and the whole-round rule above can never fire — no peer in
  // the round produced an `emptyResponses`. The curator's own hosted-empty
  // round is the only evidence such a graph can produce.
  function curatorHostedEmptyResult(): CatchupJobResult {
    const result = publicEmptyRoundResult();
    if (!result.cleanPlaneCompletions || !result.diagnostics?.durable) {
      throw new Error('durable completion evidence missing');
    }
    result.cleanPlaneCompletions.durable.emptyPeers = 0;
    result.cleanPlaneCompletions.durable.authorityEmptyPeers = 1;
    result.diagnostics.durable.emptyResponses = 0;
    result.diagnostics.durable.metaOnlyResponses = 1;
    result.diagnostics.durable.fetchedMetaTriples = 9;
    result.diagnostics.durable.insertedMetaTriples = 9;
    return result;
  }

  it('settles a registered-but-empty public graph on the curator hosted-empty round', () => {
    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result: curatorHostedEmptyResult(),
      includeSharedMemory: false,
      readinessBeforeCatchup,
    })).toMatchObject({
      jobStatus: 'done',
      statePatch: { synced: true },
      readinessPatch: { durableVerified: true },
    });
  });

  it.each([
    ['the round came from members rather than the curator', (result: CatchupJobResult) => {
      result.cleanPlaneCompletions!.durable.authorityEmptyPeers = 0;
    }],
    ['another peer delivered data the curator did not have', (result: CatchupJobResult) => {
      result.diagnostics!.durable.fetchedDataTriples = 122_705;
    }],
  ])('keeps the same round unready when %s', (_label, mutate) => {
    const result = curatorHostedEmptyResult();
    mutate(result);

    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    })).toMatchObject({
      jobStatus: 'unreachable',
      readinessPatch: { durableVerified: false },
    });
  });

  it('is not discarded by the denial gate before readiness is evaluated', () => {
    // `cleanCompletionHasResponse` gates the denial and no-response branches
    // that run BEFORE `catchupPlaneReady` is consulted. A new evidence carrier
    // missing from that gate is silently unreachable: the durable plane would
    // be provably ready and the job would still return `denied`, because a
    // shared-memory phase from some other peer was refused.
    const result = curatorHostedEmptyResult();
    result.denied = true;
    result.deniedPeers = 1;
    result.diagnostics!.sharedMemory.deniedPhases = 1;

    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
      result,
      includeSharedMemory: false,
      readinessBeforeCatchup,
    })).toMatchObject({
      jobStatus: 'done',
      readinessPatch: { durableVerified: true },
    });
  });

  it('never settles a PRIVATE plane on a curator hosted-empty round', () => {
    // Private planes stay proof-by-content only: an authorized-but-filtered
    // response is indistinguishable from an empty one on this side of the wire.
    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'private' }, authority: { outcome: 'allowed' } },
      result: curatorHostedEmptyResult(),
      includeSharedMemory: false,
      readinessBeforeCatchup,
    }).jobStatus).toBe('unreachable');
  });
});

/**
 * A registered public graph whose VM its RFC-64 catalog owns. The agent refuses
 * the legacy durable lane for it, so the runner asks no peer for the VM and
 * reports that plane as the catalog's (`planesNotAttempted`). On testnet every
 * such job ended `unreachable` with its shared memory proven and nothing
 * missing. The terminal status now leaves that plane to the catalog. Nothing
 * else changes: the VM earns no readiness, and every other shape classifies
 * exactly as it did.
 */
describe('a VM plane left to the graph\'s RFC-64 catalog', () => {
  const before = { version: 0, durableVerified: false, sharedMemoryVerified: false, updatedAt: 0 };
  const PUBLIC = {
    kind: 'current', metadata: { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' },
  } as const;
  const PRIVATE = { ...PUBLIC, metadata: { kind: 'confirmed', accessPolicy: 'private' } } as const;

  /**
   * The testnet round: sixteen peers answered shared memory, three holding
   * only what the member already had, and the one VM request was refused.
   */
  const heldRound = (overrides: Partial<ReadinessResult> = {}) => catchupReadinessResult({
    connectedPeers: 16, totalPeers: 16, selectedPeers: 16, syncCapablePeers: 16,
    peersTried: 16, peersResponded: 16, peersSucceeded: 16,
    cleanPlaneCompletions: {
      durable: { verifiedDataPeers: 0, verifiedPrivateOnlyPeers: 0, emptyPeers: 0 },
      sharedMemory: { verifiedDataPeers: 0, emptyPeers: 13, heldContentPeers: 3 },
    },
    diagnostics: {
      noProtocolPeers: 0,
      durable: durableDiagnostics(),
      sharedMemory: sharedMemoryDiagnostics({ emptyResponses: 13, completedPhases: 32, fetchedMetaTriples: 57 }),
    },
    ...overrides,
  });
  const catalogOwned = (result: ReadinessResult): ReadinessResult => ({
    ...result, planesNotAttempted: { durable: 'catalog-owned' },
  });
  const classify = (
    result: CatchupJobResult,
    inspection: typeof PUBLIC | typeof PRIVATE = PUBLIC,
    includeSharedMemory = true,
  ) => classifyContextGraphCatchupReadiness({
    result, includeSharedMemory, inspection, readinessBeforeCatchup: before,
  });

  it('ends the job done once the requested shared memory is proven, earning the VM nothing', () => {
    const asBefore = classify(heldRound());
    const leftToCatalog = classify(catalogOwned(heldRound()));

    expect(asBefore).toMatchObject({
      jobStatus: 'unreachable',
      error: 'Context-graph catch-up did not complete cleanly for every requested data plane. Retry once the network is healthier.',
    });
    expect(leftToCatalog.jobStatus).toBe('done');
    expect(leftToCatalog.error).toBeUndefined();
    // The job view's enum is unchanged: the VM plane still applies to the graph.
    expect(leftToCatalog.durablePlane).toBe('required');
    // Readiness exactly as before: shared memory proven and sticky, the VM not.
    expect(leftToCatalog.readinessPatch).toEqual({ durableVerified: false, sharedMemoryVerified: true });
    expect(leftToCatalog.readinessPatch).toEqual(asBefore.readinessPatch);
    expect(leftToCatalog.statePatch).toEqual(asBefore.statePatch);
    expect(leftToCatalog.statePatch).toMatchObject({ synced: true, sharedMemorySynced: true });
    expect(leftToCatalog.eventPayload).toEqual(asBefore.eventPayload);
  });

  it.each([
    ['no peer proved it', {
      peersSucceeded: 13,
      cleanPlaneCompletions: {
        durable: { verifiedDataPeers: 0, verifiedPrivateOnlyPeers: 0, emptyPeers: 0 },
        sharedMemory: { verifiedDataPeers: 0, emptyPeers: 13, incompleteResponders: 3 },
      },
      diagnostics: {
        noProtocolPeers: 0,
        durable: durableDiagnostics(),
        sharedMemory: sharedMemoryDiagnostics({ emptyResponses: 13, completedPhases: 26, timedOutPhases: 3 }),
      },
    }, 'unreachable'],
    ['the job ended with it part-way', {
      peersSucceeded: 0, sharedMemorySynced: 4,
      cleanPlaneCompletions: {
        durable: { verifiedDataPeers: 0, verifiedPrivateOnlyPeers: 0, emptyPeers: 0 },
        sharedMemory: { verifiedDataPeers: 0, emptyPeers: 0, incompleteResponders: 16 },
      },
      diagnostics: {
        noProtocolPeers: 0,
        durable: durableDiagnostics(),
        sharedMemory: sharedMemoryDiagnostics({
          fetchedDataTriples: 4, insertedDataTriples: 4, bytesReceived: 400, timedOutPhases: 16,
        }),
      },
    }, 'partial'],
  ] as const)('keeps the job as it was when %s', (_label, overrides, jobStatus) => {
    const round = heldRound(overrides as Partial<ReadinessResult>);
    const asBefore = classify(round);

    expect(asBefore.jobStatus).toBe(jobStatus);
    expect(classify(catalogOwned(round))).toEqual(asBefore);
  });

  it('keeps a private graph\'s job as it was', () => {
    const asBefore = classify(heldRound(), PRIVATE);

    expect(asBefore).toMatchObject({
      jobStatus: 'unreachable',
      error: 'Shared-memory context-graph data synchronized, but durable VM catch-up did not complete. Retry to finish finalized VM synchronization.',
    });
    expect(classify(catalogOwned(heldRound()), PRIVATE)).toEqual(asBefore);
  });

  it('keeps a job that did not ask for shared memory as it was', () => {
    const asBefore = classify(heldRound(), PUBLIC, false);

    expect(asBefore.jobStatus).toBe('unreachable');
    expect(classify(catalogOwned(heldRound()), PUBLIC, false)).toEqual(asBefore);
  });

  it.each([
    ['the legacy lane ran it for every peer and it timed out', durableDiagnostics({ timedOutPhases: 1, resumedPhases: 1 })],
    ['one peer ran it and the others were refused', durableDiagnostics({ completedPhases: 1, emptyResponses: 0 })],
  ])('still requires a VM plane when %s: the runner reports no catalog plane', (_label, durable) => {
    // The runner reports the plane as the catalog's only when no peer ran it.
    const round = heldRound({
      diagnostics: { ...heldRound().diagnostics, durable },
    });

    expect(round.planesNotAttempted).toBeUndefined();
    expect(classify(round)).toMatchObject({
      jobStatus: 'unreachable',
      readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
    });
  });
});

/**
 * T16 (#2050) — byte-equality characterization of EVERY terminal `error` string
 * this module can emit.
 *
 * WHY THESE PASS ON THE PRE-FIX TREE, DELIBERATELY. These are characterization
 * tests, written BEFORE Chunk 5 appends anything. All ten strings previously
 * appeared ONLY in `context-graph-readiness.ts` — no test, no node-ui reference,
 * no snapshot — so "the other strings are unchanged" was unverifiable. Passing
 * pre-fix is their entire purpose; they are not evidence that any fix works.
 * T16b (the appended shortfall) is the row that must fail pre-fix.
 *
 * Chunk 5 appends to exactly ONE of these — the `madeIncompleteProgress`
 * message — which is therefore asserted as an exact PREFIX. The other nine are
 * full equality and must stay byte-identical.
 */
describe('T16 — terminal readiness strings are byte-identical', () => {
  const before = { version: 0, durableVerified: false, sharedMemoryVerified: false, updatedAt: 0 };

  /** Every clean-response disjunct is false, reaching the tail branches. */
  function unresponsive() {
    return catchupReadinessResult();
  }

  function responding(): CatchupJobResult {
    const r = unresponsive();
    r.connectedPeers = 1; r.totalPeers = 1; r.selectedPeers = 1; r.syncCapablePeers = 1;
    r.peersTried = 1; r.peersResponded = 1; r.peersSucceeded = 1;
    return r;
  }

  /**
   * A clean response that proves NOTHING. Proving the plane instead
   * (`verifiedDataPeers = 1`) makes `catchupPlaneProvenByData` fire, so
   * `missingGraphProof` is false and the classification returns `done` with no
   * error at all — the metadata-only route reaches the clean-response gate while
   * leaving every proof path false.
   */
  function metadataOnly(): CatchupJobResult {
    const r = responding();
    r.diagnostics!.durable.fetchedMetaTriples = 10;
    r.diagnostics!.durable.metaOnlyResponses = 1;
    return r;
  }

  function durableProven(): CatchupJobResult {
    const r = responding();
    r.dataSynced = 5;
    r.diagnostics!.durable.insertedDataTriples = 5;
    r.diagnostics!.durable.completedPhases = 1;
    r.cleanPlaneCompletions!.durable.verifiedDataPeers = 1;
    return r;
  }

  const classify = (
    result: CatchupJobResult,
    over: Partial<{ includeSharedMemory: boolean; metadata: ContextGraphReadinessMetadataV1 }> = {},
  ) => classifyContextGraphCatchupReadiness({
    inspection: { kind: 'current', metadata: over.metadata ?? { kind: 'confirmed', accessPolicy: 'public' }, authority: { outcome: 'allowed' } },
    result, includeSharedMemory: over.includeSharedMemory ?? false,
    readinessBeforeCatchup: before,
  });

  it('pins the missing-authoritative-metadata string', () => {
    const c = classify(metadataOnly(), { metadata: { kind: 'absent' } });
    expect(c.jobStatus).toBe('unreachable');
    expect(c.error).toBe('No peer delivered authoritative context-graph metadata — the curator may be offline, or responding peers do not host this project.');
  });

  it('pins the incomplete-progress sentence as an exact PREFIX (Chunk 5 appends here)', () => {
    const r = responding();
    r.dataSynced = 5;
    r.diagnostics!.durable.insertedDataTriples = 5;
    r.diagnostics!.durable.timedOutPhases = 1;
    const c = classify(r);
    expect(c.jobStatus).toBe('partial');
    expect(c.error).toBe('Verified data was inserted, but this bounded catch-up job ended before the requested plane was complete. The incomplete plane remains unready; graph-level synchronization may continue independently.');
  });

  it('pins the private missing-graph-proof string', () => {
    const c = classify(metadataOnly(), { metadata: { kind: 'confirmed', accessPolicy: 'private' } });
    expect(c.jobStatus).toBe('unreachable');
    expect(c.error).toBe('No authorized context-graph peer delivered verified durable or shared-memory data — empty or metadata-only responses cannot prove a private graph is fully synchronized, and the curator may be offline.');
  });

  it('pins the private durable-ok-shared-memory-incomplete string', () => {
    const c = classify(durableProven(), {
      metadata: { kind: 'confirmed', accessPolicy: 'private' }, includeSharedMemory: true,
    });
    expect(c.jobStatus).toBe('unreachable');
    expect(c.error).toBe('Durable context-graph data synchronized, but shared-memory catch-up did not complete. Retry to finish shared-memory synchronization.');
  });

  it('pins the public not-clean-for-every-plane string', () => {
    const c = classify(metadataOnly());
    expect(c.jobStatus).toBe('unreachable');
    expect(c.error).toBe('Context-graph catch-up did not complete cleanly for every requested data plane. Retry once the network is healthier.');
  });

  it('directs an unverified catalog-owned durable job to catalog recovery', () => {
    const result = { ...unresponsive(), peersTried: 2, peersResponded: 0, planesNotAttempted: { durable: 'catalog-owned' as const } };
    const outcome = classify(result, { includeSharedMemory: false });
    expect(outcome.jobStatus).toBe('unreachable');
    expect(outcome.error).toContain('catalog recovery');
    const shared = classify(result, { includeSharedMemory: true });
    expect(shared.jobStatus).toBe('unreachable');
    expect(shared.error).toContain('Retry when a peer that hosts the graph is online');
    expect(outcome.readinessPatch).toBeUndefined();
  });

  it('directs a public graph to a hosting peer without asking the user to join', () => {
    const r = unresponsive();
    r.peersTried = 2; r.peersResponded = 0;
    const c = classify(r);
    expect(c.jobStatus).toBe('unreachable');
    expect(c.error).toBe('No peer delivered this context graph’s data. Retry when a peer that hosts the graph is online.');
    const privateGraph = classify(r, { metadata: { kind: 'confirmed', accessPolicy: 'private' }, includeSharedMemory: true });
    expect(privateGraph.jobStatus).toBe('unreachable');
    expect(privateGraph.error).toContain('signed join request');
  });

  it('pins the all-reachable-peers-failed string', () => {
    const r = unresponsive();
    r.peersTried = 2; r.peersResponded = 1;
    const c = classify(r);
    expect(c.jobStatus).toBe('failed');
    expect(c.error).toBe('Sync did not complete — all reachable peers failed (timeouts or transport errors). Retry once the network is healthier.');
  });

  it('pins the no-sync-capable-peers string', () => {
    const r = unresponsive();
    r.connectedPeers = 3; r.totalPeers = 3; r.selectedPeers = 3; r.syncCapablePeers = 0;
    const c = classify(r);
    expect(c.jobStatus).toBe('unreachable');
    expect(c.error).toBe('No sync-capable peers found for catch-up — the curator may be offline.');
  });

  it('pins the no-peers-connected string', () => {
    const c = classify(unresponsive());
    expect(c.jobStatus).toBe('unreachable');
    expect(c.error).toBe("No peers connected — couldn't reach the curator. They may be offline, or your node hasn't bootstrapped to the network yet.");
  });

  it('pins both denial strings, singular and plural', () => {
    // Field-by-field rather than `toMatchObject`: this is the one pair in the
    // set where a partial match would tolerate an extra field appearing on the
    // classification without anyone noticing.
    const one = unresponsive();
    one.denied = true; one.deniedPeers = 1;
    const c1 = classify(one);
    expect(c1.jobStatus).toBe('denied');
    expect(c1.error).toBe('Sync denied by remote peer');

    const many = unresponsive();
    many.denied = true; many.deniedPeers = 3;
    const c3 = classify(many);
    expect(c3.jobStatus).toBe('denied');
    expect(c3.error).toBe('Sync denied by 3 remote peers');
  });

  it('leaves `error` ABSENT on a clean `done` classification', () => {
    // The other direction, and nothing else in this file can see it. Every row
    // above pins a POPULATED error, so all of them would still pass if the
    // module grew a spurious message on the success path — a user-visible
    // regression that a suite of positive assertions is blind to.
    const c = classify(durableProven());
    expect(c.jobStatus).toBe('done');
    expect(c.error).toBeUndefined();
  });
});

/**
 * A subscription known only by its on-chain name hash (Base #33) can never
 * sync under that id. Its terminal text names the actual next step; a
 * "retry" verdict would send the operator in circles.
 */
describe('name-hash-only catch-up classification', () => {
  const hashOnlyMessage = 'Context Graph 0x6de1d646…43f7 is known only by its on-chain name hash; '
    + 'waiting for a peer to reveal the cleartext id, or subscribe with the cleartext id.';

  it('reports a pending name hash as unreachable with the next step', () => {
    const c = classifyNameHashOnlyCatchup({ state: 'name-hash-only', message: hashOnlyMessage });
    expect(c).toEqual({ jobStatus: 'unreachable', error: hashOnlyMessage });
    expect(c?.error).not.toContain('Retry once the network is healthier');
  });

  it('reports a private name hash with its own message', () => {
    const message = 'Context Graph 0x6de1d646…43f7 is private (curated) and known only by its on-chain name hash; …';
    expect(classifyNameHashOnlyCatchup({ state: 'name-hash-only-private', message }))
      .toEqual({ jobStatus: 'unreachable', error: message });
  });

  it('leaves resolved and ordinary graphs to the readiness classifier', () => {
    expect(classifyNameHashOnlyCatchup({ state: 'resolved', message: 'resolves to "acme"' })).toBeNull();
    expect(classifyNameHashOnlyCatchup(null)).toBeNull();
    expect(classifyNameHashOnlyCatchup(undefined)).toBeNull();
  });
});

/**
 * Terminal status of a whole catch-up job: the daemon's real bridge and worker,
 * with only the agent doubled, classified the way the subscribe route does it.
 *
 * The outsider case is the devnet invite/reject-flow shape: a node that is not
 * on a private graph's allowlist has no `_meta` for it, so the graph looks
 * public, legacy durable sync skips it as catalog-authoritative, and no RFC-64
 * public policy admits the selected SWM lane. Nothing is ever sent, so no peer
 * can deny it; the job used to end `failed` with "all reachable peers failed".
 *
 * The race case is an Edge's first subscribe to a public graph: the graph's
 * RFC-64 policy commits in the background while the job prepares, so the lane
 * has to be decided when each call runs.
 */
describe('catch-up terminal status through the bridge and worker', () => {
  const CG = 'cg-terminal-status';
  const PEERS = ['peer-a', 'peer-b', 'peer-c'];
  const before = { version: 0, durableVerified: false, sharedMemoryVerified: false, updatedAt: 0 };

  function nodeAgent(node: {
    isPrivate: boolean;
    pinnedCurator?: string;
    legacySyncAllowed: boolean;
    dispatchReply?: boolean;
    /** The graph's RFC-64 catalog governs its transport; off unless a test says so. */
    catalogTransportActive?: boolean;
    /** Read on every resolver call, so a test can change it mid-job. */
    selectedLane: { lane: 'selected-public' | 'ordinary-private' | null; active: boolean };
    /** Runs on each sync-protocol probe, i.e. after `prepareCatchup` returned. */
    onProbe?: () => void;
    durable: () => Promise<unknown>;
    selectedSharedMemory?: (peerId: string) => Promise<unknown>;
    ordinarySharedMemory?: () => Promise<unknown>;
    /** The node's sync-capable peers; three unless a test needs a wider walk. */
    peers?: readonly string[];
  }) {
    const calls = { durable: 0, selectedSharedMemory: 0, ordinarySharedMemory: 0 };
    const agent = {
      isPrivateContextGraph: async () => node.isPrivate,
      resolveSyncPeerWithProvenance: async () => node.pinnedCurator
        ? { peerId: node.pinnedCurator, provenance: 'metadata' }
        : { peerId: undefined, provenance: 'bootstrap-hint' },
      resolveRfc64CompleteSwmProviderPeerIdsV1: () => node.pinnedCurator ? [node.pinnedCurator] : [],
      resolveRfc64SwmRecoveryRuntimeAuthorityV1: (contextGraphId: string) => ({
        kind: 'rfc64-swm-recovery-runtime-authority-v1',
        contextGraphId,
        ...node.selectedLane,
      }),
      resolveRfc64CatalogReceiverAuthorityV1: (contextGraphId: string) => ({
        contextGraphId,
        legacySyncAllowed: node.legacySyncAllowed,
      }),
      isRfc64CatalogTransportAuthorityActiveV1: () => node.catalogTransportActive === true,
      ensurePeerConnected: async () => {},
      primeCatchupConnections: async () => {},
      listAdmittedConnectedPeers: async () => (node.peers ?? PEERS)
        .map((peerId) => ({ toString: () => peerId })),
      selectCatchupPeers: (peers: Array<{ toString(): string }>) => peers,
      waitForSyncProtocol: async () => {
        node.onProbe?.();
        return true;
      },
      syncDurableRecoveryContextGraph: async () => {
        if (!node.legacySyncAllowed && !node.dispatchReply) return { result: skippedDurableSync('catalog-authoritative') };
        calls.durable += 1;
        return { result: await node.durable() };
      },
      syncSelectedSharedMemoryFromPeerDetailed: async (peerId: string) => {
        calls.selectedSharedMemory += 1;
        return node.selectedSharedMemory!(peerId);
      },
      syncSharedMemoryFromPeerDetailed: async () => {
        calls.ordinarySharedMemory += 1;
        return node.ordinarySharedMemory!();
      },
      refreshMetaSyncedFlags: async () => {},
      log: { info: () => {}, debug: () => {}, warn: () => {} },
    };
    return { agent: agent as unknown as DKGAgent, calls };
  }

  /**
   * As the subscribe route does it: metadata is confirmed with the agent only
   * once some peer answered.
   */
  const classify = (result: CatchupJobResult, agentConfirmsMeta = false) => (
    classifyContextGraphCatchupReadiness({
      inspection: {
        kind: 'current',
        metadata: catchupResultHasCleanResponse(result) && agentConfirmsMeta
          ? { kind: 'confirmed', accessPolicy: 'public' } : { kind: 'absent' },
        authority: { outcome: 'allowed' },
      },
      result,
      includeSharedMemory: true,
      readinessBeforeCatchup: before,
    })
  );

  it.each(['graph', 'peer'])('keeps a current %s refusal even when the compatibility check disagrees', async owner => {
    const durable = vi.fn(async () => skippedDurableSync('durable-disabled'));
    const { agent } = nodeAgent({
      dispatchReply: true, isPrivate: false, peers: ['peer'], legacySyncAllowed: false,
      selectedLane: { lane: null, active: false }, durable,
    });
    if (owner === 'peer') Object.assign(agent, { syncDurableRecoveryContextGraph: undefined, syncFromPeerDetailed: durable });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: false });
    expect(durable).toHaveBeenCalledTimes(1);
    expect(result.planesNotAttempted).toEqual({ durable: 'disabled' });
    expect(result.peersResponded).toBe(0);
  });

  it('fails with the configuration hint when only shared memory is disabled', async () => {
    const { agent } = nodeAgent({
      isPrivate: false, peers: ['peer'], legacySyncAllowed: false, catalogTransportActive: true,
      selectedLane: { lane: 'selected-public', active: true },
      durable: async () => skippedDurableSync('catalog-authoritative'),
      selectedSharedMemory: async () => ({ kind: 'selected-shared-memory', scopeComplete: false,
        shared: { ...emptySharedMemorySyncResult(), notAttempted: 'durable-disabled' } }),
    });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });
    expect(result).toMatchObject({ planesNotAttempted: { durable: 'catalog-owned', sharedMemory: 'disabled' },
      peersResponded: 0, peersSucceeded: 0, deferredBackpressure: 0 });
    expect(classify(result, true)).toMatchObject({ jobStatus: 'failed', error: expect.stringContaining('DKG_DURABLE_SYNC_ENABLED') });
  });

  it('diagnoses the disabled switch for a default two-plane request without blaming peers', async () => {
    const { agent } = nodeAgent({
      isPrivate: false, dispatchReply: true, peers: ['peer'], legacySyncAllowed: true,
      selectedLane: { lane: 'selected-public', active: true },
      durable: async () => skippedDurableSync('durable-disabled'),
      selectedSharedMemory: async () => ({ kind: 'selected-shared-memory', scopeComplete: false,
        shared: { ...emptySharedMemorySyncResult(), notAttempted: 'durable-disabled' } }),
    });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });
    expect(result).toMatchObject({ planesNotAttempted: { durable: 'disabled', sharedMemory: 'disabled' },
      peersResponded: 0, peersSucceeded: 0, deferredBackpressure: 0 });
    expect(classify(result).error).toContain('DKG_DURABLE_SYNC_ENABLED');
    expect(result.cleanPlaneCompletions?.sharedMemory.verifiedDataPeers).toBe(0);
  });

  it.each([
    ['ordinary reply for a private graph', true], ['fallback reply for a public graph', false],
  ])('credits no peer when both lanes are disabled: %s', async (_label, isPrivate) => {
    const { agent, calls } = nodeAgent({
      isPrivate, dispatchReply: true, peers: ['peer'], legacySyncAllowed: true,
      selectedLane: { lane: null, active: false },
      durable: async () => skippedDurableSync('durable-disabled'),
      ordinarySharedMemory: async () => ({ ...emptySharedMemorySyncResult(), notAttempted: 'durable-disabled' }),
    });
    Object.assign(agent, { canUseLegacySharedMemorySyncForContextGraphV1: async () => true });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });
    expect(calls).toMatchObject({ selectedSharedMemory: 0, ordinarySharedMemory: 1 });
    expect(result).toMatchObject({ planesNotAttempted: { durable: 'disabled', sharedMemory: 'disabled' },
      peersResponded: 0, peersSucceeded: 0, deferredBackpressure: 0 });
    expect(classify(result)).toMatchObject({ jobStatus: 'failed', error: expect.stringContaining('DKG_DURABLE_SYNC_ENABLED') });
  });

  it('keeps counters but no success or penalty after a local eligibility interruption', async () => {
    const { agent } = nodeAgent({
      isPrivate: false, peers: ['peer'], legacySyncAllowed: true, selectedLane: { lane: null, active: false },
      durable: async () => ({ ...createIncompleteDurableSyncResult(), eligibilityFailed: true,
        bytesReceived: 80, checkpointAdvances: 1, insertedDataTriples: 7 }),
    });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: false });
    expect(result).toMatchObject({ dataSynced: 7, peersResponded: 1, peersSucceeded: 0,
      diagnostics: { durable: { failedPeers: 0, checkpointAdvances: 1 } } });
    expect(result.cleanPlaneCompletions?.durable.verifiedDataPeers).toBe(0);
  });

  it('goes straight to SWM when a queued graph now belongs to the catalog', async () => {
    const { agent, calls } = nodeAgent({
      dispatchReply: true, isPrivate: false, peers: ['peer'], legacySyncAllowed: false, catalogTransportActive: true,
      selectedLane: { lane: 'selected-public', active: true },
      durable: async () => skippedDurableSync('catalog-authoritative'),
      selectedSharedMemory: async () => ({ kind: 'selected-shared-memory', scopeComplete: true,
        shared: { ...emptySharedMemorySyncResult(), insertedTriples: 4, fetchedDataTriples: 4,
          insertedDataTriples: 4, bytesReceived: 400, completedPhases: 2 } }),
    });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });
    expect(calls).toMatchObject({ durable: 1, selectedSharedMemory: 1 });
    expect(result).toMatchObject({ sharedMemorySynced: 4, deferredBackpressure: 0, planesNotAttempted: { durable: 'catalog-owned' } });
  });

  it.each(['graph', 'peer'])('keeps committed %s counters but stops deferring the job after a refusal', async owner => {
    const durable = vi.fn()
      .mockResolvedValueOnce({ ...createIncompleteDurableSyncResult(), deferredBackpressure: 1,
        bytesReceived: 80, checkpointAdvances: 1, insertedDataTriples: 3 })
      .mockResolvedValue(skippedDurableSync('catalog-authoritative'));
    const { agent } = nodeAgent({
      dispatchReply: true, isPrivate: false, peers: ['peer'], legacySyncAllowed: true,
      selectedLane: { lane: 'selected-public', active: true }, durable,
      selectedSharedMemory: async () => ({
        kind: 'selected-shared-memory', scopeComplete: true,
        shared: { ...emptySharedMemorySyncResult(), insertedTriples: 4, fetchedDataTriples: 4,
          insertedDataTriples: 4, bytesReceived: 400, completedPhases: 2 },
      }),
    });
    if (owner === 'peer') Object.assign(agent, { syncDurableRecoveryContextGraph: undefined, syncFromPeerDetailed: durable });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });
    expect(durable).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ dataSynced: 3, deferredBackpressure: 0, sharedMemorySynced: 4,
      diagnostics: { durable: { bytesReceived: 80, checkpointAdvances: 1, deferredBackpressure: 1 } } });
    expect(result.cleanPlaneCompletions?.durable.verifiedDataPeers).toBe(0);
    expect(classify(result, true).readinessPatch).toMatchObject({ durableVerified: false, sharedMemoryVerified: true });
  });

  it('reports catalog ownership after a zero-work admission deferral followed by a refusal', async () => {
    const durable = vi.fn().mockResolvedValueOnce({ ...createIncompleteDurableSyncResult(), deferredBackpressure: 1 })
      .mockResolvedValue(skippedDurableSync('catalog-authoritative'));
    const { agent } = nodeAgent({
      isPrivate: false, peers: ['peer'], legacySyncAllowed: false, catalogTransportActive: true, dispatchReply: true,
      selectedLane: { lane: 'selected-public', active: true }, durable,
      selectedSharedMemory: async () => ({ kind: 'selected-shared-memory', scopeComplete: true,
        shared: { ...emptySharedMemorySyncResult(), insertedTriples: 4, fetchedDataTriples: 4,
          insertedDataTriples: 4, bytesReceived: 400, completedPhases: 2 } }),
    });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });
    expect(durable).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ planesNotAttempted: { durable: 'catalog-owned' }, sharedMemorySynced: 4, deferredBackpressure: 0 });
  });

  it('keeps a denial that came before a deferral when the catalog refuses the retry', async () => {
    const durable = vi.fn()
      .mockResolvedValueOnce({ ...createIncompleteDurableSyncResult(), deferredBackpressure: 1, deniedPhases: 1 })
      .mockResolvedValue(skippedDurableSync('catalog-authoritative'));
    const { agent } = nodeAgent({
      isPrivate: false, peers: ['peer'], legacySyncAllowed: false, catalogTransportActive: true, dispatchReply: true,
      selectedLane: { lane: null, active: false }, durable,
    });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: false });
    expect(durable).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ denied: true, deniedPeers: 1, peersSucceeded: 0, deferredBackpressure: 0,
      diagnostics: { durable: { deniedPhases: 1 } } });
    expect(result.planesNotAttempted).toBeUndefined();
  });

  it.each(['graph', 'peer'])('adds committed %s counters across two deferred retries without granting proof', async owner => {
    const durable = vi.fn()
      .mockResolvedValueOnce({ ...createIncompleteDurableSyncResult(), deferredBackpressure: 1, insertedDataTriples: 3, bytesReceived: 80 })
      .mockResolvedValueOnce({ ...createIncompleteDurableSyncResult(), deferredBackpressure: 1, insertedDataTriples: 2, bytesReceived: 40 })
      .mockResolvedValue(skippedDurableSync('catalog-authoritative'));
    const { agent } = nodeAgent({
      isPrivate: false, peers: ['peer'], legacySyncAllowed: false, dispatchReply: true, catalogTransportActive: true,
      selectedLane: { lane: null, active: false }, durable,
    });
    if (owner === 'peer') Object.assign(agent, { syncDurableRecoveryContextGraph: undefined, syncFromPeerDetailed: durable });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: false });
    expect(durable).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ peersSucceeded: 0, dataSynced: 5, deferredBackpressure: 0,
      diagnostics: { durable: { bytesReceived: 120, insertedDataTriples: 5 } } });
    expect(result.planesNotAttempted).toBeUndefined();
    expect(result.cleanPlaneCompletions?.durable.verifiedDataPeers).toBe(0);
  });

  it.each(['graph', 'peer'])('preserves earlier %s progress when catalog authority refuses a retry', async owner => {
    const durable = vi.fn()
      .mockResolvedValueOnce({ ...createIncompleteDurableSyncResult(), deferredBackpressure: 1,
        bytesReceived: 80, checkpointAdvances: 1, insertedDataTriples: 3 })
      .mockResolvedValueOnce({ ...createIncompleteDurableSyncResult(), deferredBackpressure: 1 })
      .mockResolvedValue(skippedDurableSync('catalog-authoritative'));
    const { agent } = nodeAgent({
      isPrivate: false, peers: ['peer'], legacySyncAllowed: true, selectedLane: { lane: null, active: false }, durable,
    });
    if (owner === 'peer') Object.assign(agent, { syncDurableRecoveryContextGraph: undefined, syncFromPeerDetailed: durable });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: false });
    expect(durable).toHaveBeenCalledTimes(3);
    expect(result).toMatchObject({ peersResponded: 1, peersSucceeded: 0, dataSynced: 3,
      diagnostics: { durable: { bytesReceived: 80, checkpointAdvances: 1, insertedDataTriples: 3 } } });
    expect(result.planesNotAttempted).toBeUndefined();
    expect(result.cleanPlaneCompletions?.durable.verifiedDataPeers).toBe(0);
  });

  it.each(['graph', 'peer'])('keeps a generic %s lane refusal distinct from disabled and incomplete work', async owner => {
    for (const skipped of [true, false]) {
      const durable = vi.fn(async () => skipped ? skippedDurableSync(true)
        : { ...createIncompleteDurableSyncResult(), bytesReceived: 80, failedPhases: 1 });
      const { agent } = nodeAgent({
        isPrivate: false, legacySyncAllowed: true, selectedLane: { lane: null, active: false }, durable,
      });
      if (owner === 'peer') Object.assign(agent, { syncDurableRecoveryContextGraph: undefined, syncFromPeerDetailed: durable });
      const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: false });
      expect(durable).toHaveBeenCalled();
      expect(result.peersResponded).toBe(skipped ? 0 : owner === 'peer' ? PEERS.length : 1);
      expect(result.peersSucceeded).toBe(0);
      expect(result.planesNotAttempted).toBeUndefined();
    }
  });

  it('requires a pinned private provider to finish its ordinary shared-memory round', async () => {
    const { agent, calls } = nodeAgent({
      isPrivate: true, pinnedCurator: 'curator', peers: ['curator'],
      legacySyncAllowed: true, selectedLane: { lane: 'ordinary-private', active: true },
      durable: async () => skippedDurableSync('durable-disabled'),
      ordinarySharedMemory: async () => emptySharedMemorySyncResult(),
    });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });
    expect(calls.ordinarySharedMemory).toBe(1);
    expect(result).toMatchObject({ planesNotAttempted: { durable: 'disabled' }, peersResponded: 1, peersSucceeded: 0 });
  });

  it('credits verified shared memory independently while durable recovery is disabled', async () => {
    const { agent } = nodeAgent({
      isPrivate: false, peers: ['provider'], legacySyncAllowed: true,
      selectedLane: { lane: 'selected-public', active: true },
      durable: async () => skippedDurableSync('durable-disabled'),
      selectedSharedMemory: async () => ({
        kind: 'selected-shared-memory', scopeComplete: true,
        shared: {
          ...emptySharedMemorySyncResult(), insertedTriples: 4, fetchedDataTriples: 4, insertedDataTriples: 4,
          bytesReceived: 400, completedPhases: 2,
        },
      }),
    });
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });
    expect(result).toMatchObject({ planesNotAttempted: { durable: 'disabled' }, peersResponded: 1, peersSucceeded: 1, sharedMemorySynced: 4 });
    expect(classify(result, true).readinessPatch).toMatchObject({ durableVerified: false, sharedMemoryVerified: true });
  });

  it.each(['graph', 'peer'])('counts no answer or completion with disabled %s recovery', async owner => {
    const disabled = vi.fn(async () => skippedDurableSync('durable-disabled'));
    const { agent } = nodeAgent({
      isPrivate: false, legacySyncAllowed: true, selectedLane: { lane: null, active: false },
      durable: disabled,
    });
    if (owner === 'peer') {
      Object.assign(agent, { syncDurableRecoveryContextGraph: undefined, syncFromPeerDetailed: disabled });
    }
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: false });
    const attempts = owner === 'graph' ? 1 : PEERS.length;
    expect(disabled).toHaveBeenCalledTimes(attempts);
    expect(result).toMatchObject({ peersTried: attempts, peersResponded: 0, peersSucceeded: 0 });
    expect(result.planesNotAttempted).toEqual({ durable: 'disabled' });
    expect(result.cleanPlaneCompletions?.durable).toEqual({
      verifiedDataPeers: 0, verifiedPrivateOnlyPeers: 0, emptyPeers: 0, authorityEmptyPeers: 0,
    });
    expect(result.diagnostics?.durable.completedPhases).toBe(0);
    expect(classifyContextGraphCatchupReadiness({
      inspection: { kind: 'current', metadata: { kind: 'absent' }, authority: { outcome: 'allowed' } },
      result, includeSharedMemory: false, readinessBeforeCatchup: before,
    })).toMatchObject({ jobStatus: 'failed', error: expect.stringContaining('DKG_DURABLE_SYNC_ENABLED') });
  });

  it('ends an outsider unreachable with the join-request hint, not failed', async () => {
    const { agent, calls } = nodeAgent({
      isPrivate: false,
      legacySyncAllowed: false,
      selectedLane: { lane: null, active: false },
      // What the agent returns once it has dropped the graph from legacy sync.
      durable: async () => createIncompleteDurableSyncResult(),
      selectedSharedMemory: async () => {
        throw new Rfc64SwmRecoveryTargetRevokedErrorV1(CG);
      },
    });

    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

    const classification = classify(result);
    expect(classification.jobStatus).toBe('unreachable');
    expect(classification.error).toBe('No peer delivered this context graph’s data. Retry when a peer that hosts the graph is online.');
    expect(result).toMatchObject({
      peersResponded: 0,
      peersSucceeded: 0,
      dataSynced: 0,
      sharedMemorySynced: 0,
      denied: false,
      deferredBackpressure: 0,
    });
    expect(result.peersTried).toBeGreaterThan(0);
    expect(result.diagnostics?.durable.failedPeers).toBe(0);
    expect(result.diagnostics?.sharedMemory.failedPeers).toBe(0);
    // Neither plane reached the agent's sync lanes.
    expect(calls).toEqual({ durable: 0, selectedSharedMemory: 0, ordinarySharedMemory: 0 });
  });

  it('asks every peer when the selection that activates the lane commits a moment after the walk starts', async () => {
    // An Edge's first subscribe to a public graph whose definition arrived
    // quickly. The graph's policy is accepted, so the selected lane is the
    // graph's lane, but the selection that activates it is committed in the
    // background a moment after the job has asked all its peers. Each call
    // used to answer "not attempted": the job ended on a walk that had asked
    // nobody, and nothing ran it again, so the graph never became synced.
    const selectedLane: { lane: 'selected-public' | null; active: boolean } = {
      lane: 'selected-public',
      active: false,
    };
    let commit: ReturnType<typeof setTimeout> | undefined;
    const { agent, calls } = nodeAgent({
      isPrivate: false,
      legacySyncAllowed: false,
      selectedLane,
      // The first probe is where the walk starts; the commit follows it.
      onProbe: () => {
        commit ??= setTimeout(() => { selectedLane.active = true; }, 80);
      },
      durable: async () => createIncompleteDurableSyncResult(),
      // The graph holds nothing yet: every peer answers both phases empty.
      selectedSharedMemory: async () => ({
        kind: 'selected-shared-memory',
        shared: {
          ...emptySharedMemorySyncResult(),
          emptyResponses: 1,
          completedPhases: 2,
          swmCoverage: {
            contextGraphId: CG,
            peerIdSuffix: 'peer',
            snapshotsResolved: 0,
            snapshotsTotal: 0,
            manifestComplete: true,
            descriptorsAuthoritative: true,
            missingCount: 0,
            missingSample: [],
            materializationFailures: 0,
          },
        },
        scopeComplete: false,
      }),
    });

    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

    expect(calls).toEqual({ durable: 0, selectedSharedMemory: PEERS.length, ordinarySharedMemory: 0 });
    expect(result.peersResponded).toBe(PEERS.length);
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({ emptyPeers: PEERS.length });
    expect(classifyContextGraphCatchupReadiness({
      inspection: {
        kind: 'current',
        metadata: { kind: 'confirmed', accessPolicy: 'public' },
        authority: { outcome: 'allowed', registration: 'unregistered' },
      },
      result,
      includeSharedMemory: true,
      readinessBeforeCatchup: before,
    })).toMatchObject({
      jobStatus: 'done',
      statePatch: { synced: true, sharedMemorySynced: true },
      readinessPatch: { sharedMemoryVerified: true },
    });
  });

  it('runs selected SWM when the public policy commits after the job prepared', async () => {
    const selectedLane: { lane: 'selected-public' | null; active: boolean } = {
      lane: null,
      active: false,
    };
    const { agent, calls } = nodeAgent({
      isPrivate: false,
      // A catalog graph's VM plane is not served by legacy durable sync.
      legacySyncAllowed: false,
      selectedLane,
      // The background responsibility pass commits the policy during the probes.
      onProbe: () => {
        selectedLane.lane = 'selected-public';
        selectedLane.active = true;
      },
      durable: async () => createIncompleteDurableSyncResult(),
      // Verified data inserted; the bounded job ended before the scope did.
      selectedSharedMemory: async () => ({
        kind: 'selected-shared-memory',
        shared: {
          ...emptySharedMemorySyncResult(),
          insertedTriples: 4,
          fetchedDataTriples: 4,
          insertedDataTriples: 4,
          bytesReceived: 400,
          completedPhases: 1,
          timedOutPhases: 1,
        },
        scopeComplete: false,
      }),
    });

    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

    expect(calls.selectedSharedMemory).toBe(PEERS.length);
    expect(result.sharedMemorySynced).toBe(4 * PEERS.length);
    expect(result.peersResponded).toBe(PEERS.length);
    expect(result.diagnostics?.sharedMemory.failedPeers).toBe(0);

    // A peer answered, so the route asks the agent; the public graph is registered.
    const classification = classify(result, true);
    expect(classification.jobStatus).not.toBe('unreachable');
    expect(classification.jobStatus).toBe('partial');
    expect(classification.error).toMatch(/^Verified data was inserted, but this bounded catch-up job ended/);
  });

  it('still ends failed when a reachable peer times out and the rest fail in transport', async () => {
    const { agent, calls } = nodeAgent({
      isPrivate: false,
      legacySyncAllowed: true,
      selectedLane: { lane: 'selected-public', active: true },
      durable: async () => ({ ...createIncompleteDurableSyncResult(), timedOutPhases: 1 }),
      selectedSharedMemory: async () => {
        throw new Error('stream reset by peer');
      },
    });

    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

    expect(calls.durable).toBe(1);
    expect(calls.selectedSharedMemory).toBe(PEERS.length);
    expect(result.peersTried).toBe(PEERS.length);
    expect(result.peersResponded).toBe(1);
    expect(result.diagnostics?.sharedMemory.failedPeers).toBe(PEERS.length);

    const classification = classify(result);
    expect(classification.jobStatus).toBe('failed');
    expect(classification.error).toBe('Sync did not complete — all reachable peers failed (timeouts or transport errors). Retry once the network is healthier.');
  });

  // A public graph that is not registered on chain and holds nothing yet,
  // followed from a node with eight sync-capable peers. It has no finalized
  // plane, so its shared memory is the only plane the job can prove, and with
  // no content the only proof is a round in which every peer answered empty.
  describe('an unregistered public graph that holds nothing', () => {
    const WALK = Array.from({ length: 8 }, (_, index) => `peer-${index}`);
    /** What the agent returns for a peer that cleanly answered both phases empty. */
    const answeredEmpty = (peerId: string) => ({
      kind: 'selected-shared-memory',
      shared: {
        ...emptySharedMemorySyncResult(),
        emptyResponses: 1,
        completedPhases: 2,
        swmCoverage: {
          contextGraphId: CG,
          peerIdSuffix: peerId.slice(-8),
          snapshotsResolved: 0,
          snapshotsTotal: 0,
          manifestComplete: true,
          descriptorsAuthoritative: true,
          missingCount: 0,
          missingSample: [],
          materializationFailures: 0,
        },
      },
      scopeComplete: false,
    });
    /** A round that ended without the peer having been asked for its metadata. */
    const neverAsked = () => ({
      kind: 'selected-shared-memory',
      shared: {
        ...emptySharedMemorySyncResult(),
        timedOutPhases: 1,
        metadataContinuationYields: 1,
      },
      scopeComplete: false,
    });
    const emptyGraphNode = (selectedSharedMemory: (peerId: string) => Promise<unknown>) => nodeAgent({
      isPrivate: false,
      legacySyncAllowed: false,
      selectedLane: { lane: 'selected-public', active: true },
      durable: async () => createIncompleteDurableSyncResult(),
      selectedSharedMemory,
      peers: WALK,
    });
    const classifyUnregistered = (result: CatchupJobResult) => classifyContextGraphCatchupReadiness({
      inspection: {
        kind: 'current',
        metadata: { kind: 'confirmed', accessPolicy: 'public' },
        authority: { outcome: 'allowed', registration: 'unregistered' },
      },
      result,
      includeSharedMemory: true,
      readinessBeforeCatchup: before,
    });

    it('becomes synced, and so writable, when every peer of the walk answered empty', async () => {
      const { agent, calls } = emptyGraphNode(async (peerId) => answeredEmpty(peerId));

      const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

      expect(calls).toEqual({ durable: 0, selectedSharedMemory: WALK.length, ordinarySharedMemory: 0 });
      expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({ emptyPeers: WALK.length });
      expect(result.diagnostics?.sharedMemory).toMatchObject({ timedOutPhases: 0, failedPeers: 0 });
      expect(classifyUnregistered(result)).toMatchObject({
        jobStatus: 'done',
        durablePlane: 'not-applicable',
        statePatch: { synced: true, sharedMemorySynced: true, metaSynced: true, pendingMeta: false },
        readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
      });
    });

    it('stays unsynced when part of the walk ended without its peer having been asked', async () => {
      // Three peers answered empty. For the other five the round ended on a
      // timed-out metadata phase with nothing fetched, so what they hold is
      // unknown and the graph cannot be called empty.
      const { agent } = emptyGraphNode(async (peerId) => (
        WALK.indexOf(peerId) < 3 ? answeredEmpty(peerId) : neverAsked()
      ));

      const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

      expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
        emptyPeers: 3,
        incompleteResponders: 5,
      });
      expect(result.diagnostics?.sharedMemory.timedOutPhases).toBe(5);
      expect(classifyUnregistered(result)).toMatchObject({
        jobStatus: 'unreachable',
        statePatch: { synced: false, sharedMemorySynced: false },
        readinessPatch: { durableVerified: false, sharedMemoryVerified: false },
      });
    });

    /**
     * What the agent returns for a peer whose stream reset before it delivered
     * its first page: a transport failure of a peer that never answered.
     */
    const resetBeforeFirstPage = () => ({
      kind: 'selected-shared-memory',
      shared: { ...emptySharedMemorySyncResult(1), backoffWorthyFailures: 1 },
      scopeComplete: false,
    });

    it('becomes synced when one peer reset its stream before its first page', async () => {
      const { agent } = emptyGraphNode(async (peerId) => (
        peerId === WALK[5] ? resetBeforeFirstPage() : answeredEmpty(peerId)
      ));

      const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

      expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({ emptyPeers: WALK.length - 1 });
      expect(result.cleanPlaneCompletions?.sharedMemory.incompleteResponders).toBeUndefined();
      expect(result.diagnostics?.sharedMemory).toMatchObject({ failedPeers: 1, failedPhases: 0, timedOutPhases: 0 });
      expect(classifyUnregistered(result)).toMatchObject({
        jobStatus: 'done',
        statePatch: { synced: true, sharedMemorySynced: true },
        readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
      });
    });

    /** Ways a peer that began to answer broke off, as the agent reports each. */
    const BROKE_OFF = [
      ['its transport failed after a delivered page', () => {
        const shared = emptySharedMemorySyncResult();
        recordSharedMemoryPhaseFailure(shared, 'transport');
        shared.backoffWorthyFailures = 1;
        return { kind: 'selected-shared-memory', shared, scopeComplete: false };
      }],
      ['its metadata ran out of time after a delivered page', () => ({
        kind: 'selected-shared-memory',
        shared: {
          ...emptySharedMemorySyncResult(),
          bytesReceived: 2_048,
          replayPhaseBytesReceived: 2_048,
          timedOutPhases: 1,
          metadataContinuationYields: 1,
          interruptedAnswerPhases: 1,
        },
        scopeComplete: false,
      })],
    ] as const;

    it.each(BROKE_OFF)('stays unsynced when that peer instead began to answer, delivered rows of the graph, and %s', async (_label, brokeOff) => {
      // The agent notes the rows it accepted from the peer: data this node may lack.
      const { agent } = emptyGraphNode(async (peerId) => {
        if (peerId !== WALK[5]) return answeredEmpty(peerId);
        sharedMemoryPeerDeliveriesFor(agent).record(peerId, CG, 12);
        return brokeOff();
      });

      const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

      expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
        emptyPeers: WALK.length - 1,
        incompleteResponders: 1,
      });
      expect(result.diagnostics?.sharedMemory.failedPeers).toBe(0);
      expect(classifyUnregistered(result)).toMatchObject({
        jobStatus: 'unreachable',
        statePatch: { synced: false, sharedMemorySynced: false },
        readinessPatch: { durableVerified: false, sharedMemoryVerified: false },
      });
    });

    it.each(BROKE_OFF)('becomes synced after one short retry when that peer delivered no row of the graph and %s', async (_label, brokeOff) => {
      let attempts = 0;
      const { agent } = emptyGraphNode(async (peerId) => {
        if (peerId !== WALK[5]) return answeredEmpty(peerId);
        attempts += 1;
        return brokeOff();
      });

      const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

      // It broke off the same way when asked again: it stands aside from the
      // round, and what it began to answer no longer counts against the others.
      expect(attempts).toBe(2);
      expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({
        emptyPeers: WALK.length - 1,
        brokeOffWithoutRowsPeers: 2,
      });
      expect(result.cleanPlaneCompletions?.sharedMemory.incompleteResponders).toBeUndefined();
      expect(result.diagnostics?.sharedMemory).toMatchObject({ failedPeers: 0, interruptedAnswerPhases: 2 });
      expect(classifyUnregistered(result)).toMatchObject({
        jobStatus: 'done',
        statePatch: { synced: true, sharedMemorySynced: true },
        readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
      });
    });
  });

  // The testnet job of 10.1.3, on a graph registered on chain: 16 sync-capable
  // peers, 15 answered empty, and a relay-only peer on an older build reset its
  // stream before its first page on every round. What the node's writes wait
  // for is the subscription's `synced`, which no round of that graph could set.
  // The graph's VM is its RFC-64 catalog's, so the job asks no peer for it, and
  // with its shared memory proven the job is done; the VM earns no readiness.
  const registeredEmptyGraphNode = (catalogTransportActive: boolean, legacySyncAllowed = false, disabled = false) => {
    const walk = Array.from({ length: 16 }, (_, index) => `peer-${index}`);
    return nodeAgent({
      isPrivate: false,
      legacySyncAllowed,
      catalogTransportActive, dispatchReply: disabled,
      selectedLane: { lane: 'selected-public', active: true },
      durable: async () => disabled ? skippedDurableSync('durable-disabled') : createIncompleteDurableSyncResult(),
      selectedSharedMemory: async (peerId) => (peerId === walk[11]
        ? {
          kind: 'selected-shared-memory',
          shared: { ...emptySharedMemorySyncResult(1), backoffWorthyFailures: 1 },
          scopeComplete: false,
        }
        : {
          kind: 'selected-shared-memory',
          shared: { ...emptySharedMemorySyncResult(), emptyResponses: 1, completedPhases: 2 },
          scopeComplete: false,
        }),
      peers: walk,
    });
  };

  it('retains catalog ownership when legacy sync is disabled at the current agent', async () => {
    const { agent, calls } = registeredEmptyGraphNode(true, false, true);
    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });
    expect(calls.durable).toBeGreaterThan(0);
    expect(result.planesNotAttempted).toEqual({ durable: 'catalog-owned' });
    expect(classify(result, true)).toMatchObject({
      jobStatus: 'done', readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
    });
  });

  it('makes a registered empty graph writable past a peer that resets before its first page', async () => {
    const { agent, calls } = registeredEmptyGraphNode(true);

    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

    expect(calls.durable).toBe(0);
    expect(result).toMatchObject({ peersTried: 16, peersResponded: 15, peersSucceeded: 15 });
    expect(result.planesNotAttempted).toEqual({ durable: 'catalog-owned' });
    expect(result.cleanPlaneCompletions?.sharedMemory).toMatchObject({ verifiedDataPeers: 0, emptyPeers: 15 });
    expect(result.diagnostics?.sharedMemory).toMatchObject({
      emptyResponses: 15, completedPhases: 30, failedPeers: 1, failedPhases: 0, timedOutPhases: 0,
    });
    const classification = classify(result, true);
    expect(classification).toMatchObject({
      jobStatus: 'done',
      durablePlane: 'required',
      statePatch: { synced: true, sharedMemorySynced: true },
      readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
    });
    expect(classification.error).toBeUndefined();
  });

  it.each([
    // A first subscribe: the graph's RFC-64 authority is not in place by the
    // end of the walk, so nothing delivers its VM yet.
    ['its catalog authority is not in place yet', false, false],
    // A catalog graph that still allows the legacy lane: the lane ran the VM
    // plane, which did not complete.
    ['the legacy lane ran the VM plane', true, true],
  ])('keeps that job unreachable when %s', async (_label, catalogTransportActive, legacySyncAllowed) => {
    const { agent, calls } = registeredEmptyGraphNode(catalogTransportActive, legacySyncAllowed);

    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

    expect(calls.durable).toBe(legacySyncAllowed ? 1 : 0);
    expect(result.planesNotAttempted).toBeUndefined();
    expect(classify(result, true)).toMatchObject({
      jobStatus: 'unreachable',
      error: 'Context-graph catch-up did not complete cleanly for every requested data plane. Retry once the network is healthier.',
      statePatch: { synced: true, sharedMemorySynced: true },
      readinessPatch: { durableVerified: false, sharedMemoryVerified: true },
    });
  });

  it('still ends denied when the peers deny the requester', async () => {
    const { agent } = nodeAgent({
      isPrivate: true,
      legacySyncAllowed: true,
      selectedLane: { lane: null, active: false },
      durable: async () => ({ ...createIncompleteDurableSyncResult(), deniedPhases: 1 }),
      ordinarySharedMemory: async () => ({ ...emptySharedMemorySyncResult(), deniedPhases: 1 }),
    });

    const result = await runCatchupThroughBridge(agent, { contextGraphId: CG, includeSharedMemory: true });

    expect(result).toMatchObject({ denied: true, deniedPeers: PEERS.length, dataSynced: 0 });

    const classification = classify(result);
    expect(classification.jobStatus).toBe('denied');
    expect(classification.error).toBe(`Sync denied by ${PEERS.length} remote peers`);
  });
});
