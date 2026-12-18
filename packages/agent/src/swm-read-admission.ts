import type { DKGAgent } from './dkg-agent.js';
import { admitContextGraphReadCaller, ContextGraphReadAuthorityUnavailableError, type ContextGraphReadAuthorityDecision } from './context-graph-read-authority.js';
import type { ContextGraphMetadataConfirmation } from './context-graph-meta-confirmation.js';
/** One RFC-64 decision, including delegation to the legacy authority lane. */
export type Rfc64SharedMemoryAuthority = 'allowed' | 'denied' | 'pending' | 'legacy';
type AdmissionDecision = { outcome: 'allowed' | 'denied' };
export type PrivateRootLegacyLaneAdmission = AdmissionDecision | {
  outcome: 'unavailable'; source: 'legacy-membership'; error: unknown;
};
/** Shared admission facts; each failure has one explicitly discriminated shape. */
export type SwmReadAdmission = PrivateRootLegacyLaneAdmission | {
  outcome: 'pending'; source: 'catalog-authority';
} | {
  outcome: 'unavailable'; source: 'confirmed-metadata';
  confirmation: Extract<ContextGraphMetadataConfirmation, { outcome: 'unavailable' }>;
} | { outcome: 'unavailable'; source: 'read-authority';
  decision: Extract<ContextGraphReadAuthorityDecision, { outcome: 'unavailable' }>;
};

async function captureLegacyAdmission(
  check: () => Promise<boolean>, signal?: AbortSignal): Promise<PrivateRootLegacyLaneAdmission> {
  signal?.throwIfAborted();
  try {
    const allowed = await check();
    signal?.throwIfAborted();
    return { outcome: allowed ? 'allowed' : 'denied' };
  } catch (error) {
    signal?.throwIfAborted();
    return { outcome: 'unavailable', source: 'legacy-membership', error };
  }
}

export function resolvePrivateRootLegacyLaneAdmission(reads: {
  authorityId(): string | null;
  mergedMembership(id: string): Promise<boolean>;
  ownMembership(id: string): Promise<boolean>;
  signal?: AbortSignal;
}): Promise<PrivateRootLegacyLaneAdmission> {
  return captureLegacyAdmission(async () => {
    const id = reads.authorityId();
    if (id === null || !await reads.mergedMembership(id) || !await reads.ownMembership(id)) return false;
    // Authority can change while metadata is read; fence against its fresh state.
    return reads.authorityId() === id;
  }, reads.signal);
}

/**
 * A legacy root-scope SWM write into a private graph (#2858): `true` applies it
 * on the member lane, `false` declines it for good, and `null` declines it for
 * now (the publisher's `LegacyApplyDecision`), so that its sender offers it again.
 *
 * On a node with private access-policy authority the member lane is closed
 * while the graph's catalog authority is active: the catalog carries the root
 * scope then. The node that created the graph keeps its accepted authority
 * active through a refresh that has not finished, for instance while its
 * member roster cannot be read from the chain. Until that refresh ends, its
 * catalog cannot take a write from a member that joined since, and the lane
 * must not take it either, as the node cannot confirm that member yet. Such a
 * write is declined for now: once the refresh has ended, the catalog owns it
 * (declined for good) or the lane is open (applied). A write whose membership
 * facts cannot be read is declined for now too. Every other decline is for good.
 *
 * `lane()` is the member lane, which also admits a member whose lane nothing
 * but such an unfinished refresh keeps closed; `laneOpen(orHeldByRefresh)` says
 * at once whether the lane is open (or closed only by such a refresh). An
 * admitted write is decided by the lane as it is after its membership reads:
 * a refresh may end while they run.
 */
export async function resolvePrivateRootLegacyApply(
  lane: () => Promise<PrivateRootLegacyLaneAdmission>,
  laneOpen: (orHeldByRefresh: boolean) => boolean,
): Promise<boolean | null> {
  const admission = await lane();
  if (admission.outcome !== 'allowed') return admission.outcome === 'denied' ? false : null;
  return laneOpen(false) ? true : laneOpen(true) ? null : false;
}

export async function resolveSharedMemoryAdmission(reads: {
  readonly authority: Rfc64SharedMemoryAuthority;
  legacyLane(): Promise<PrivateRootLegacyLaneAdmission>;
  confirmedMetadata(): Promise<ContextGraphMetadataConfirmation>;
  readAuthority(): Promise<ContextGraphReadAuthorityDecision>;
  signal?: AbortSignal;
}): Promise<SwmReadAdmission> {
  reads.signal?.throwIfAborted();
  try {
    const authority = reads.authority;
    if (authority === 'allowed') return { outcome: 'allowed' };
    if (authority === 'denied' || authority === 'pending') {
      const legacy = await reads.legacyLane();
      reads.signal?.throwIfAborted();
      if (legacy.outcome !== 'allowed') return legacy.outcome === 'denied' && authority === 'pending'
        ? { outcome: 'pending', source: 'catalog-authority' } : legacy;
    }
    const confirmation = await reads.confirmedMetadata();
    reads.signal?.throwIfAborted();
    if (confirmation.outcome === 'unavailable') return { outcome: 'unavailable', source: 'confirmed-metadata', confirmation };
    if (confirmation.outcome === 'unconfirmed') return { outcome: 'denied' };
    const decision = await reads.readAuthority();
    return decision.outcome === 'unavailable'
      ? { outcome: 'unavailable', source: 'read-authority', decision }
      : { outcome: decision.outcome };
  } finally { reads.signal?.throwIfAborted(); }
}

