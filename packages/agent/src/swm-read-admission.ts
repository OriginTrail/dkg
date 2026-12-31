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

/** Legacy boolean policy, stricter when the caller supplied read authority. */
export function sharedMemoryAdmissionAllowed(contextGraphId: string, admission: SwmReadAdmission,
  options: { readonly callerSuppliedReadAuthority?: boolean } = {},
): boolean {
  if (admission.outcome === 'unavailable' && admission.source === 'read-authority'
    && !options.callerSuppliedReadAuthority) return false;
  if (admission.outcome === 'unavailable' && !sharedMemoryAdmissionFailsClosed(admission)) {
    throw sharedMemoryAdmissionError(contextGraphId, admission);
  }
  return admission.outcome === 'allowed';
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

/** Tell a pending catalog from an empty graph with a retryable error.
 * A graph the chain lists as public tells every caller: all of them may read it.
 * A missing chain proof for its metadata is reported the same way. Any other
 * graph tells only a local creator's own agents, so others cannot probe its
 * readiness. The fresh grant must already exist; this never admits a data read.
 */
export function assertSharedMemoryQueryReadiness(
  contextGraphId: string,
  admission: SwmReadAdmission,
  readAuthority: ContextGraphReadAuthorityDecision | undefined,
  callerAgentAddress: string | undefined,
  node: { hasLocalCreate(): boolean; isLocalAgent(address: string): boolean; isSavedGraphStillLoading(): boolean },
): void {
  if (readAuthority?.outcome !== 'allowed'
    || admitContextGraphReadCaller(readAuthority, callerAgentAddress).outcome !== 'admitted') return;
  const publicOnChain = readAuthority.source === 'registered-chain' && readAuthority.grantScope === 'public';
  const notReady = (reason: string, dependency: 'local-state' | 'chain') =>
    new ContextGraphReadAuthorityUnavailableError(contextGraphId, { source: readAuthority.source, reason, dependency });
  if (publicOnChain && admission.outcome === 'unavailable' && admission.source === 'confirmed-metadata') {
    throw notReady('shared-memory-metadata-unconfirmed', 'chain');
  }
  // A saved graph that is not picked up yet is not followed yet, so it is denied rather than pending.
  const waits = publicOnChain && admission.outcome === 'denied' && node.isSavedGraphStillLoading();
  if (admission.outcome !== 'pending' && !waits) return;
  if (!publicOnChain && (!node.hasLocalCreate()
    || (callerAgentAddress !== undefined && !node.isLocalAgent(callerAgentAddress)))) return;
  throw notReady('shared-memory-catalog-authority-pending', 'local-state');
}
