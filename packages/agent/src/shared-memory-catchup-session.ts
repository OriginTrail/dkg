import { FrozenSharedMemoryManifestRun } from './sync/requester/frozen-shared-memory-manifest.js';
import type { SharedMemorySyncExecution, SelectedSharedMemoryRequestedScope } from './sync/shared-memory-freshness.js';
import type { SyncAdmissionSource } from './sync/policy.js';
import { SelectedLaneActivationWait, legacySharedMemoryLaneAllowed, selectedSharedMemoryLaneActive,
  type SelectedLaneAuthorityPort } from './catchup-selected-lane.js';

type Admission = { readonly priority?: number; readonly source?: SyncAdmissionSource };
type ExecutionOptions = Admission & { readonly manifestRun?: FrozenSharedMemoryManifestRun } & (
  | { readonly selectedSwmPriority?: false }
  | { readonly selectedSwmPriority: true; readonly requestedScope: SelectedSharedMemoryRequestedScope }
);
interface SharedMemoryCatchupPort extends Omit<SelectedLaneAuthorityPort, 'log'> {
  syncSharedMemoryFromPeerDetailedExecution(peerId: string, contextGraphIds: string[], options: ExecutionOptions): Promise<SharedMemorySyncExecution>;
}
export type SharedMemoryCatchupExecution = SharedMemorySyncExecution
  | { readonly kind: 'catchup-plane-not-attempted'; readonly reason: 'selected-lane-refused'; readonly selectedLaneFoundInactive?: true };

/** One catch-up lifetime owns selected activation and selected-to-ordinary transitions. */
export function createSharedMemoryCatchupSession(agent: SharedMemoryCatchupPort, log?: SelectedLaneAuthorityPort['log']) {
  const authority: SelectedLaneAuthorityPort = {
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1?.bind(agent),
    canUseLegacySharedMemorySyncForContextGraphV1: agent.canUseLegacySharedMemorySyncForContextGraphV1?.bind(agent),
    log,
  };
  const wait = new SelectedLaneActivationWait();
  const manifestRun = new FrozenSharedMemoryManifestRun();
  let closed = false;
  const refused = (inactive = false): SharedMemoryCatchupExecution => ({
    kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused',
    ...(inactive ? { selectedLaneFoundInactive: true } : {}),
  });
  return {
    begin: (contextGraphId: string) => { if (!closed) wait.begin(contextGraphId); },
    close: () => { closed = true; wait.close(); manifestRun.close(); },
    async run(peerId: string, contextGraphId: string, admission: Admission, selected: boolean): Promise<SharedMemoryCatchupExecution> {
      const ordinary = () => agent.syncSharedMemoryFromPeerDetailedExecution(peerId, [contextGraphId], { ...admission, manifestRun });
      if (closed) return refused();
      if (!selected) return ordinary();
      if (!selectedSharedMemoryLaneActive(authority, contextGraphId)) {
        if (await legacySharedMemoryLaneAllowed(authority, contextGraphId)) return closed ? refused() : ordinary();
        if (!await wait.untilActive(authority, contextGraphId)) return refused(true);
      }
      if (closed) return refused();
      try {
        const execution = await agent.syncSharedMemoryFromPeerDetailedExecution(peerId, [contextGraphId], {
          ...admission, manifestRun, selectedSwmPriority: true,
          requestedScope: { kind: 'selected-public', targets: [{ contextGraphId, lane: 'selected-public' }] },
        });
        if (execution.kind !== 'selected-shared-memory') throw new Error('Selected shared-memory execution returned an ordinary result');
        return execution;
      } catch (error) {
        if (typeof error !== 'object' || error === null
          || (error as { code?: unknown }).code !== 'RFC64_SWM_RECOVERY_TARGET_REVOKED') throw error;
        if (!closed && !selectedSharedMemoryLaneActive(authority, contextGraphId)
          && await legacySharedMemoryLaneAllowed(authority, contextGraphId)) return closed ? refused() : ordinary();
        return refused();
      }
    },
  };
}
