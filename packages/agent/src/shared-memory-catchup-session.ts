import type { DKGAgent } from './dkg-agent.js';
import type { SelectedSharedMemorySyncResult } from './sync/shared-memory-freshness.js';
import { SelectedLaneActivationWait, legacySharedMemoryLaneAllowed, selectedSharedMemoryLaneActive,
  type SelectedLaneAuthorityPort } from './catchup-selected-lane.js';

type Agent = { [K in 'syncSharedMemoryFromPeerDetailed' | 'syncSelectedSharedMemoryFromPeerDetailed']:
  OmitThisParameter<DKGAgent[K]> } & Omit<SelectedLaneAuthorityPort, 'log'>;
type Admission = Pick<NonNullable<Parameters<Agent['syncSharedMemoryFromPeerDetailed']>[2]>, 'priority' | 'source'>;
export type SharedMemoryCatchupExecution =
  | SelectedSharedMemorySyncResult
  | { readonly kind: 'ordinary-shared-memory'; readonly shared: Awaited<ReturnType<Agent['syncSharedMemoryFromPeerDetailed']>> }
  | { readonly kind: 'catchup-plane-not-attempted'; readonly reason: 'selected-lane-refused'; readonly selectedLaneFoundInactive?: true };

/** One catch-up lifetime owns selected activation and selected-to-ordinary transitions. */
export function createSharedMemoryCatchupSession(agent: Agent, log?: SelectedLaneAuthorityPort['log']) {
  const authority: SelectedLaneAuthorityPort = {
    resolveRfc64SwmRecoveryRuntimeAuthorityV1: agent.resolveRfc64SwmRecoveryRuntimeAuthorityV1?.bind(agent),
    canUseLegacySharedMemorySyncForContextGraphV1: agent.canUseLegacySharedMemorySyncForContextGraphV1?.bind(agent),
    log,
  };
  const wait = new SelectedLaneActivationWait();
  let closed = false;
  const refused = (inactive = false): SharedMemoryCatchupExecution => ({
    kind: 'catchup-plane-not-attempted', reason: 'selected-lane-refused',
    ...(inactive ? { selectedLaneFoundInactive: true } : {}),
  });
  return {
    begin: (contextGraphId: string) => { if (!closed) wait.begin(contextGraphId); },
    close: () => { closed = true; wait.close(); },
    async run(peerId: string, contextGraphId: string, admission: Admission, selected: boolean): Promise<SharedMemoryCatchupExecution> {
      const ordinary = async (): Promise<SharedMemoryCatchupExecution> => ({
        kind: 'ordinary-shared-memory',
        shared: await agent.syncSharedMemoryFromPeerDetailed(peerId, [contextGraphId], admission),
      });
      if (closed) return refused();
      if (!selected) return ordinary();
      if (!selectedSharedMemoryLaneActive(authority, contextGraphId)) {
        if (await legacySharedMemoryLaneAllowed(authority, contextGraphId)) return closed ? refused() : ordinary();
        if (!await wait.untilActive(authority, contextGraphId)) return refused(true);
      }
      if (closed) return refused();
      try {
        return await agent.syncSelectedSharedMemoryFromPeerDetailed(peerId, [contextGraphId], {
          ...admission, selectedSwmPriority: true,
          requestedScope: { kind: 'selected-public', targets: [{ contextGraphId, lane: 'selected-public' }] },
        });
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
