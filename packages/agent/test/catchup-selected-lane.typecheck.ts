import { createSharedMemoryCatchupSession } from '../src/shared-memory-catchup-session.js';
import type { SelectedLaneAuthorityPort } from '../src/catchup-selected-lane.js';
const valid: SelectedLaneAuthorityPort = { canUseLegacySharedMemorySyncForContextGraphV1: async () => false, resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ active: true, lane: 'selected-public' }) };
const malformed: SelectedLaneAuthorityPort = { canUseLegacySharedMemorySyncForContextGraphV1: async () => false,
  // @ts-expect-error The canonical authority requires active, not isActive.
  resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ isActive: true, lane: 'selected-public' }),
};
void valid; void malformed;

type CatchupPort = Parameters<typeof createSharedMemoryCatchupSession>[0];
declare const ordinary: CatchupPort['syncSharedMemoryFromPeerDetailed'];
declare const selected: CatchupPort['syncSelectedSharedMemoryFromPeerDetailed'];
const sync = { syncSharedMemoryFromPeerDetailed: ordinary, syncSelectedSharedMemoryFromPeerDetailed: selected };
// @ts-expect-error Canonical sessions require both authority decisions.
createSharedMemoryCatchupSession(sync);
// @ts-expect-error A resolver alone cannot authorize ordinary fallback.
createSharedMemoryCatchupSession({ ...sync,
  resolveRfc64SwmRecoveryRuntimeAuthorityV1: valid.resolveRfc64SwmRecoveryRuntimeAuthorityV1 });
createSharedMemoryCatchupSession({ ...valid, ...sync });
