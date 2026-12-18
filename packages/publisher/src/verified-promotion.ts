// SPDX-License-Identifier: Apache-2.0
import { workspaceOperationSubject } from './workspace-metadata-subjects.js';

interface VerifiedPromotion {
  contextGraphId: string;
  subGraphName?: string;
  shareOperationId: string;
  publisherPeerId: string;
  author: string;
  time: number;
  ual: string;
  version: string;
  assertionMerkleRoot: string;
  publicQuadsDigest: string;
}

// Local display evidence only. Eviction or restart downgrades activity to
// unattributed. A remote graph write cannot populate the verifier's cache.
const receipts = new WeakMap<object, Map<string, Readonly<VerifiedPromotion>>>();
export function rememberVerifiedPromotion(store: object, record: VerifiedPromotion) {
  let rows = receipts.get(store);
  if (!rows) receipts.set(store, rows = new Map());
  const key = JSON.stringify([record.contextGraphId, record.subGraphName ?? '', record.shareOperationId]);
  rows.delete(key);
  rows.set(key, Object.freeze({ ...record }));
  if (rows.size > 4096) rows.delete(rows.keys().next().value!);
}

export function verifiedPromotionEvidence(store: object, graph: string) {
  const rows = receipts.get(store);
  return rows ? Array.from(rows.values()).filter(row => row.contextGraphId === graph)
    .map(row => ({ ...row, operation: workspaceOperationSubject(graph, row.shareOperationId) })) : [];
}