/** Legacy callers fail closed for these facts; strict reads still expose outages. */
export function sharedMemoryAdmissionFailsClosed(admission: SwmReadAdmission): boolean {
  return admission.outcome === 'unavailable' && (admission.source === 'legacy-membership'
    || (admission.source === 'confirmed-metadata' && admission.confirmation.source === 'chain-proof'));
}

/** Boolean/query adapters choose error presentation without discarding the evidence. */
export function sharedMemoryAdmissionError(contextGraphId: string,
  admission: Extract<SwmReadAdmission, { outcome: 'unavailable' }>,
): unknown {
  switch (admission.source) {
    case 'legacy-membership': return admission.error;
    case 'read-authority': return new ContextGraphReadAuthorityUnavailableError(contextGraphId, admission.decision);
    case 'confirmed-metadata': return new Error('Context Graph metadata chain proof unavailable', { cause: admission.confirmation.proof });
  }
}

/** A local creator can distinguish a pending catalog from an empty graph.
 * The fresh caller grant must already exist; this never admits a data read.
 * Other callers retain the existing denial to avoid exposing graph readiness.
 */
export function assertSharedMemoryQueryReadiness(
  contextGraphId: string,
  admission: SwmReadAdmission,
  readAuthority: ContextGraphReadAuthorityDecision | undefined,
  callerAgentAddress: string | undefined,
  node: { hasLocalCreate(): boolean; isLocalAgent(address: string): boolean },
): void {
  if (admission.outcome !== 'pending'
    || readAuthority?.outcome !== 'allowed'
    || admitContextGraphReadCaller(readAuthority, callerAgentAddress).outcome !== 'admitted'
    || !node.hasLocalCreate()
    || (callerAgentAddress !== undefined && !node.isLocalAgent(callerAgentAddress))) return;
  throw new ContextGraphReadAuthorityUnavailableError(contextGraphId, {
    source: readAuthority.source, reason: 'shared-memory-catalog-authority-pending', dependency: 'local-state',
  });
}

export interface ScopedSharedMemoryReader {
  resolveSharedMemoryReadAdmission: OmitThisParameter<DKGAgent['resolveSharedMemoryReadAdmission']>;
  assertSharedMemoryQueryReadinessV1: OmitThisParameter<DKGAgent['assertSharedMemoryQueryReadinessV1']>;
}

// Keep bounded queries on their existing QUERY_UNAVAILABLE contract.
// Composite feeds can separately report which authority was unavailable.
export class SharedMemoryAdmissionUnavailable extends Error {
  constructor(readonly authority: ContextGraphReadAuthorityUnavailableError, cause: unknown) {
    super('Shared memory admission unavailable', { cause });
  }
}

/** Apply the same caller, readiness and outage policy to every scoped SWM query. */
export async function admitScopedSharedMemoryRead(
  agent: ScopedSharedMemoryReader, contextGraphId: string,
  readAuthority: ContextGraphReadAuthorityDecision | undefined,
  callerAgentAddress?: string, signal?: AbortSignal, strict = false,
): Promise<boolean> {
  signal?.throwIfAborted();
  if (readAuthority?.outcome === 'unavailable') throw new ContextGraphReadAuthorityUnavailableError(contextGraphId, readAuthority);
  if (readAuthority && admitContextGraphReadCaller(readAuthority, callerAgentAddress).outcome !== 'admitted') return false;
  const shared = await agent.resolveSharedMemoryReadAdmission(contextGraphId, { callerAgentAddress, signal, readAuthority });
  signal?.throwIfAborted();
  agent.assertSharedMemoryQueryReadinessV1(contextGraphId, shared, readAuthority, callerAgentAddress);
  if (strict && shared.outcome === 'unavailable' && shared.source !== 'read-authority') {
    throw new SharedMemoryAdmissionUnavailable(new ContextGraphReadAuthorityUnavailableError(contextGraphId, {
      source: readAuthority?.source ?? 'legacy-local', reason: 'shared-memory-admission-unavailable',
      dependency: shared.source === 'confirmed-metadata' && shared.confirmation.source === 'chain-proof' ? 'chain' : 'local-state',
    }), sharedMemoryAdmissionError(contextGraphId, shared));
  }
  if (shared.outcome === 'unavailable' && (strict || !sharedMemoryAdmissionFailsClosed(shared))) {
    throw sharedMemoryAdmissionError(contextGraphId, shared);
  }
  return shared.outcome === 'allowed';
}
