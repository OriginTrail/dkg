import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DashboardDB, OperationTracker } from '@origintrail-official/dkg-node-ui';
import { trackPublishedOperation, type PublishedAssetEvent } from '../src/daemon/published-operation.js';

const TX_HASH = `0x${'ab'.repeat(32)}`;

let db: DashboardDB;
let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'dkg-published-operation-test-'));
  db = new DashboardDB({ dataDir: dir });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** Sends one event and returns the only publish row the transactions panel would get. */
function rowFor(event: PublishedAssetEvent) {
  trackPublishedOperation(new OperationTracker(db), event);
  const { operations } = db.getOperationsWithPhases({ names: ['publish'] });
  expect(operations).toHaveLength(1);
  return operations[0]!;
}

describe('a published asset in the operations list', () => {
  it('keeps the transaction hash of a publish that reached the chain', () => {
    const row = rowFor({
      contextGraphId: 'example',
      kaId: 7n,
      tripleCount: 3,
      onChainResult: { batchId: 7n, txHash: TX_HASH, blockNumber: 12 },
    } as PublishedAssetEvent);

    expect(row).toMatchObject({ status: 'success', contextGraph_id: 'example', tx_hash: TX_HASH });
  });

  it('has no hash for a publish without a chain result', () => {
    const row = rowFor({ contextGraphId: 'example', tripleCount: 3 });

    expect(row).toMatchObject({ status: 'success', contextGraph_id: 'example', tx_hash: null });
  });
});
