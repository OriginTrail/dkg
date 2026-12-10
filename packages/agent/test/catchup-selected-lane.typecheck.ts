import type { SelectedLaneAuthorityPort } from '../src/catchup-selected-lane.js';
const valid: SelectedLaneAuthorityPort = { resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ active: true, lane: 'selected-public' }) };
const malformed: SelectedLaneAuthorityPort = {
  // @ts-expect-error The canonical authority requires active, not isActive.
  resolveRfc64SwmRecoveryRuntimeAuthorityV1: () => ({ isActive: true, lane: 'selected-public' }),
};
void valid; void malformed;
