import type { FinalizedRowRemovalOutcomeV1 } from '../src/internal/finalized-row-heal.js';
const removed: FinalizedRowRemovalOutcomeV1 = 'removed';
const missing: FinalizedRowRemovalOutcomeV1 = 'missing';
const failed: FinalizedRowRemovalOutcomeV1 = 'failed';
// @ts-expect-error An upsert's existing result says nothing about a removal.
const existing: FinalizedRowRemovalOutcomeV1 = 'existing';
// @ts-expect-error Inactive authoring is not a successful sweep removal.
const dormant: FinalizedRowRemovalOutcomeV1 = 'dormant';
void [removed, missing, failed, existing, dormant];
