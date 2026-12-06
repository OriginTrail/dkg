// SPDX-License-Identifier: Apache-2.0
import { getMetrics } from './telemetry-api.js';

/**
 * Count one sampled view query by how its merged answer differs from its per-asset answer.
 * `kind` is one of: none, copies-removed, rows-added, rows-removed-or-changed.
 */
export function recordViewSemanticsDelta(kind: string): void {
  getMetrics().queryViewSemanticsDelta.add(1, { kind });
}
