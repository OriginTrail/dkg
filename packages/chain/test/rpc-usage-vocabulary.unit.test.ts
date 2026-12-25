// SPDX-License-Identifier: Apache-2.0
/**
 * The RPC-usage consumer vocabulary as rpc-usage.ts exports it: its version,
 * its exact serialization, and the module's whole export surface. Pinned so
 * that moving where the vocabulary is built changes none of them.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import * as rpcUsage from '../src/rpc-usage.js';

describe('the RPC-usage consumer vocabulary', () => {
  it('is version 8, serialized byte for byte as it was released', () => {
    expect(rpcUsage.RPC_USAGE_SNAPSHOT_CONSUMER_VOCABULARY_VERSION).toBe(8);
    expect(rpcUsage.RPC_USAGE_SNAPSHOT_CONSUMERS).toHaveLength(234);
    const serialized = JSON.stringify(rpcUsage.RPC_USAGE_SNAPSHOT_CONSUMERS);
    expect(createHash('sha256').update(serialized).digest('hex'))
      .toBe('2733e465a5d4cdbcca0729186303a7fe304c38616996690c66fac1fff311791c');
  });

  it('has every label that a read is counted under', () => {
    const src = new URL('../src/', import.meta.url);
    const used = readdirSync(src).filter((file) => file.endsWith('.ts')).flatMap((file) => [
      ...readFileSync(new URL(file, src), 'utf8')
        .matchAll(/\b(?:withRpcUsageConsumer|readContract(?:<[^()]*>)?)\(\s*(?:[^,()']+(?:\([^()]*\))?,\s*)?'([^']+)'/g),
    ].map((call) => call[1]!));
    // Both ways to name a label are among them, so the search still finds what it is for.
    expect(used).toEqual(expect.arrayContaining(['chronos.startTime', 'authorityProjection.absentNameHead']));
    expect([...new Set(used)].filter((label) => rpcUsage.boundedRpcUsageSnapshotConsumerLabel(label) === 'other')).toEqual([]);
  });

  it('is exported from rpc-usage.ts with the rest of its runtime surface', () => {
    expect(Object.keys(rpcUsage).sort()).toEqual([
      'KNOWN_RPC_METHODS',
      'RPC_ENDPOINT_SLOT_LABELS',
      'RPC_USAGE_ADAPTER_ROLES',
      'RPC_USAGE_SNAPSHOT_CONSUMERS',
      'RPC_USAGE_SNAPSHOT_CONSUMER_VOCABULARY_VERSION',
      'RpcUsageCumulativeAccumulator',
      'RpcUsageTracker',
      'boundedRpcEndpointSlotLabel',
      'boundedRpcMethodLabel',
      'boundedRpcUsageSnapshotConsumerLabel',
      'captureRpcUsageIssuerContext',
      'createRpcUsageRecorder',
      'emptyRpcUsageWindow',
      'mergeRpcUsageWindows',
      'normalizeRpcEndpointSlotLabel',
      'normalizeRpcUsageAdapterRole',
      'normalizeRpcUsageConsumer',
      'normalizeRpcUsageWindow',
      'rpcUsageWindowTotal',
      'snapshotProcessRpcUsage',
      'withRpcUsageAdapterRole',
      'withRpcUsageConsumer',
      'withRpcUsageIssuerContext',
      'withRpcUsageSite',
    ]);
  });
});
