import { isSavedContextGraphStillLoading } from '../context-graph-subscription-dormancy.js';
import { withScopedPublicSnapshotTrust } from '../public-snapshot-evidence.js';
import { assertSharedMemoryQueryReadiness, sharedMemoryAdmissionError, sharedMemoryAdmissionFailsClosed, type SwmReadAdmission } from '../swm-read-admission.js';
import { resolveCallerDraftAccess } from '../working-memory-identity.js';
// SPDX-License-Identifier: Apache-2.0

import type { DKGAgent } from '../dkg-agent.js';
import { DKGAgentBase } from '../dkg-agent-base.js';
import { admitContextGraphReadCaller, ContextGraphReadAuthorityUnavailableError, type ContextGraphReadAuthorityDecision } from '../context-graph-read-authority.js';
import {
  ReadGraphWorkloadOwnerV1,
  readGraphWorkloadOf,
  type ReadGraphCheckReportV1,
  type ReadGraphStatusV1,
} from '../read-graph-runtime.js';

export interface ContextGraphPartitionInventoryOptions {
  callerAgentAddress?: string;
  signal?: AbortSignal;
  priority?: import('@origintrail-official/dkg-storage').StoreWorkPriority;
  source?: string;
  chainEvidenceMode?: import('../public-snapshot-evidence.js').PublicSnapshotMode;
}
export class ContextGraphPartitionQueryMethods extends DKGAgentBase {
  /** One query-facing policy for readiness; registry/provenance reads stay lazy. */
  assertSharedMemoryQueryReadinessV1(this: DKGAgent, contextGraphId: string,
    admission: SwmReadAdmission, authority: ContextGraphReadAuthorityDecision | undefined,
    callerAgentAddress?: string): void {
    assertSharedMemoryQueryReadiness(contextGraphId, admission, authority, callerAgentAddress, {
      hasLocalCreate: () => this.localContextGraphProvenance.hasLocalCreate(contextGraphId),
      isLocalAgent: address => this.localAgents.has(this.resolveLocalAgentAddress(address)),
      isSavedGraphStillLoading: () => isSavedContextGraphStillLoading(
        this.contextGraphSubscriptionDormancyById.get(contextGraphId)),
    });
  }

  /**
   * The builder of the read-graph partitions that reads are served from, which the
   * catalog runtime starts and stops with the agent's other background workloads.
   */
  createReadGraphWorkloadV1(this: DKGAgent): ReadGraphWorkloadOwnerV1 {
    return new ReadGraphWorkloadOwnerV1(this, { dataDir: this.config.dataDir, logger: this.log });
  }

  /** Check the node's ready read graphs now, full unless asked otherwise: for `dkg store read-graphs check`. */
  async checkReadGraphsV1(this: DKGAgent, options: { mode?: 'sampled' | 'full'; signal?: AbortSignal } = {}): Promise<ReadGraphCheckReportV1> {
    const owner = readGraphWorkloadOf(this);
    return owner ? owner.checkNow(options) : { mode: options.mode ?? 'full', at: Date.now(), results: [] };
  }

  /** The node's read graphs and what the builder and the checks do: for `dkg store read-graphs status`. */
  readGraphStatusV1(this: DKGAgent): ReadGraphStatusV1 | undefined {
    return readGraphWorkloadOf(this)?.readGraphStatus();
  }

  /** Enumerate the authorized partitions with their required admission. */
  async listContextGraphQueryPartitionReads(this: DKGAgent, contextGraphId: string,
    options: ContextGraphPartitionInventoryOptions = {},
  ): Promise<import('@origintrail-official/dkg-query').ContextGraphPartitionRead[]> {
    // Inventory is part of a scoped read, so consume the same finalized
    // evidence as query execution. Cached subscription intent cannot admit it.
    const authority = await this.resolveContextGraphReadAuthority(contextGraphId, {
      ...options, authorityReadMode: 'finalized-index', allowSubscriptionFallback: false,
    });
    if (authority.outcome === 'unavailable') throw new ContextGraphReadAuthorityUnavailableError(contextGraphId, authority);
    if (admitContextGraphReadCaller(authority, options.callerAgentAddress).outcome !== 'admitted') return [];
    return this.queryEngine.listContextGraphQueryPartitionReads(contextGraphId, { ...options,
      draftAccess: resolveCallerDraftAccess({ defaultAgentAddress: this.defaultAgentAddress, peerId: this.peerId }, options.callerAgentAddress) });
  }

  /** Caller-authorized statistics; the query layer owns inventory and aggregates. */
  async readContextGraphNamedGraphStats(this: DKGAgent, contextGraphId: string,
    options: ContextGraphPartitionInventoryOptions = {},
  ): Promise<import('@origintrail-official/dkg-query').ContextGraphNamedGraphStats[]> {
    const authorityFor = () => this.resolveContextGraphReadAuthority(contextGraphId, {
      ...options, authorityReadMode: 'finalized-index', allowSubscriptionFallback: false,
    });
    const initial = await authorityFor();
    if (initial.outcome === 'unavailable') throw new ContextGraphReadAuthorityUnavailableError(contextGraphId, initial);
    if (admitContextGraphReadCaller(initial, options.callerAgentAddress).outcome !== 'admitted') return [];
    return this.queryEngine.readContextGraphNamedGraphStats(contextGraphId, { ...options,
      draftAccess: resolveCallerDraftAccess({ defaultAgentAddress: this.defaultAgentAddress, peerId: this.peerId }, options.callerAgentAddress) }, async (admission, read) => {
      options.signal?.throwIfAborted();
      const authority = await authorityFor();
      if (authority.outcome === 'unavailable') throw new ContextGraphReadAuthorityUnavailableError(contextGraphId, authority);
      if (admitContextGraphReadCaller(authority, options.callerAgentAddress).outcome !== 'admitted') return [];
      if (admission === 'shared-memory') {
        const shared = await this.resolveSharedMemoryReadAdmission(contextGraphId, {
          callerAgentAddress: options.callerAgentAddress, readAuthority: authority, signal: options.signal,
        });
        // Shared memory that is still loading is left out: an error would also take away the verified counts.
        if (shared.outcome === 'unavailable' && !sharedMemoryAdmissionFailsClosed(shared)) throw sharedMemoryAdmissionError(contextGraphId, shared);
        if (shared.outcome !== 'allowed') return [];
      }
      return withScopedPublicSnapshotTrust(this.store, contextGraphId, options.chainEvidenceMode, read, options);
    });
  }

}
